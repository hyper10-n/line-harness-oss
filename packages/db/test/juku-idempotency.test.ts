import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  attachSubmissionToJukuIdempotencyKey,
  claimJukuIdempotencyKey,
  fillJukuIdempotencyLineUserId,
  getJukuIdempotencyKey,
  isJukuIdempotencyClaimCompatible,
  saveJukuIdempotencyResponse,
  type JukuIdempotencyRow,
} from '../src/juku-idempotency.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(PKG_ROOT, 'migrations');

const BENIGN = /duplicate column name|already exists/i;

function execSafe(db: Database.Database, sql: string): void {
  for (const stmt of sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!BENIGN.test(msg)) throw err;
    }
  }
}

/**
 * better-sqlite3 を D1Database に見せる。claim の成否は meta.changes で判定
 * するので、run() の changes を必ず素通しする (0 固定だと検証が空回りする)。
 */
function asD1(sqlite: Database.Database): D1Database {
  return {
    prepare(query: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async run() {
              const info = sqlite.prepare(query).run(...params);
              return { results: [], success: true, meta: { changes: info.changes } };
            },
            async first<T>() {
              return (sqlite.prepare(query).get(...params) as T) ?? null;
            },
            async all<T>() {
              return {
                results: sqlite.prepare(query).all(...params) as T[],
                success: true,
                meta: {},
              };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

let sqlite: Database.Database;
let db: D1Database;

beforeEach(() => {
  sqlite = new Database(':memory:');
  execSafe(sqlite, readFileSync(join(PKG_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    execSafe(sqlite, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO forms (id, name, fields) VALUES ('form-2', '別フォーム', '[]');
    INSERT INTO form_submissions (id, form_id, data) VALUES ('sub-1', 'form-1', '{}');
  `);
  db = asD1(sqlite);
});

const KEY = '11111111-2222-3333-4444-555555555555';

function rowCount(): number {
  return (sqlite.prepare(`SELECT COUNT(*) AS c FROM juku_idempotency_keys`).get() as { c: number })
    .c;
}

describe('claimJukuIdempotencyKey — PRIMARY KEY による原子的排他', () => {
  test('同じキーの 2 連 claim は先に入れた側だけが true を返すべき', async () => {
    const first = await claimJukuIdempotencyKey(db, {
      key: KEY,
      formId: 'form-1',
      lineUserId: 'U1',
    });
    const second = await claimJukuIdempotencyKey(db, {
      key: KEY,
      formId: 'form-1',
      lineUserId: 'U1',
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(rowCount()).toBe(1);
  });

  // better-sqlite3 は同期実行なので、この Promise.all はマイクロタスクキューで
  // 直列化される = 真の同時 INSERT を再現したものではない。ここで固定するのは
  // 「INSERT OR IGNORE + meta.changes が勝者をちょうど 1 つだけ報告すること」。
  // 同時実行に対する排他そのものは PRIMARY KEY 制約が担い、直下の
  // 「同じキーの生 INSERT は PRIMARY KEY 違反」テストで固定している
  test('同一キーへの複数 claim は勝者を 1 つだけ報告すべき', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-1', lineUserId: 'U1' }),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(rowCount()).toBe(1);
  });

  test('負けた側の claim は先行の form_id / line_user_id を書き換えないべき', async () => {
    await claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-1', lineUserId: 'U1' });

    const lost = await claimJukuIdempotencyKey(db, {
      key: KEY,
      formId: 'form-2',
      lineUserId: 'U-other',
    });

    expect(lost).toBe(false);
    const row = (await getJukuIdempotencyKey(db, KEY))!;
    expect(row).toMatchObject({ form_id: 'form-1', line_user_id: 'U1' });
  });

  test('キーは 1 行きりで、同じキーの生 INSERT は PRIMARY KEY 違反になるべき', async () => {
    await claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-1', lineUserId: 'U1' });

    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO juku_idempotency_keys (key, form_id, line_user_id, created_at)
           VALUES (?, 'form-2', 'U-other', '2026-07-29T00:00:00.000+09:00')`,
        )
        .run(KEY),
    ).toThrow(/UNIQUE|PRIMARY KEY/i);
  });

  test('検証不能な送信は line_user_id NULL で claim できるべき', async () => {
    const claimed = await claimJukuIdempotencyKey(db, {
      key: KEY,
      formId: 'form-1',
      lineUserId: null,
    });

    expect(claimed).toBe(true);
    expect((await getJukuIdempotencyKey(db, KEY))!.line_user_id).toBeNull();
  });

  // OR IGNORE は UNIQUE / NOT NULL / CHECK の競合しか握り潰さず、外部キー違反は
  // そのまま例外になる。claim 先行方式はこの性質に依存している
  test('存在しないフォームの claim は外部キーで拒否されるべき', async () => {
    await expect(
      claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-missing', lineUserId: 'U1' }),
    ).rejects.toThrow('FOREIGN KEY constraint failed');
  });
});

describe('isJukuIdempotencyClaimCompatible — 受理 / 拒否', () => {
  async function claimedRow(
    formId: string,
    lineUserId: string | null,
  ): Promise<JukuIdempotencyRow> {
    await claimJukuIdempotencyKey(db, { key: KEY, formId, lineUserId });
    return (await getJukuIdempotencyKey(db, KEY))!;
  }

  const cases: Array<{
    name: string;
    claimUser: string | null;
    requestUser: string | null;
    requestForm: string;
    accepted: boolean;
  }> = [
    { name: '同一利用者', claimUser: 'U1', requestUser: 'U1', requestForm: 'form-1', accepted: true },
    { name: '別の利用者', claimUser: 'U1', requestUser: 'U2', requestForm: 'form-1', accepted: false },
    {
      name: '検証不能で受け付けたキーに、後から検証できた再送',
      claimUser: null,
      requestUser: 'U1',
      requestForm: 'form-1',
      accepted: true,
    },
    {
      name: '検証できたキーの、検証不能になった再送',
      claimUser: 'U1',
      requestUser: null,
      requestForm: 'form-1',
      accepted: true,
    },
    {
      name: '双方とも検証不能',
      claimUser: null,
      requestUser: null,
      requestForm: 'form-1',
      accepted: true,
    },
    {
      name: '別フォームへの提示 (本人でも拒否)',
      claimUser: 'U1',
      requestUser: 'U1',
      requestForm: 'form-2',
      accepted: false,
    },
    {
      name: '別フォーム かつ 別の利用者',
      claimUser: 'U1',
      requestUser: 'U2',
      requestForm: 'form-2',
      accepted: false,
    },
  ];

  test.each(cases)(
    '$name は accepted=$accepted であるべき',
    async ({ claimUser, requestUser, requestForm, accepted }) => {
      const claim = await claimedRow('form-1', claimUser);

      expect(
        isJukuIdempotencyClaimCompatible(claim, {
          formId: requestForm,
          lineUserId: requestUser,
        }),
      ).toBe(accepted);
    },
  );
});

describe('claim 行の更新', () => {
  test('NULL の line_user_id は後から埋まり、別 ID では上書きされないべき', async () => {
    await claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-1', lineUserId: null });

    await fillJukuIdempotencyLineUserId(db, KEY, 'U1');
    expect((await getJukuIdempotencyKey(db, KEY))!.line_user_id).toBe('U1');

    // 既に埋まっている行は書き換えない (なりすまし再送で本人性を奪えない)
    await fillJukuIdempotencyLineUserId(db, KEY, 'U-other');
    expect((await getJukuIdempotencyKey(db, KEY))!.line_user_id).toBe('U1');
  });

  test('submission と応答を claim 行に記録できるべき', async () => {
    await claimJukuIdempotencyKey(db, { key: KEY, formId: 'form-1', lineUserId: 'U1' });

    await attachSubmissionToJukuIdempotencyKey(db, KEY, 'sub-1');
    await saveJukuIdempotencyResponse(db, KEY, '{"success":true}');

    const row = (await getJukuIdempotencyKey(db, KEY))!;
    expect(row.form_submission_id).toBe('sub-1');
    expect(row.response).toBe('{"success":true}');
  });

  test('未 claim のキーは null を返すべき', async () => {
    expect(await getJukuIdempotencyKey(db, 'unknown-key')).toBeNull();
  });
});
