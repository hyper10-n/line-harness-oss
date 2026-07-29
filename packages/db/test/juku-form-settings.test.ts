import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getJukuFormSettings,
  upsertJukuFormSettings,
} from '../src/juku-form-settings.js';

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
 * better-sqlite3 を D1Database に見せる。upsert は meta.changes に依存しない
 * (現在値の読み直しで判定する) が、実装が将来 changes を見ても検証が空回り
 * しないよう run() の changes は素通しする。
 */
function asD1(sqlite: Database.Database): D1Database {
  return {
    prepare(query: string) {
      return {
        bind(...params: unknown[]) {
          const stmt = sqlite.prepare(query);
          return {
            async run() {
              const info = stmt.run(...params);
              return { results: [], success: true, meta: { changes: info.changes } };
            },
            async first<T>() {
              return (stmt.get(...params) as T) ?? null;
            },
            async all<T>() {
              return { results: stmt.all(...params) as T[], success: true, meta: {} };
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
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret');
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-2', 'ch-2', 'OA2', 'token', 'secret');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO forms (id, name, fields) VALUES ('form-2', '別フォーム', '[]');
  `);
  db = asD1(sqlite);
});

function addSubmission(id: string, formId = 'form-1'): void {
  sqlite
    .prepare(`INSERT INTO form_submissions (id, form_id, data) VALUES (?, ?, '{}')`)
    .run(id, formId);
}

const BASE = {
  formId: 'form-1',
  lineAccountId: 'acc-1',
  cohort: '202610',
  round: 1,
  isOpen: true,
};

describe('upsertJukuFormSettings', () => {
  test('新規登録できるべき', async () => {
    const result = await upsertJukuFormSettings(db, BASE);

    expect(result.ok).toBe(true);
    const row = await getJukuFormSettings(db, 'form-1');
    expect(row).toMatchObject({ cohort: '202610', round: 1, is_open: 1 });
  });

  test('応募があっても受付停止への切り替えはできるべき', async () => {
    await upsertJukuFormSettings(db, BASE);
    addSubmission('sub-1');

    const result = await upsertJukuFormSettings(db, { ...BASE, isOpen: false });

    expect(result.ok).toBe(true);
    expect((await getJukuFormSettings(db, 'form-1'))!.is_open).toBe(0);
  });

  test('応募があるフォームの期・ラウンド・OA 変更は拒否すべき', async () => {
    await upsertJukuFormSettings(db, BASE);
    addSubmission('sub-1');

    for (const change of [
      { round: 2 },
      { cohort: '202704' },
      { lineAccountId: 'acc-2' },
    ]) {
      const result = await upsertJukuFormSettings(db, { ...BASE, ...change });
      expect(result).toEqual({ ok: false, reason: 'identity_locked' });
    }

    // 1 件も書き換わっていないこと
    expect(await getJukuFormSettings(db, 'form-1')).toMatchObject({
      cohort: '202610',
      round: 1,
      line_account_id: 'acc-1',
    });
  });

  test('応募が無ければ期・ラウンドを変更できるべき', async () => {
    await upsertJukuFormSettings(db, BASE);

    const result = await upsertJukuFormSettings(db, { ...BASE, round: 2 });

    expect(result.ok).toBe(true);
    expect((await getJukuFormSettings(db, 'form-1'))!.round).toBe(2);
  });

  test('別フォームの応募件数は判定に影響しないべき', async () => {
    await upsertJukuFormSettings(db, BASE);
    addSubmission('sub-other', 'form-2');

    const result = await upsertJukuFormSettings(db, { ...BASE, round: 3 });

    expect(result.ok).toBe(true);
  });

  test('meta.changes を報告しない D1 実装でも判定が壊れないべき', async () => {
    // ON CONFLICT DO NOTHING の changes 報告に依存していないことの回帰ガード
    const noMetaDb = {
      prepare(query: string) {
        return {
          bind(...params: unknown[]) {
            const stmt = sqlite.prepare(query);
            return {
              async run() {
                stmt.run(...params);
                return { results: [], success: true, meta: {} };
              },
              async first<T>() {
                return (stmt.get(...params) as T) ?? null;
              },
              async all<T>() {
                return { results: stmt.all(...params) as T[], success: true, meta: {} };
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    expect((await upsertJukuFormSettings(noMetaDb, BASE)).ok).toBe(true);
    addSubmission('sub-1');

    // 受付停止は通る
    expect((await upsertJukuFormSettings(noMetaDb, { ...BASE, isOpen: false })).ok).toBe(true);
    expect((await getJukuFormSettings(noMetaDb, 'form-1'))!.is_open).toBe(0);

    // 期の変更は拒否される
    expect(await upsertJukuFormSettings(noMetaDb, { ...BASE, round: 2 })).toEqual({
      ok: false,
      reason: 'identity_locked',
    });
  });

  test('同じ期・ラウンドに別フォームを登録したら UNIQUE 違反になるべき', async () => {
    await upsertJukuFormSettings(db, BASE);

    await expect(
      upsertJukuFormSettings(db, { ...BASE, formId: 'form-2' }),
    ).rejects.toThrow(/UNIQUE/i);
  });
});
