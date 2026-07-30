import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATION_JUKU = readFileSync(
  join(PKG_ROOT, 'migrations', '053_juku_selection.sql'),
  'utf8',
);
const BOOTSTRAP_SQL = readFileSync(join(PKG_ROOT, 'bootstrap.sql'), 'utf8');

/**
 * bootstrap.sql は DDL のみ (INSERT を含まない) ため、ローカル新規 DB には 052 を
 * 追加適用して seed を入れる (実装要件定義書 §6 のローカル手順と同じ流れ)。
 * D1 は外部キーを強制するので better-sqlite3 側でも ON にして再現する。
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(BOOTSTRAP_SQL);
  db.exec(MIGRATION_JUKU);
  db.pragma('foreign_keys = ON');
  db.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret');
    INSERT INTO friends (id, line_user_id, metadata, line_account_id)
      VALUES ('friend-1', 'U1', '{}', 'acc-1');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO form_submissions (id, form_id, data) VALUES ('sub-1', 'form-1', '{}');
    INSERT INTO form_submissions (id, form_id, data) VALUES ('sub-2', 'form-1', '{}');
  `);
  return db;
}

function insertApplication(
  db: Database.Database,
  overrides: Partial<{
    id: string;
    submissionId: string;
    status: string;
    classCode: string | null;
    waitlistRank: number | null;
  }> = {},
): void {
  const {
    id = 'app-1',
    submissionId = 'sub-1',
    status = 'applied',
    classCode = null,
    waitlistRank = null,
  } = overrides;
  db.prepare(
    `INSERT INTO juku_applications
       (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
        class_code, waitlist_rank, duplicate_cleared, rev, confirmation_status,
        created_at, updated_at)
     VALUES (?, 'acc-1', '202610', 1, ?, 'friend-1', ?, ?, ?, 0, 'rev-1', 'pending',
             '2026-07-29T00:00:00.000+09:00', '2026-07-29T00:00:00.000+09:00')`,
  ).run(id, submissionId, status, classCode, waitlistRank);
}

describe('053_juku_selection', () => {
  it('11 テーブルすべてが bootstrap 経由で作られるべき', () => {
    const db = setupDb();
    const names = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
           AND (name LIKE 'juku_%' OR name = 'friend_selection_flags') ORDER BY name`,
      )
      .all()
      .map((r) => (r as { name: string }).name);
    // 完全一致では見ない: 後続の migration (055 の集客ファネル 3 テーブル等) が
    // 同じ接頭辞でテーブルを足すため、053 の 11 テーブルの存在だけを担保する
    expect(names).toEqual(
      expect.arrayContaining([
        'friend_selection_flags',
        'juku_activity_log',
        'juku_applications',
        'juku_classes',
        'juku_diagnosis_results',
        'juku_form_drafts',
        'juku_form_settings',
        'juku_idempotency_keys',
        'juku_notification_runs',
        'juku_notification_tests',
        'juku_notifications',
      ]),
    );
  });

  it('10月期の 10 クラスが seed され、再適用しても増えないべき', () => {
    const db = setupDb();
    const count = () =>
      (db.prepare(`SELECT COUNT(*) AS c FROM juku_classes WHERE cohort = '202610'`).get() as {
        c: number;
      }).c;
    expect(count()).toBe(10);

    db.exec(MIGRATION_JUKU);
    expect(count()).toBe(10);
  });

  it('存在しないクラスへの配席は複合 FK が拒否するべき', () => {
    const db = setupDb();
    expect(() => insertApplication(db, { classCode: 'Z9' })).toThrow(/FOREIGN KEY/i);
    insertApplication(db, { classCode: 'A1' });
  });

  it('同一期で補欠順位が重複する応募は作れないべき', () => {
    const db = setupDb();
    insertApplication(db, { id: 'app-1', submissionId: 'sub-1', waitlistRank: 1 });
    expect(() =>
      insertApplication(db, { id: 'app-2', submissionId: 'sub-2', waitlistRank: 1 }),
    ).toThrow(/UNIQUE/i);
  });

  it('補欠順位 NULL の応募は何件でも作れるべき', () => {
    const db = setupDb();
    insertApplication(db, { id: 'app-1', submissionId: 'sub-1' });
    insertApplication(db, { id: 'app-2', submissionId: 'sub-2' });
    const rows = db.prepare(`SELECT COUNT(*) AS c FROM juku_applications`).get() as { c: number };
    expect(rows.c).toBe(2);
  });

  it('1 応募 = 1 submission であるべき (form_submission_id の UNIQUE)', () => {
    const db = setupDb();
    insertApplication(db, { id: 'app-1', submissionId: 'sub-1' });
    expect(() => insertApplication(db, { id: 'app-2', submissionId: 'sub-1' })).toThrow(/UNIQUE/i);
  });

  it('1 応募者 × 1 種別の通知は 1 行までであるべき', () => {
    const db = setupDb();
    insertApplication(db);
    const insertNotification = (id: string) =>
      db
        .prepare(
          `INSERT INTO juku_notifications (id, application_id, type, result, rev)
           VALUES (?, 'app-1', 'accepted', 'sending', 'rev-n')`,
        )
        .run(id);
    insertNotification('n1');
    expect(() => insertNotification('n2')).toThrow(/UNIQUE/i);
  });

  it('同一期・同一種別で running の run は 1 本までであるべき', () => {
    const db = setupDb();
    const insertRun = (id: string, status: string) =>
      db
        .prepare(
          `INSERT INTO juku_notification_runs (id, cohort, round, type, status, expected_targets)
           VALUES (?, '202610', 1, 'accepted', ?, '[]')`,
        )
        .run(id, status);
    insertRun('run-1', 'running');
    expect(() => insertRun('run-2', 'running')).toThrow(/UNIQUE/i);
    insertRun('run-3', 'done');
  });

  it('1 募集ラウンド = 1 フォームであるべき', () => {
    const db = setupDb();
    db.exec(`INSERT INTO forms (id, name, fields) VALUES ('form-2', '別フォーム', '[]')`);
    const insertSettings = (formId: string, round: number) =>
      db
        .prepare(
          `INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
           VALUES (?, 'acc-1', '202610', ?, 1)`,
        )
        .run(formId, round);
    insertSettings('form-1', 1);
    expect(() => insertSettings('form-2', 1)).toThrow(/UNIQUE/i);
    insertSettings('form-2', 2);
  });

  it('募集ラウンドは 1 以上の整数だけを受け付けるべき', () => {
    const db = setupDb();
    const insertSettings = (formId: string, round: number) =>
      db
        .prepare(
          `INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
           VALUES (?, 'acc-1', '202610', ?, 1)`,
        )
        .run(formId, round);

    for (const invalid of [0, -1, 1.5]) {
      expect(() => insertSettings(`form-${invalid}`, invalid), `round=${invalid}`).toThrow(
        /CHECK constraint failed/i,
      );
    }
    insertSettings('form-1', 1);
    insertApplication(db);

    expect(() =>
      db
        .prepare(
          `INSERT INTO juku_applications
             (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
              duplicate_cleared, rev, confirmation_status, created_at, updated_at)
           VALUES ('app-bad', 'acc-1', '202610', 0, 'sub-2', 'friend-1', 'applied',
                   0, 'rev', 'pending', '2026-07-29T00:00:00.000+09:00',
                   '2026-07-29T00:00:00.000+09:00')`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i);
  });

  it('応募の最新診断は 1 件までであるべき (superseded=0 の部分 UNIQUE)', () => {
    const db = setupDb();
    insertApplication(db);
    const insertDiagnosis = (id: string, superseded: number) =>
      db
        .prepare(
          `INSERT INTO juku_diagnosis_results (id, external_id, application_id, superseded, archived)
           VALUES (?, ?, 'app-1', ?, 0)`,
        )
        .run(id, `ext-${id}`, superseded);
    insertDiagnosis('d1', 0);
    expect(() => insertDiagnosis('d2', 0)).toThrow(/UNIQUE/i);
    insertDiagnosis('d3', 1);
  });
});

describe('054_forms_juku_columns', () => {
  it('既存フォームの連続送信は冪等キー NULL のまま何度でも保存できるべき', () => {
    const db = setupDb();
    const insertSubmission = (id: string) =>
      db
        .prepare(
          `INSERT INTO form_submissions (id, form_id, data, idempotency_key)
           VALUES (?, 'form-1', '{}', NULL)`,
        )
        .run(id);
    insertSubmission('legacy-1');
    insertSubmission('legacy-2');
    insertSubmission('legacy-3');
    const row = db
      .prepare(`SELECT COUNT(*) AS c FROM form_submissions WHERE idempotency_key IS NULL`)
      .get() as { c: number };
    expect(row.c).toBe(5); // setupDb の sub-1 / sub-2 + 3 件
  });

  it('同じ冪等キーの submission は 2 件目を DB が拒否するべき', () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO form_submissions (id, form_id, data, idempotency_key)
       VALUES ('juku-1', 'form-1', '{}', 'key-1')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO form_submissions (id, form_id, data, idempotency_key)
           VALUES ('juku-2', 'form-1', '{}', 'key-1')`,
        )
        .run(),
    ).toThrow(/UNIQUE/i);
  });

  it('reward 抑止フラグは既定 0 (既存フォームの挙動不変) であるべき', () => {
    const db = setupDb();
    const row = db
      .prepare(`SELECT disable_reward_resolution FROM forms WHERE id = 'form-1'`)
      .get() as { disable_reward_resolution: number };
    expect(row.disable_reward_resolution).toBe(0);
  });
});
