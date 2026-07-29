import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyJukuDuplicateMarks,
  createJukuApplication,
  getJukuApplicationByFormSubmissionId,
  getJukuApplicationsForFriendInRound,
} from '../src/juku-applications.js';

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

/** better-sqlite3 を D1Database に見せる。batch() は同期トランザクションで再現する */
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
    prepare(query: string) {
      return { bind: (...params: unknown[]) => bound(query, params) };
    },
    async batch(statements: Array<{ exec: () => unknown }>) {
      const tx = sqlite.transaction((list: Array<{ exec: () => unknown }>) =>
        list.map((st) => st.exec()),
      );
      return tx(statements);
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
    INSERT INTO friends (id, line_user_id, metadata, line_account_id)
      VALUES ('friend-1', 'U1', '{}', 'acc-1');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO form_submissions (id, form_id, data, created_at)
      VALUES ('sub-old', 'form-1', '{}', '2026-07-01T00:00:00.000+09:00');
    INSERT INTO form_submissions (id, form_id, data, created_at)
      VALUES ('sub-new', 'form-1', '{}', '2026-07-10T00:00:00.000+09:00');
  `);
  db = asD1(sqlite);
});

function baseInput(formSubmissionId: string, friendId: string | null) {
  return {
    lineAccountId: 'acc-1',
    cohort: '202610',
    round: 1,
    formSubmissionId,
    friendId,
  };
}

describe('createJukuApplication', () => {
  test('同じ submission への再実行では応募を二重に作らないべき', async () => {
    const first = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
    const second = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    expect(second.id).toBe(first.id);
    const count = sqlite
      .prepare(`SELECT COUNT(*) AS c FROM juku_applications`)
      .get() as { c: number };
    expect(count.c).toBe(1);
  });

  test('未紐づけ行は後から確定した友だちで補完され、rev も更新されるべき', async () => {
    const created = await createJukuApplication(db, baseInput('sub-old', null));
    expect(created.friend_id).toBeNull();

    const backfilled = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    expect(backfilled.id).toBe(created.id);
    expect(backfilled.friend_id).toBe('friend-1');
    expect(backfilled.rev).not.toBe(created.rev);
  });

  test('紐づけ済みの行は friendId=null の再実行で紐づけを失わないべき', async () => {
    const created = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    const again = await createJukuApplication(db, baseInput('sub-old', null));

    expect(again.friend_id).toBe('friend-1');
    expect(again.rev).toBe(created.rev);
  });
});

describe('getJukuApplicationsForFriendInRound', () => {
  test('form_submission の作成順で返し、手動解除済みを除くべき', async () => {
    // 応募行の作成順は submission の新旧と逆にする
    await createJukuApplication(db, baseInput('sub-new', 'friend-1'));
    await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    const rows = await getJukuApplicationsForFriendInRound(db, {
      friendId: 'friend-1',
      cohort: '202610',
      round: 1,
    });

    expect(rows.map((r) => r.form_submission_id)).toEqual(['sub-old', 'sub-new']);
    expect(rows[0].submission_created_at).toBe('2026-07-01T00:00:00.000+09:00');

    sqlite
      .prepare(`UPDATE juku_applications SET duplicate_cleared = 1 WHERE form_submission_id = ?`)
      .run('sub-old');
    const afterClear = await getJukuApplicationsForFriendInRound(db, {
      friendId: 'friend-1',
      cohort: '202610',
      round: 1,
    });
    expect(afterClear.map((r) => r.form_submission_id)).toEqual(['sub-new']);
  });
});

describe('applyJukuDuplicateMarks', () => {
  test('読み取り時の rev と一致する行だけを更新すべき', async () => {
    const older = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
    const newer = await createJukuApplication(db, baseInput('sub-new', 'friend-1'));

    const result = await applyJukuDuplicateMarks(db, [
      { id: older.id, expectedRev: older.rev, duplicateOf: newer.id, duplicateKind: 'old' },
    ]);

    expect(result).toEqual({ applied: 1, expected: 1 });
    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;
    expect(row.duplicate_kind).toBe('old');
    expect(row.duplicate_of).toBe(newer.id);
    expect(row.rev).not.toBe(older.rev);
  });

  test('rev が進んでいる行は更新せず件数の不一致で返すべき', async () => {
    const older = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
    const newer = await createJukuApplication(db, baseInput('sub-new', 'friend-1'));
    // 別の再構成が割り込んだ状態
    sqlite.prepare(`UPDATE juku_applications SET rev = 'moved' WHERE id = ?`).run(older.id);

    const result = await applyJukuDuplicateMarks(db, [
      { id: older.id, expectedRev: older.rev, duplicateOf: newer.id, duplicateKind: 'old' },
    ]);

    expect(result).toEqual({ applied: 0, expected: 1 });
    expect((await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!.duplicate_kind).toBeNull();
  });

  test('複数行を 1 バッチで適用し、一部が stale なら件数に表れるべき', async () => {
    const older = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
    const newer = await createJukuApplication(db, baseInput('sub-new', 'friend-1'));
    sqlite.prepare(`UPDATE juku_applications SET rev = 'moved' WHERE id = ?`).run(newer.id);

    const result = await applyJukuDuplicateMarks(db, [
      { id: older.id, expectedRev: older.rev, duplicateOf: newer.id, duplicateKind: 'old' },
      { id: newer.id, expectedRev: newer.rev, duplicateOf: null, duplicateKind: null },
    ]);

    expect(result).toEqual({ applied: 1, expected: 2 });
    expect((await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!.duplicate_kind).toBe('old');
  });

  test('空の marks では書き込みを行わないべき', async () => {
    const result = await applyJukuDuplicateMarks(db, []);
    expect(result).toEqual({ applied: 0, expected: 0 });
  });
});
