import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  adjudicateJukuEntitlement,
  createJukuApplication,
  getJukuApplicationById,
} from '../src/juku-applications.js';

// =============================================================================
// 受講資格喪失の裁定 (決済実装要件定義書 §10-2)。
//
// 見るのは「列と台帳が必ず一緒に動く」ことと、rev の CAS に加えた**状態そのもの**
// のガード — 二重 revoke が通ると最初の裁定時刻と理由が上書きされ、台帳の履歴と
// 列の現在値が食い違う。
// =============================================================================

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

const ACTOR = { actorStaffId: 'staff-1', actorName: '横山' };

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
      VALUES ('sub-1', 'form-1', '{}', '2026-07-01T00:00:00.000+09:00');
  `);
  db = asD1(sqlite);
});

async function seedApplication() {
  return createJukuApplication(db, {
    lineAccountId: 'acc-1',
    cohort: '202610',
    round: 1,
    formSubmissionId: 'sub-1',
    friendId: 'friend-1',
  });
}

function ledger(): Array<{ action: string; reason: string; actor_name: string | null }> {
  return sqlite
    // id は UUID なので挿入順にならない。created_at はミリ秒衝突するので rowid で並べる
    .prepare(`SELECT action, reason, actor_name FROM juku_entitlement_adjudications ORDER BY rowid`)
    .all() as Array<{ action: string; reason: string; actor_name: string | null }>;
}

describe('adjudicateJukuEntitlement', () => {
  test('revoke は列と台帳を同時に書くべき', async () => {
    const app = await seedApplication();

    const { applied } = await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: app.rev,
      action: 'revoke',
      reason: '全額返金のため',
      actor: ACTOR,
    });

    expect(applied).toBe(true);
    const after = await getJukuApplicationById(db, app.id);
    expect(after!.entitlement_revoked_at).toBeTruthy();
    expect(after!.entitlement_revoked_reason).toBe('全額返金のため');
    expect(after!.rev).not.toBe(app.rev);
    expect(ledger()).toEqual([
      { action: 'revoke', reason: '全額返金のため', actor_name: '横山' },
    ]);
  });

  test('古い rev では書けず、台帳にも残らないべき', async () => {
    const app = await seedApplication();

    const { applied } = await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: 'stale-rev',
      action: 'revoke',
      reason: '返金',
      actor: ACTOR,
    });

    expect(applied).toBe(false);
    const after = await getJukuApplicationById(db, app.id);
    expect(after!.entitlement_revoked_at).toBeNull();
    expect(after!.rev).toBe(app.rev);
    expect(ledger()).toEqual([]);
  });

  test('二重 revoke は最初の裁定時刻と理由を上書きしないべき', async () => {
    const app = await seedApplication();
    await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: app.rev,
      action: 'revoke',
      reason: '最初の理由',
      actor: ACTOR,
    });
    const first = await getJukuApplicationById(db, app.id);

    const { applied } = await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      // rev は最新 — CAS だけでは通ってしまう経路
      expectedRev: first!.rev,
      action: 'revoke',
      reason: '別の理由',
      actor: ACTOR,
    });

    expect(applied).toBe(false);
    const after = await getJukuApplicationById(db, app.id);
    expect(after!.entitlement_revoked_at).toBe(first!.entitlement_revoked_at);
    expect(after!.entitlement_revoked_reason).toBe('最初の理由');
    expect(ledger()).toHaveLength(1);
  });

  test('restore は列を戻し、台帳には restore として積むべき', async () => {
    const app = await seedApplication();
    await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: app.rev,
      action: 'revoke',
      reason: '返金',
      actor: ACTOR,
    });
    const revoked = await getJukuApplicationById(db, app.id);

    const { applied } = await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: revoked!.rev,
      action: 'restore',
      reason: '返金の取り消し',
      actor: ACTOR,
    });

    expect(applied).toBe(true);
    const after = await getJukuApplicationById(db, app.id);
    expect(after!.entitlement_revoked_at).toBeNull();
    expect(after!.entitlement_revoked_reason).toBeNull();
    // 履歴は消えない — 剥奪と回復の両方が台帳に残る
    expect(ledger().map((r) => r.action)).toEqual(['revoke', 'restore']);
  });

  test('裁定の無い応募への restore は空振りすべき', async () => {
    const app = await seedApplication();

    const { applied } = await adjudicateJukuEntitlement(db, {
      applicationId: app.id,
      expectedRev: app.rev,
      action: 'restore',
      reason: '誤操作',
      actor: ACTOR,
    });

    expect(applied).toBe(false);
    expect((await getJukuApplicationById(db, app.id))!.rev).toBe(app.rev);
    expect(ledger()).toEqual([]);
  });

  test('剥奪 → 回復 → 再剥奪が通り、台帳が全経過を持つべき', async () => {
    const app = await seedApplication();
    let current = app.rev;

    for (const [action, reason] of [
      ['revoke', 'チャージバック'],
      ['restore', '本人の申し立てを認容'],
      ['revoke', '再審査で資格喪失'],
    ] as const) {
      const { applied } = await adjudicateJukuEntitlement(db, {
        applicationId: app.id,
        expectedRev: current,
        action,
        reason,
        actor: ACTOR,
      });
      expect(applied).toBe(true);
      current = (await getJukuApplicationById(db, app.id))!.rev;
    }

    expect(ledger().map((r) => r.action)).toEqual(['revoke', 'restore', 'revoke']);
    expect((await getJukuApplicationById(db, app.id))!.entitlement_revoked_reason).toBe(
      '再審査で資格喪失',
    );
  });
});
