import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  clearJukuDuplicate,
  getJukuApplicationById,
  getJukuMaxWaitlistRank,
  listJukuActivityLog,
  listJukuApplications,
  listJukuOrphanSubmissions,
  patchJukuApplication,
  searchJukuFriendCandidates,
  setJukuApplicationFriend,
} from '../src/juku-applications.js';
import {
  addFriendSelectionFlag,
  listFriendSelectionFlags,
  removeFriendSelectionFlag,
} from '../src/juku-flags.js';
import { listJukuClasses } from '../src/juku-classes.js';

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

/** 応募 1 件を直接作る (作成経路の検証は juku-applications.test.ts が担当) */
function seedApplication(input: {
  id: string;
  submissionId: string;
  friendId?: string | null;
  status?: string;
  classCode?: string | null;
  waitlistRank?: number | null;
  answers?: Record<string, unknown>;
  round?: number;
  createdAt?: string;
  confirmationStatus?: string;
  integrityError?: string | null;
}): void {
  sqlite
    .prepare(
      `INSERT INTO form_submissions (id, form_id, friend_id, data, created_at)
       VALUES (?, 'form-1', ?, ?, ?)`,
    )
    .run(
      input.submissionId,
      input.friendId ?? null,
      JSON.stringify(input.answers ?? {}),
      input.createdAt ?? '2026-07-01T00:00:00.000+09:00',
    );
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          class_code, waitlist_rank, duplicate_cleared, rev, confirmation_status,
          integrity_error, created_at, updated_at)
       VALUES (?, 'acc-1', '202610', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.round ?? 1,
      input.submissionId,
      input.friendId ?? null,
      input.status ?? 'applied',
      input.classCode ?? null,
      input.waitlistRank ?? null,
      `rev-${input.id}`,
      input.confirmationStatus ?? 'sent',
      input.integrityError ?? null,
      input.createdAt ?? '2026-07-01T00:00:00.000+09:00',
      input.createdAt ?? '2026-07-01T00:00:00.000+09:00',
    );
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
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret'),
             ('acc-2', 'ch-2', '別OA', 'token2', 'secret2');
    INSERT INTO friends (id, line_user_id, display_name, metadata, line_account_id)
      VALUES ('friend-1', 'U1', '山田 花子', '{}', 'acc-1'),
             ('friend-2', 'U2', '佐藤 太郎', '{}', 'acc-1'),
             ('friend-x', 'UX', '別OAの人', '{}', 'acc-2');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
      VALUES ('form-1', 'acc-1', '202610', 1, 1);
  `);
  db = asD1(sqlite);
});

describe('listJukuClasses', () => {
  test('053 の seed で 10月期のクラスが 10 件返るべき', async () => {
    const classes = await listJukuClasses(db, '202610');

    expect(classes).toHaveLength(10);
    expect(classes[0].code).toBe('A1');
    expect(classes[0].capacity).toBe(4);
  });
});

describe('listJukuApplications', () => {
  test('回答・送信時刻・友だち・フラグを 1 行に集約すべき', async () => {
    seedApplication({
      id: 'app-1',
      submissionId: 'sub-1',
      friendId: 'friend-1',
      answers: { applicant_name: '山田 花子', class_choice_1: 'A1｜月曜12:00〜13:15｜10/5' },
    });
    await addFriendSelectionFlag(db, {
      friendId: 'friend-1',
      kind: 'caution',
      reason: '前回辞退',
      actorStaffId: 'staff-1',
      actorName: '横山',
    });

    const rows = await listJukuApplications(db, { cohort: '202610' });

    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].answers).applicant_name).toBe('山田 花子');
    expect(rows[0].submitted_at).toBe('2026-07-01T00:00:00.000+09:00');
    expect(rows[0].friend_display_name).toBe('山田 花子');
    expect(rows[0].flag_kinds).toBe('caution');
    // 通知が 1 件も無い応募でも空配列として扱えること (json_group_array の戻り)
    expect(JSON.parse(rows[0].notifications_json!)).toEqual([]);
    expect(rows[0].diagnosis_id).toBeNull();
    expect(rows[0].diagnosis_total).toBe(0);
  });

  test('id 指定では該当 1 行だけを同じ射影で返すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2' });

    const rows = await listJukuApplications(db, { id: 'app-2' });

    expect(rows.map((r) => r.id)).toEqual(['app-2']);
    expect(rows[0].submitted_at).toBe('2026-07-01T00:00:00.000+09:00');
  });

  test('round を指定するとそのラウンドだけを返すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', round: 1 });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', round: 2 });

    const round2 = await listJukuApplications(db, { cohort: '202610', round: 2 });

    expect(round2.map((r) => r.id)).toEqual(['app-2']);
  });

  test('当選系以外の配席 (仮置き) も行として返し、判定は呼び出し側に委ねるべき', async () => {
    seedApplication({
      id: 'app-1',
      submissionId: 'sub-1',
      status: 'screening',
      classCode: 'A1',
    });

    const rows = await listJukuApplications(db, { cohort: '202610' });

    expect(rows[0].status).toBe('screening');
    expect(rows[0].class_code).toBe('A1');
  });
});

describe('patchJukuApplication', () => {
  test('メモと配席を単一 CAS で書き、履歴を種別ごとに残すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', status: 'screening' });

    const result = await patchJukuApplication(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      cohort: '202610',
      note: 'バスツアー不可だが参加意欲は高い',
      classCode: 'A1',
      actor: ACTOR,
      logs: [{ kind: 'memo' }, { kind: 'seat' }],
    });

    expect(result.applied).toBe(true);
    const row = (await getJukuApplicationById(db, 'app-1'))!;
    expect(row.note).toBe('バスツアー不可だが参加意欲は高い');
    expect(row.class_code).toBe('A1');
    expect(row.rev).not.toBe('rev-app-1');
    const log = await listJukuActivityLog(db, 'app-1');
    expect(log.map((l) => l.kind).sort()).toEqual(['memo', 'seat']);
    expect(log[0].actor_name).toBe('横山');
  });

  test('rev が一致しなければ 1 行も書かず履歴も残さないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1' });

    const result = await patchJukuApplication(db, {
      id: 'app-1',
      expectedRev: 'stale',
      cohort: '202610',
      note: '書かれてはいけない',
      actor: ACTOR,
      logs: [{ kind: 'memo' }],
    });

    expect(result.applied).toBe(false);
    expect((await getJukuApplicationById(db, 'app-1'))!.note).toBeNull();
    expect(await listJukuActivityLog(db, 'app-1')).toHaveLength(0);
  });

  test('補欠順位を上へ動かすと間の順位が 1 つずつ繰り下がるべき', async () => {
    for (let i = 1; i <= 4; i++) {
      seedApplication({
        id: `app-${i}`,
        submissionId: `sub-${i}`,
        status: 'waitlisted',
        waitlistRank: i,
      });
    }

    const result = await patchJukuApplication(db, {
      id: 'app-4',
      expectedRev: 'rev-app-4',
      cohort: '202610',
      rankMove: { from: 4, to: 1 },
      actor: ACTOR,
      logs: [{ kind: 'rank' }],
    });

    expect(result.applied).toBe(true);
    const ranks = sqlite
      .prepare(`SELECT id, waitlist_rank FROM juku_applications ORDER BY waitlist_rank`)
      .all() as Array<{ id: string; waitlist_rank: number }>;
    expect(ranks).toEqual([
      { id: 'app-4', waitlist_rank: 1 },
      { id: 'app-1', waitlist_rank: 2 },
      { id: 'app-2', waitlist_rank: 3 },
      { id: 'app-3', waitlist_rank: 4 },
    ]);
  });

  test('順位が動いた行は rev も同じバッチで進めるべき', async () => {
    for (let i = 1; i <= 4; i++) {
      seedApplication({
        id: `app-${i}`,
        submissionId: `sub-${i}`,
        status: 'waitlisted',
        waitlistRank: i,
      });
    }

    await patchJukuApplication(db, {
      id: 'app-4',
      expectedRev: 'rev-app-4',
      cohort: '202610',
      rankMove: { from: 4, to: 1 },
      actor: ACTOR,
      logs: [{ kind: 'rank' }],
    });

    // 動いた 3 行の rev が据え置きだと、詰めの前に読んだ古い rev でその行を
    // 書けてしまい、順位変更が楽観制御をすり抜ける
    const moved = sqlite
      .prepare(`SELECT id, rev FROM juku_applications WHERE id IN ('app-1','app-2','app-3')`)
      .all() as Array<{ id: string; rev: string }>;
    for (const row of moved) {
      expect(row.rev, row.id).not.toBe(`rev-${row.id}`);
    }
    // 行ごとに違う値であること (同じ値だと 1 行の rev で他行も書ける)
    expect(new Set(moved.map((r) => r.rev)).size).toBe(3);
  });

  test('順位を動かさない更新では他の行の rev を触らないべき', async () => {
    for (let i = 1; i <= 2; i++) {
      seedApplication({
        id: `app-${i}`,
        submissionId: `sub-${i}`,
        status: 'waitlisted',
        waitlistRank: i,
      });
    }

    await patchJukuApplication(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      cohort: '202610',
      note: 'メモだけ',
      actor: ACTOR,
      logs: [{ kind: 'memo' }],
    });

    expect((await getJukuApplicationById(db, 'app-2'))!.rev).toBe('rev-app-2');
  });

  test('補欠順位を下へ動かすと間の順位が 1 つずつ繰り上がるべき', async () => {
    for (let i = 1; i <= 4; i++) {
      seedApplication({
        id: `app-${i}`,
        submissionId: `sub-${i}`,
        status: 'waitlisted',
        waitlistRank: i,
      });
    }

    await patchJukuApplication(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      cohort: '202610',
      rankMove: { from: 1, to: 3 },
      actor: ACTOR,
      logs: [{ kind: 'rank' }],
    });

    const ranks = sqlite
      .prepare(`SELECT id, waitlist_rank FROM juku_applications ORDER BY waitlist_rank`)
      .all() as Array<{ id: string; waitlist_rank: number }>;
    expect(ranks).toEqual([
      { id: 'app-2', waitlist_rank: 1 },
      { id: 'app-3', waitlist_rank: 2 },
      { id: 'app-1', waitlist_rank: 3 },
      { id: 'app-4', waitlist_rank: 4 },
    ]);
  });

  test('隣どうしの入れ替え (↑ 1 つ) でも重複順位を作らないべき', async () => {
    for (let i = 1; i <= 2; i++) {
      seedApplication({
        id: `app-${i}`,
        submissionId: `sub-${i}`,
        status: 'waitlisted',
        waitlistRank: i,
      });
    }

    await patchJukuApplication(db, {
      id: 'app-2',
      expectedRev: 'rev-app-2',
      cohort: '202610',
      rankMove: { from: 2, to: 1 },
      actor: ACTOR,
      logs: [{ kind: 'rank' }],
    });

    const ranks = sqlite
      .prepare(`SELECT id, waitlist_rank FROM juku_applications ORDER BY waitlist_rank`)
      .all() as Array<{ id: string; waitlist_rank: number }>;
    expect(ranks).toEqual([
      { id: 'app-2', waitlist_rank: 1 },
      { id: 'app-1', waitlist_rank: 2 },
    ]);
  });

  test('順位の移動は別ラウンドの補欠も含めて期全体で 1 本に保つべき', async () => {
    seedApplication({
      id: 'app-1',
      submissionId: 'sub-1',
      status: 'waitlisted',
      waitlistRank: 1,
      round: 1,
    });
    seedApplication({
      id: 'app-2',
      submissionId: 'sub-2',
      status: 'waitlisted',
      waitlistRank: 2,
      round: 2,
    });

    await patchJukuApplication(db, {
      id: 'app-2',
      expectedRev: 'rev-app-2',
      cohort: '202610',
      rankMove: { from: 2, to: 1 },
      actor: ACTOR,
      logs: [{ kind: 'rank' }],
    });

    const ranks = sqlite
      .prepare(`SELECT id, waitlist_rank FROM juku_applications ORDER BY waitlist_rank`)
      .all() as Array<{ id: string; waitlist_rank: number }>;
    expect(ranks).toEqual([
      { id: 'app-2', waitlist_rank: 1 },
      { id: 'app-1', waitlist_rank: 2 },
    ]);
  });
});

describe('getJukuMaxWaitlistRank', () => {
  test('補欠が 0 名なら 0 を返すべき', async () => {
    expect(await getJukuMaxWaitlistRank(db, '202610')).toBe(0);
  });

  test('期内の最大順位を返すべき', async () => {
    seedApplication({
      id: 'app-1',
      submissionId: 'sub-1',
      status: 'waitlisted',
      waitlistRank: 3,
    });

    expect(await getJukuMaxWaitlistRank(db, '202610')).toBe(3);
  });
});

describe('setJukuApplicationFriend', () => {
  test('紐づけると friend_id と rev が進み履歴が残るべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: null });

    const result = await setJukuApplicationFriend(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      friendId: 'friend-1',
      actor: ACTOR,
      log: { kind: 'link' },
    });

    expect(result.applied).toBe(true);
    const row = (await getJukuApplicationById(db, 'app-1'))!;
    expect(row.friend_id).toBe('friend-1');
    expect(row.rev).not.toBe('rev-app-1');
    expect((await listJukuActivityLog(db, 'app-1'))[0].kind).toBe('link');
  });

  test('解除では自応募の重複マークも同時に落とすべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-1' });
    sqlite
      .prepare(
        `UPDATE juku_applications SET duplicate_of = 'app-2', duplicate_kind = 'old' WHERE id = 'app-1'`,
      )
      .run();

    await setJukuApplicationFriend(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      friendId: null,
      actor: ACTOR,
      log: { kind: 'link' },
    });

    const row = (await getJukuApplicationById(db, 'app-1'))!;
    expect(row.friend_id).toBeNull();
    expect(row.duplicate_of).toBeNull();
    expect(row.duplicate_kind).toBeNull();
  });

  test('rev が一致しなければ紐づけも履歴も書かないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: null });

    const result = await setJukuApplicationFriend(db, {
      id: 'app-1',
      expectedRev: 'stale',
      friendId: 'friend-1',
      actor: ACTOR,
      log: { kind: 'link' },
    });

    expect(result.applied).toBe(false);
    expect((await getJukuApplicationById(db, 'app-1'))!.friend_id).toBeNull();
    expect(await listJukuActivityLog(db, 'app-1')).toHaveLength(0);
  });
});

describe('clearJukuDuplicate', () => {
  test('重複マークを落とし再構成の対象から外すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    sqlite
      .prepare(
        `UPDATE juku_applications SET duplicate_of = 'app-1', duplicate_kind = 'new' WHERE id = 'app-1'`,
      )
      .run();

    const result = await clearJukuDuplicate(db, {
      id: 'app-1',
      expectedRev: 'rev-app-1',
      actor: ACTOR,
      reason: '別の子どもの応募',
    });

    expect(result.applied).toBe(true);
    const row = (await getJukuApplicationById(db, 'app-1'))!;
    expect(row.duplicate_cleared).toBe(1);
    expect(row.duplicate_kind).toBeNull();
    const log = await listJukuActivityLog(db, 'app-1');
    expect(log[0].kind).toBe('duplicate_clear');
    expect(log[0].reason).toBe('別の子どもの応募');
  });
});

describe('searchJukuFriendCandidates', () => {
  test('応募と同じ OA の友だちだけを返すべき', async () => {
    const sameAccount = await searchJukuFriendCandidates(db, {
      lineAccountId: 'acc-1',
      query: '別OAの人',
    });

    expect(sameAccount).toHaveLength(0);
  });

  test('表示名の部分一致で候補を返すべき', async () => {
    const found = await searchJukuFriendCandidates(db, { lineAccountId: 'acc-1', query: '山田' });

    expect(found.map((f) => f.id)).toEqual(['friend-1']);
  });
});

describe('friend_selection_flags', () => {
  test('同じ種別の二重付与では最初の理由を保つべき', async () => {
    await addFriendSelectionFlag(db, {
      friendId: 'friend-1',
      kind: 'caution',
      reason: '最初の理由',
      actorStaffId: 'staff-1',
      actorName: '横山',
    });
    await addFriendSelectionFlag(db, {
      friendId: 'friend-1',
      kind: 'caution',
      reason: '後からの理由',
      actorStaffId: 'staff-2',
      actorName: '高木',
    });

    const flags = await listFriendSelectionFlags(db, 'friend-1');
    expect(flags).toHaveLength(1);
    expect(flags[0].reason).toBe('最初の理由');
  });

  test('解除は削除件数を返すべき', async () => {
    await addFriendSelectionFlag(db, {
      friendId: 'friend-1',
      kind: 'priority',
      reason: null,
      actorStaffId: null,
      actorName: 'system',
    });

    expect(await removeFriendSelectionFlag(db, { friendId: 'friend-1', kind: 'priority' })).toBe(
      true,
    );
    expect(await removeFriendSelectionFlag(db, { friendId: 'friend-1', kind: 'priority' })).toBe(
      false,
    );
  });
});

describe('listJukuOrphanSubmissions', () => {
  test('応募レコードが作られなかった juku フォームの回答だけを返すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1' });
    sqlite
      .prepare(
        `INSERT INTO form_submissions (id, form_id, data, created_at)
         VALUES ('sub-orphan', 'form-1', '{"applicant_name":"孤児 回答"}', '2026-07-02T00:00:00.000+09:00')`,
      )
      .run();
    // juku_form_settings に無いフォームの回答は対象外
    sqlite.prepare(`INSERT INTO forms (id, name, fields) VALUES ('form-2', '別', '[]')`).run();
    sqlite
      .prepare(
        `INSERT INTO form_submissions (id, form_id, data) VALUES ('sub-other', 'form-2', '{}')`,
      )
      .run();

    const orphans = await listJukuOrphanSubmissions(db, '202610');

    expect(orphans.map((o) => o.id)).toEqual(['sub-orphan']);
    expect(orphans[0].cohort).toBe('202610');
    expect(orphans[0].round).toBe(1);
  });
});
