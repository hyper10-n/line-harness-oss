import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  claimJukuNotificationRun,
  claimJukuNotificationTarget,
  closeJukuNotificationRun,
  finalizeJukuNotificationRun,
  getActiveJukuNotificationRun,
  getLatestJukuNotificationTest,
  isJukuNotificationSendable,
  listActiveJukuNotificationRuns,
  listJukuNotificationsByRun,
  listJukuNotificationsForCohort,
  listJukuOverCapacityClasses,
  overCapacityClassesFrom,
  parseExpectedTargets,
  recordJukuAltContact,
  resolveJukuNotification,
  resolveJukuNotificationManually,
  saveJukuNotificationTest,
  type JukuNotificationTargetSnapshot,
} from '../src/juku-notifications.js';
import { getJukuApplicationById } from '../src/juku-applications.js';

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

const COHORT = '202610';

function seedFriend(input: { id: string; lineUserId: string; isFollowing?: number }): void {
  sqlite
    .prepare(
      `INSERT INTO friends (id, line_user_id, line_account_id, display_name, is_following, created_at, updated_at)
       VALUES (?, ?, 'acc-1', ?, ?, '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(input.id, input.lineUserId, `友だち ${input.id}`, input.isFollowing ?? 1);
}

function seedApplication(input: {
  id: string;
  friendId: string | null;
  status?: string;
  classCode?: string | null;
  round?: number;
  duplicateKind?: 'old' | 'new' | null;
}): void {
  const submissionId = `sub-${input.id}`;
  sqlite
    .prepare(
      `INSERT INTO form_submissions (id, form_id, friend_id, data, created_at)
       VALUES (?, 'form-1', ?, '{}', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(submissionId, input.friendId);
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          class_code, duplicate_kind, duplicate_cleared, rev, confirmation_status,
          created_at, updated_at)
       VALUES (?, 'acc-1', ?, ?, ?, ?, ?, ?, ?, 0, ?, 'sent',
               '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(
      input.id,
      COHORT,
      input.round ?? 1,
      submissionId,
      input.friendId,
      input.status ?? 'accepted',
      input.classCode ?? null,
      input.duplicateKind ?? null,
      `rev-${input.id}`,
    );
}

const snapshotOf = (
  overrides: Partial<JukuNotificationTargetSnapshot> = {},
): JukuNotificationTargetSnapshot => ({
  applicationId: 'app-1',
  friendId: 'friend-1',
  lineUserId: 'U1',
  status: 'accepted',
  classCode: 'A1',
  ...overrides,
});

async function claimRun(overrides: { type?: 'accepted' | 'rejected'; targets?: JukuNotificationTargetSnapshot[] } = {}) {
  const result = await claimJukuNotificationRun(db, {
    cohort: COHORT,
    round: 1,
    type: overrides.type ?? 'accepted',
    variableValues: JSON.stringify({ deadline: '2026-08-26' }),
    expectedTargets: overrides.targets ?? [snapshotOf()],
    actorStaffId: 'staff-1',
    actorName: '高木',
  });
  if (!result.ok) throw new Error('claim failed');
  return result.run;
}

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
    INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
      VALUES ('form-1', 'acc-1', '202610', 1, 1);
  `);
  db = asD1(sqlite);

  seedFriend({ id: 'friend-1', lineUserId: 'U1' });
  seedApplication({ id: 'app-1', friendId: 'friend-1', classCode: 'A1' });
});

describe('run の claim (部分 UNIQUE による排他)', () => {
  test('running の run がある間に同一 期 × 種別 を claim すると 排他エラーで現行 run を返すべき', async () => {
    const first = await claimRun();

    const second = await claimJukuNotificationRun(db, {
      cohort: COHORT,
      round: 2,
      type: 'accepted',
      variableValues: null,
      expectedTargets: [],
      actorStaffId: null,
      actorName: null,
    });

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('running');
    expect(second.run?.id).toBe(first.id);
  });

  test('種別が違えば同一期でも並行して claim できるべき', async () => {
    await claimRun({ type: 'accepted' });
    const other = await claimJukuNotificationRun(db, {
      cohort: COHORT,
      round: 1,
      type: 'rejected',
      variableValues: null,
      expectedTargets: [],
      actorStaffId: null,
      actorName: null,
    });
    expect(other.ok).toBe(true);
    expect((await listActiveJukuNotificationRuns(db, COHORT)).length).toBe(2);
  });

  test('run を確定させた後は同一 期 × 種別 を再度 claim できるべき', async () => {
    const run = await claimRun();
    expect(await finalizeJukuNotificationRun(db, run.id, 'done')).toBe(true);

    const again = await claimRun();
    expect(again.id).not.toBe(run.id);
    expect((await getActiveJukuNotificationRun(db, COHORT, 'accepted'))?.id).toBe(again.id);
  });

  test('expected_targets は保存した宛先スナップショットを復元できるべき', async () => {
    const run = await claimRun({ targets: [snapshotOf(), snapshotOf({ applicationId: 'app-2' })] });
    expect(parseExpectedTargets(run).map((t) => t.applicationId)).toEqual(['app-1', 'app-2']);
  });
});

describe('宛先行の claim (run の expected_targets との照合)', () => {
  const claimTarget = (runId: string, applicationId = 'app-1') =>
    claimJukuNotificationTarget(db, {
      runId,
      type: 'accepted',
      applicationId,
      templateId: null,
      renderedContent: '当選しました',
      renderedMessageType: 'text',
      actorStaffId: 'staff-1',
      actorName: '高木',
    });

  test('expected_targets の保存値と現在値が一致する宛先は claim できるべき', async () => {
    const run = await claimRun();
    const claimed = await claimTarget(run.id);
    expect(claimed?.result).toBe('sending');
    expect(claimed?.sent_line_user_id).toBe('U1');
    expect(claimed?.sent_friend_id).toBe('friend-1');
    expect(claimed?.rendered_content).toBe('当選しました');
  });

  test('expected_targets に載っていない応募は claim できないべき', async () => {
    seedFriend({ id: 'friend-2', lineUserId: 'U2' });
    seedApplication({ id: 'app-2', friendId: 'friend-2', classCode: 'A1' });
    // run が保証するのは app-1 のみ。app-2 は「テストを通していない宛先」
    const run = await claimRun({ targets: [snapshotOf()] });

    expect(await claimTarget(run.id, 'app-2')).toBeNull();
    expect(await claimTarget(run.id, 'app-1')).not.toBeNull();
  });

  test('expected_targets が空の run では 1 件も claim できないべき', async () => {
    const run = await claimRun({ targets: [] });
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('同一 応募者 × 種別 の 2 回目の claim は 0 行になるべき (1 回まで の DB 保証)', async () => {
    const run = await claimRun();
    expect(await claimTarget(run.id)).not.toBeNull();
    expect(await claimTarget(run.id)).toBeNull();
    expect((await listJukuNotificationsByRun(db, run.id)).length).toBe(1);
  });

  test('run 作成後に状態が変わっていた宛先は claim できないべき', async () => {
    const run = await claimRun();
    sqlite.prepare(`UPDATE juku_applications SET status = 'confirmed' WHERE id = 'app-1'`).run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('配席が変わった宛先は claim できないべき', async () => {
    const run = await claimRun();
    sqlite.prepare(`UPDATE juku_applications SET class_code = 'A2' WHERE id = 'app-1'`).run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('保存値と違う配席で登録された宛先は claim できないべき', async () => {
    // run の保存値が A2、現在値が A1 (テスト後に配席を戻した状況)
    const run = await claimRun({ targets: [snapshotOf({ classCode: 'A2' })] });
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('配席が無い種別 (落選・補欠) でも classCode=null の一致で claim できるべき', async () => {
    seedFriend({ id: 'friend-2', lineUserId: 'U2' });
    seedApplication({ id: 'app-2', friendId: 'friend-2', status: 'rejected', classCode: null });
    const run = await claimJukuNotificationRun(db, {
      cohort: COHORT,
      round: 1,
      type: 'rejected',
      variableValues: null,
      expectedTargets: [
        {
          applicationId: 'app-2',
          friendId: 'friend-2',
          lineUserId: 'U2',
          status: 'rejected',
          classCode: null,
        },
      ],
      actorStaffId: null,
      actorName: null,
    });
    if (!run.ok) throw new Error('claim failed');

    const claimed = await claimJukuNotificationTarget(db, {
      runId: run.run.id,
      type: 'rejected',
      applicationId: 'app-2',
      templateId: null,
      renderedContent: '落選のご連絡',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    });
    expect(claimed?.result).toBe('sending');
    expect(claimed?.sent_line_user_id).toBe('U2');
  });

  test('ブロック済み (is_following=0) になった宛先は claim できないべき', async () => {
    const run = await claimRun();
    sqlite.prepare(`UPDATE friends SET is_following = 0 WHERE id = 'friend-1'`).run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('紐づけが外れた宛先は claim できないべき', async () => {
    const run = await claimRun();
    sqlite.prepare(`UPDATE juku_applications SET friend_id = NULL WHERE id = 'app-1'`).run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('別の友だちに付け替えられた宛先は claim できないべき', async () => {
    seedFriend({ id: 'friend-2', lineUserId: 'U2' });
    const run = await claimRun();
    sqlite
      .prepare(`UPDATE juku_applications SET friend_id = 'friend-2' WHERE id = 'app-1'`)
      .run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('重複扱いになった宛先は claim できないべき', async () => {
    const run = await claimRun();
    sqlite.prepare(`UPDATE juku_applications SET duplicate_kind = 'old' WHERE id = 'app-1'`).run();
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('run が閉じられた後は旧 invocation の claim が 0 行になるべき', async () => {
    const run = await claimRun();
    expect((await closeJukuNotificationRun(db, run.id)).ok).toBe(true);
    expect(await claimTarget(run.id)).toBeNull();
  });

  test('push 直前の再確認は run が閉じられていたら false を返すべき', async () => {
    const run = await claimRun();
    const claimed = (await claimTarget(run.id))!;
    expect(
      await isJukuNotificationSendable(db, { notificationId: claimed.id, runId: run.id }),
    ).toBe(true);

    sqlite
      .prepare(`UPDATE juku_notification_runs SET status = 'failed' WHERE id = ?`)
      .run(run.id);
    expect(
      await isJukuNotificationSendable(db, { notificationId: claimed.id, runId: run.id }),
    ).toBe(false);
  });

  test('push 直前の再確認は claim 後の状態変更を検知すべき', async () => {
    const run = await claimRun();
    const claimed = (await claimTarget(run.id))!;
    sqlite.prepare(`UPDATE juku_applications SET status = 'confirmed' WHERE id = 'app-1'`).run();

    expect(
      await isJukuNotificationSendable(db, { notificationId: claimed.id, runId: run.id }),
    ).toBe(false);
  });
});

describe('定員超過の検知 (spec §7.4.2)', () => {
  test('席を占有する 3 状態の配席が定員を超えたクラスを返すべき', async () => {
    expect(await listJukuOverCapacityClasses(db, COHORT)).toEqual([]);

    for (const suffix of ['b', 'c', 'd', 'e']) {
      seedFriend({ id: `friend-${suffix}`, lineUserId: `U-${suffix}` });
      seedApplication({
        id: `app-${suffix}`,
        friendId: `friend-${suffix}`,
        status: 'confirmed',
        classCode: 'A1',
      });
    }
    // A1 は定員 4 に対して 5 名 (app-1 + 4 名)
    expect(await listJukuOverCapacityClasses(db, COHORT)).toEqual(['A1']);
  });

  test('重複(旧) と当選系以外の仮置きは充足数に数えないべき', async () => {
    for (const suffix of ['b', 'c', 'd', 'e']) {
      seedFriend({ id: `friend-${suffix}`, lineUserId: `U-${suffix}` });
      seedApplication({
        id: `app-${suffix}`,
        friendId: `friend-${suffix}`,
        status: suffix === 'b' ? 'screening' : 'confirmed',
        classCode: 'A1',
        duplicateKind: suffix === 'c' ? 'old' : null,
      });
    }
    // 実際に席を占有しているのは app-1 / app-d / app-e の 3 名
    expect(await listJukuOverCapacityClasses(db, COHORT)).toEqual([]);
  });

  /**
   * 超過の判定は選考ボード (TS) と宛先ループ (SQL) の 2 か所から出る。
   * 片方だけ直されて定義が乖離する事故の検知線として、同じデータで同じ集合を
   * 返すことを固定する (TS 版は選考ボードの buildClassStats も参照している)。
   */
  test('SQL 版と TS 版の超過判定は同じクラス集合を返すべき', async () => {
    // 席占有 3 状態 / 選考中の仮置き / 重複(旧) / 重複(新) / 手動解除済み /
    // 未配席 / 別 cohort を混ぜる
    const seeds: Array<{
      id: string;
      status: string;
      classCode: string | null;
      duplicateKind?: 'old' | 'new' | null;
    }> = [
      { id: 'b', status: 'accepted', classCode: 'A1' },
      { id: 'c', status: 'promoted', classCode: 'A1' },
      { id: 'd', status: 'confirmed', classCode: 'A1' },
      { id: 'e', status: 'confirmed', classCode: 'A1' },
      { id: 'f', status: 'screening', classCode: 'A1' },
      { id: 'g', status: 'confirmed', classCode: 'A1', duplicateKind: 'old' },
      { id: 'h', status: 'confirmed', classCode: 'A2', duplicateKind: 'new' },
      { id: 'i', status: 'accepted', classCode: 'A2' },
      { id: 'j', status: 'rejected', classCode: null },
      { id: 'k', status: 'confirmed', classCode: 'A2' },
      { id: 'l', status: 'confirmed', classCode: 'A2' },
      { id: 'm', status: 'confirmed', classCode: 'A2' },
    ];
    for (const seed of seeds) {
      seedFriend({ id: `friend-${seed.id}`, lineUserId: `U-${seed.id}` });
      seedApplication({
        id: `app-${seed.id}`,
        friendId: `friend-${seed.id}`,
        status: seed.status,
        classCode: seed.classCode,
        duplicateKind: seed.duplicateKind ?? null,
      });
    }

    const classes = sqlite
      .prepare(`SELECT code, capacity FROM juku_classes WHERE cohort = ?`)
      .all(COHORT) as Array<{ code: string; capacity: number }>;
    const rows = sqlite
      .prepare(`SELECT status, class_code, duplicate_kind FROM juku_applications WHERE cohort = ?`)
      .all(COHORT) as Array<{
      status: string;
      class_code: string | null;
      duplicate_kind: string | null;
    }>;

    const fromSql = await listJukuOverCapacityClasses(db, COHORT);
    const fromTs = overCapacityClassesFrom(classes, rows);

    // A1 は 5 名 (app-1 + b/c/d/e。仮置きと重複(旧) は除く)、A2 は 5 名
    // (i/k/l/m + 重複(新) の h — 重複(新) は席を持ったままなので数える)
    expect(fromSql).toEqual(['A1', 'A2']);
    expect(fromTs).toEqual(fromSql);
  });

  test('超過が無いデータでも SQL 版と TS 版は一致すべき', async () => {
    const classes = sqlite
      .prepare(`SELECT code, capacity FROM juku_classes WHERE cohort = ?`)
      .all(COHORT) as Array<{ code: string; capacity: number }>;
    const rows = sqlite
      .prepare(`SELECT status, class_code, duplicate_kind FROM juku_applications WHERE cohort = ?`)
      .all(COHORT) as Array<{
      status: string;
      class_code: string | null;
      duplicate_kind: string | null;
    }>;

    expect(await listJukuOverCapacityClasses(db, COHORT)).toEqual([]);
    expect(overCapacityClassesFrom(classes, rows)).toEqual([]);
  });
});

describe('結果の確定 (単一バッチ)', () => {
  const claimOne = async () => {
    const run = await claimRun();
    const claimed = (await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: '当選しました',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    }))!;
    return { run, claimed };
  };

  test('成功の確定では messages_log が書かれるべき', async () => {
    const { run, claimed } = await claimOne();
    const { applied } = await resolveJukuNotification(db, {
      id: claimed.id,
      runId: run.id,
      result: 'success',
      messagesLog: {
        friendId: 'friend-1',
        lineAccountId: 'acc-1',
        messageType: 'text',
        content: '当選しました',
      },
    });

    expect(applied).toBe(true);
    const logs = sqlite
      .prepare(`SELECT * FROM messages_log WHERE source = 'juku_notification'`)
      .all() as Array<{ friend_id: string; content: string; line_account_id: string; delivery_type: string }>;
    expect(logs.length).toBe(1);
    expect(logs[0].friend_id).toBe('friend-1');
    expect(logs[0].line_account_id).toBe('acc-1');
    expect(logs[0].delivery_type).toBe('push');
  });

  test('失敗の確定では messages_log も 48h 期限も書かれないべき', async () => {
    const { run, claimed } = await claimOne();
    await resolveJukuNotification(db, {
      id: claimed.id,
      runId: run.id,
      result: 'failed',
      failureReason: 'push failed',
      messagesLog: {
        friendId: 'friend-1',
        lineAccountId: 'acc-1',
        messageType: 'text',
        content: '当選しました',
      },
      promotionDeadline: { applicationId: 'app-1', deadline: '2026-08-01T00:00:00.000+09:00' },
    });

    const logs = sqlite.prepare(`SELECT COUNT(*) AS n FROM messages_log`).get() as { n: number };
    expect(logs.n).toBe(0);
    expect((await getJukuApplicationById(db, 'app-1'))!.promotion_deadline).toBeNull();
  });

  test('繰り上げ当選の成功では 48h 期限が設定されるべき', async () => {
    const { run, claimed } = await claimOne();
    await resolveJukuNotification(db, {
      id: claimed.id,
      runId: run.id,
      result: 'success',
      messagesLog: null,
      promotionDeadline: { applicationId: 'app-1', deadline: '2026-08-01T00:00:00.000+09:00' },
    });
    expect((await getJukuApplicationById(db, 'app-1'))!.promotion_deadline).toBe(
      '2026-08-01T00:00:00.000+09:00',
    );
  });

  test('確定済みの宛先を再度確定しようとしたら 0 行で何も書かれないべき', async () => {
    const { run, claimed } = await claimOne();
    await resolveJukuNotification(db, { id: claimed.id, runId: run.id, result: 'success' });

    const second = await resolveJukuNotification(db, {
      id: claimed.id,
      runId: run.id,
      result: 'failed',
      messagesLog: {
        friendId: 'friend-1',
        lineAccountId: 'acc-1',
        messageType: 'text',
        content: 'x',
      },
    });
    expect(second.applied).toBe(false);
    const row = sqlite
      .prepare(`SELECT result FROM juku_notifications WHERE id = ?`)
      .get(claimed.id) as { result: string };
    expect(row.result).toBe('success');
  });

  test('結果不明の手動解消は成功として記録でき履歴が残るべき', async () => {
    const { claimed } = await claimOne();
    sqlite
      .prepare(`UPDATE juku_notifications SET result = 'unknown' WHERE id = ?`)
      .run(claimed.id);

    const { applied } = await resolveJukuNotificationManually(db, {
      id: claimed.id,
      result: 'success',
      messagesLog: {
        friendId: 'friend-1',
        lineAccountId: 'acc-1',
        messageType: 'text',
        content: '当選しました',
      },
      actorStaffId: 'staff-1',
      actorName: '高木',
    });

    expect(applied).toBe(true);
    const logs = sqlite.prepare(`SELECT COUNT(*) AS n FROM messages_log`).get() as { n: number };
    expect(logs.n).toBe(1);
    const activity = sqlite
      .prepare(`SELECT kind FROM juku_activity_log WHERE application_id = 'app-1'`)
      .all() as Array<{ kind: string }>;
    expect(activity.map((a) => a.kind)).toContain('notification');
  });
});

describe('run のクローズ', () => {
  test('未確定の宛先が残っている run はクローズできないべき', async () => {
    const run = await claimRun();
    await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    });

    const result = await closeJukuNotificationRun(db, run.id);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unresolved_targets');
    expect(result.unresolved.length).toBe(1);
  });

  test('宛先行がゼロで中断した run もクローズできるべき', async () => {
    const run = await claimRun();
    expect((await closeJukuNotificationRun(db, run.id)).ok).toBe(true);
    expect(await getActiveJukuNotificationRun(db, COHORT, 'accepted')).toBeNull();
  });

  test('確定済みの宛先だけなら残っていてもクローズできるべき', async () => {
    const run = await claimRun();
    const claimed = (await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    }))!;
    await resolveJukuNotification(db, { id: claimed.id, runId: run.id, result: 'success' });

    expect((await closeJukuNotificationRun(db, run.id)).ok).toBe(true);
  });

  test('終了済みの run を二重にクローズしないべき', async () => {
    const run = await claimRun();
    expect((await closeJukuNotificationRun(db, run.id)).ok).toBe(true);

    const second = await closeJukuNotificationRun(db, run.id);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe('not_running');
  });
});

describe('代替連絡の記録', () => {
  test('通知行が無い応募には alt_contact 行を作るべき', async () => {
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'accepted',
      expectedRev: 'rev-app-1',
      promotionDeadline: null,
      actorStaffId: 'staff-1',
      actorName: '高木',
      requiredStatus: 'accepted',
    });

    expect(result.ok).toBe(true);
    const rows = await listJukuNotificationsForCohort(db, COHORT);
    expect(rows.length).toBe(1);
    expect(rows[0].result).toBe('alt_contact');
    expect(rows[0].alt_contact_at).not.toBeNull();
  });

  test('送信失敗の行は alt_contact に更新すべき', async () => {
    const run = await claimRun();
    const claimed = (await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    }))!;
    await resolveJukuNotification(db, { id: claimed.id, runId: run.id, result: 'failed' });

    const current = (await getJukuApplicationById(db, 'app-1'))!;
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'accepted',
      expectedRev: current.rev,
      promotionDeadline: null,
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'accepted',
    });

    expect(result.ok).toBe(true);
    const rows = await listJukuNotificationsForCohort(db, COHORT);
    expect(rows.length).toBe(1);
    expect(rows[0].result).toBe('alt_contact');
  });

  test('送信済み (success) の行には記録できないべき', async () => {
    const run = await claimRun();
    const claimed = (await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    }))!;
    await resolveJukuNotification(db, { id: claimed.id, runId: run.id, result: 'success' });

    const current = (await getJukuApplicationById(db, 'app-1'))!;
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'accepted',
      expectedRev: current.rev,
      promotionDeadline: null,
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'accepted',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('already_recorded');
  });

  test('状態未確定 (sending) の行には記録できないべき', async () => {
    const run = await claimRun();
    await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    });

    const current = (await getJukuApplicationById(db, 'app-1'))!;
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'accepted',
      expectedRev: current.rev,
      promotionDeadline: null,
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'accepted',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('already_recorded');
  });

  test('応募の rev が古ければ通知も期限も書かれないべき (部分更新の禁止)', async () => {
    sqlite.prepare(`UPDATE juku_applications SET status = 'promoted' WHERE id = 'app-1'`).run();
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'promoted',
      expectedRev: 'stale-rev',
      promotionDeadline: '2026-08-01T00:00:00.000+09:00',
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'promoted',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('conflict');
    expect((await listJukuNotificationsForCohort(db, COHORT)).length).toBe(0);
    expect((await getJukuApplicationById(db, 'app-1'))!.promotion_deadline).toBeNull();
  });

  test('繰り上げ当選の記録では 48h 期限が同一バッチで設定されるべき', async () => {
    sqlite.prepare(`UPDATE juku_applications SET status = 'promoted' WHERE id = 'app-1'`).run();
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'promoted',
      expectedRev: 'rev-app-1',
      promotionDeadline: '2026-08-01T00:00:00.000+09:00',
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'promoted',
    });

    expect(result.ok).toBe(true);
    expect((await getJukuApplicationById(db, 'app-1'))!.promotion_deadline).toBe(
      '2026-08-01T00:00:00.000+09:00',
    );
  });

  test('種別の対象状態でない応募への新規記録は拒否すべき', async () => {
    // 落選者に当選通知の代替連絡を記録できると、通知記録と選考状態が食い違う
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'rejected',
      expectedRev: 'rev-app-1',
      promotionDeadline: null,
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'rejected',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('status_mismatch');
    expect(result.currentStatus).toBe('accepted');
    // 応募には 1 文字も書かれていない (rev も進んでいない)
    expect((await getJukuApplicationById(db, 'app-1'))!.rev).toBe('rev-app-1');
    expect((await listJukuNotificationsForCohort(db, COHORT)).length).toBe(0);
  });

  test('送信失敗の行があれば状態が変わった後でも追記できるべき', async () => {
    const run = await claimRun();
    const claimed = (await claimJukuNotificationTarget(db, {
      runId: run.id,
      type: 'accepted',
      applicationId: 'app-1',
      templateId: null,
      renderedContent: 'x',
      renderedMessageType: 'text',
      actorStaffId: null,
      actorName: null,
    }))!;
    await resolveJukuNotification(db, { id: claimed.id, runId: run.id, result: 'failed' });
    // 個別対応の途中で受講確定まで進んだ応募にも、失敗した通知の追記はできる
    sqlite.prepare(`UPDATE juku_applications SET status = 'confirmed' WHERE id = 'app-1'`).run();

    const current = (await getJukuApplicationById(db, 'app-1'))!;
    const result = await recordJukuAltContact(db, {
      applicationId: 'app-1',
      type: 'accepted',
      expectedRev: current.rev,
      promotionDeadline: null,
      actorStaffId: null,
      actorName: null,
      requiredStatus: 'accepted',
    });

    expect(result.ok).toBe(true);
    const rows = await listJukuNotificationsForCohort(db, COHORT);
    expect(rows[0].result).toBe('alt_contact');
  });
});

describe('テストゲートの記録', () => {
  test('直近のテストを 期 × ラウンド × 種別 で引けるべき', async () => {
    await saveJukuNotificationTest(db, {
      cohort: COHORT,
      round: 1,
      type: 'accepted',
      templateId: null,
      templateContentHash: 'hash-old',
      variablesHash: 'v1',
      targetsHash: 't1',
      actorStaffId: null,
    });
    await saveJukuNotificationTest(db, {
      cohort: COHORT,
      round: 1,
      type: 'accepted',
      templateId: null,
      templateContentHash: 'hash-new',
      variablesHash: 'v2',
      targetsHash: 't2',
      actorStaffId: null,
    });

    const latest = await getLatestJukuNotificationTest(db, {
      cohort: COHORT,
      round: 1,
      type: 'accepted',
    });
    expect(latest?.template_content_hash).toBe('hash-new');

    // ラウンドが違えばテストは共有されない (期限などの変数がラウンドごとに違う)
    expect(
      await getLatestJukuNotificationTest(db, { cohort: COHORT, round: 2, type: 'accepted' }),
    ).toBeNull();
  });
});
