import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  deleteJukuFormDraft,
  deleteJukuDraftsForClosedForms,
  getJukuFormDraft,
  upsertJukuFormDraft,
} from '../src/juku-drafts.js';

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

/** better-sqlite3 を D1Database に見せる */
function asD1(sqlite: Database.Database): D1Database {
  const bound = (query: string, params: unknown[]) => {
    const exec = () => {
      const info = sqlite.prepare(query).run(...params);
      return { results: [], success: true, meta: { changes: info.changes } };
    };
    return {
      exec,
      async run() {
        return exec();
      },
      async first<T>() {
        return (sqlite.prepare(query).get(...params) as T) ?? null;
      },
      async all<T>() {
        return { results: sqlite.prepare(query).all(...params) as T[], success: true, meta: {} };
      },
    };
  };

  return {
    // bind せずに run() する呼び出し (パラメータ無しの文) も通す
    prepare(query: string) {
      return { ...bound(query, []), bind: (...params: unknown[]) => bound(query, params) };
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
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
  `);
  db = asD1(sqlite);
});

const LINE_USER = 'U1';

function draft(answers: Record<string, unknown>, clientSavedAt?: number) {
  const data = clientSavedAt === undefined ? answers : { ...answers, clientSavedAt };
  return {
    formId: 'form-1',
    lineUserId: LINE_USER,
    data: JSON.stringify(data),
    sectionIndex: 1,
  };
}

async function storedAnswers(): Promise<Record<string, unknown>> {
  const row = await getJukuFormDraft(db, 'form-1', LINE_USER);
  return JSON.parse(row?.data ?? '{}') as Record<string, unknown>;
}

describe('upsertJukuFormDraft の単調ガード', () => {
  test('ドラフトが無ければ新規作成すべき', async () => {
    const result = await upsertJukuFormDraft(db, draft({ motivation: '一回目' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '一回目' });
  });

  test('新しい clientSavedAt の保存は勝つべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '一回目' }, 1000));
    const result = await upsertJukuFormDraft(db, draft({ motivation: '二回目' }, 2000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '二回目', clientSavedAt: 2000 });
  });

  test('古い clientSavedAt の後着は棄却すべき', async () => {
    // 離脱時の keepalive 保存 (新しい) が先に届き、debounce 保存 (古い) が後着する経路
    await upsertJukuFormDraft(db, draft({ motivation: '離脱直前の入力' }, 2000));
    const result = await upsertJukuFormDraft(db, draft({ motivation: '古い入力' }, 1000));

    expect(result.applied).toBe(false);
    expect(await storedAnswers()).toMatchObject({
      motivation: '離脱直前の入力',
      clientSavedAt: 2000,
    });
  });

  test('同じ clientSavedAt なら後勝ちで書き込むべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '先' }, 1000));
    const result = await upsertJukuFormDraft(db, draft({ motivation: '後' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '後' });
  });

  test('刻印を持たない保存 (旧クライアント) は常に書き込むべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '刻印あり' }, 5000));
    const result = await upsertJukuFormDraft(db, draft({ motivation: '刻印なし' }));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toEqual({ motivation: '刻印なし' });
  });

  test('既存に刻印が無ければ書き込むべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '刻印なし' }));
    const result = await upsertJukuFormDraft(db, draft({ motivation: '刻印あり' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '刻印あり' });
  });

  test('既存が壊れた JSON でも例外にせず書き込むべき', async () => {
    sqlite
      .prepare(
        `INSERT INTO juku_form_drafts (id, form_id, line_user_id, data, section_index, updated_at)
         VALUES ('d-broken', 'form-1', ?, '{壊れた', 0, '2026-07-30T00:00:00.000+09:00')`,
      )
      .run(LINE_USER);

    const result = await upsertJukuFormDraft(db, draft({ motivation: '正常な保存' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '正常な保存' });
  });

  test('別の応募者のドラフトには影響しないべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '本人' }, 2000));
    const other = await upsertJukuFormDraft(db, {
      ...draft({ motivation: '別人' }, 1000),
      lineUserId: 'U2',
    });

    expect(other.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '本人' });
  });

  test('セクション位置も新しい保存の値で更新すべき', async () => {
    await upsertJukuFormDraft(db, { ...draft({}, 1000), sectionIndex: 3 });
    await upsertJukuFormDraft(db, { ...draft({}, 2000), sectionIndex: 5 });
    expect((await getJukuFormDraft(db, 'form-1', LINE_USER))?.section_index).toBe(5);

    // 古い後着はセクション位置も巻き戻さない
    await upsertJukuFormDraft(db, { ...draft({}, 1500), sectionIndex: 2 });
    expect((await getJukuFormDraft(db, 'form-1', LINE_USER))?.section_index).toBe(5);
  });

  test('削除後は刻印に関係なく作り直せるべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '送信前' }, 9000));
    await deleteJukuFormDraft(db, 'form-1', LINE_USER);

    const result = await upsertJukuFormDraft(db, draft({ motivation: '作り直し' }, 1000));
    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '作り直し' });
  });

  test('文字列の刻印は刻印なし扱いにし、以後の保存を締め出さないべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '数値の刻印' }, 1000));

    // SQLite の型順序では TEXT > INTEGER。素朴に比較すると文字列の刻印が常に
    // 「新しい」と判定され、一度書かれると以後の正当な保存を締め出せてしまう
    const injected = await upsertJukuFormDraft(db, {
      formId: 'form-1',
      lineUserId: LINE_USER,
      data: JSON.stringify({ motivation: '文字列の刻印', clientSavedAt: '9999999999999' }),
      sectionIndex: 1,
    });
    expect(injected.applied).toBe(true);

    const legit = await upsertJukuFormDraft(db, draft({ motivation: 'その後の保存' }, 2000));
    expect(legit.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: 'その後の保存' });
  });
});

describe('upsertJukuFormDraft の応募済みガード', () => {
  /** 冪等キーの claim。form_submission_id が入っていれば送信完了済み */
  function claim(key: string, formSubmissionId: string | null, lineUserId: string = LINE_USER) {
    sqlite
      .prepare(
        `INSERT INTO juku_idempotency_keys (key, form_id, line_user_id, form_submission_id)
         VALUES (?, 'form-1', ?, ?)`,
      )
      .run(key, lineUserId, formSubmissionId);
  }

  beforeEach(() => {
    sqlite.exec(
      `INSERT INTO form_submissions (id, form_id, data) VALUES ('sub-1', 'form-1', '{}');`,
    );
  });

  test('送信完了済みなら、後着した PUT は棄却すべき', async () => {
    // 送信が通った時点で既に飛んでいた PUT。クライアントのフラグでは止められない
    await upsertJukuFormDraft(db, draft({ motivation: '送信前の入力' }, 1000));
    await deleteJukuFormDraft(db, 'form-1', LINE_USER);
    claim('key-done', 'sub-1');

    const late = await upsertJukuFormDraft(db, draft({ motivation: '後着した保存' }, 2000));

    expect(late.applied).toBe(false);
    // ドラフトは復活しない = 次回「前回の続き」で空の回答を開かせない
    expect(await getJukuFormDraft(db, 'form-1', LINE_USER)).toBeNull();
  });

  test('送信完了済みなら、既存ドラフトの更新も棄却すべき', async () => {
    await upsertJukuFormDraft(db, draft({ motivation: '送信前の入力' }, 1000));
    claim('key-done', 'sub-1');

    const late = await upsertJukuFormDraft(db, draft({ motivation: '後着した保存' }, 2000));

    expect(late.applied).toBe(false);
    expect(await storedAnswers()).toMatchObject({ motivation: '送信前の入力' });
  });

  test('claim があっても未完了 (form_submission_id が NULL) なら保存できるべき', async () => {
    // 送信を試みたが完了していない状態。入力の続きは保存できなければならない
    claim('key-pending', null);

    const result = await upsertJukuFormDraft(db, draft({ motivation: '送信中の入力' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '送信中の入力' });
  });

  test('claim が無ければ保存できるべき', async () => {
    const result = await upsertJukuFormDraft(db, draft({ motivation: '通常の入力' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '通常の入力' });
  });

  test('別人の送信完了は、この人の保存を止めないべき', async () => {
    claim('key-other', 'sub-1', 'U2');

    const result = await upsertJukuFormDraft(db, draft({ motivation: '本人の入力' }, 1000));

    expect(result.applied).toBe(true);
    expect(await storedAnswers()).toMatchObject({ motivation: '本人の入力' });
  });
});
