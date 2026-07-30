import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyJukuDuplicateMarks,
  applyJukuTransition,
  createJukuApplication,
  getJukuApplicationByFormSubmissionId,
  getJukuApplicationsForFriendInRound,
} from '../src/juku-applications.js';
import { ensureTagByName } from '../src/tags.js';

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

describe('applyJukuTransition', () => {
  const NO_EFFECTS = {
    setClassCode: false,
    releaseClassCode: false,
    assignWaitlistRank: false,
    clearWaitlistRank: false,
    setRejectionReason: false,
  };

  function baseTransition(id: string, expectedRev: string) {
    return {
      id,
      expectedRev,
      toStatus: 'screening' as const,
      effects: { ...NO_EFFECTS },
      cohort: '202610',
      currentWaitlistRank: null,
      actorStaffId: 'env-owner',
      actorName: 'Owner',
    };
  }

  /** 補欠を rank 1..n で並べる。form_submissions も人数分用意する */
  async function seedWaitlist(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      const subId = `sub-w${i}`;
      sqlite
        .prepare(
          `INSERT INTO form_submissions (id, form_id, data, created_at) VALUES (?, 'form-1', '{}', ?)`,
        )
        .run(subId, `2026-07-0${i}T00:00:00.000+09:00`);
      const row = await createJukuApplication(db, {
        lineAccountId: 'acc-1',
        cohort: '202610',
        round: 1,
        formSubmissionId: subId,
        friendId: null,
      });
      sqlite
        .prepare(`UPDATE juku_applications SET status = 'waitlisted', waitlist_rank = ? WHERE id = ?`)
        .run(i, row.id);
      ids.push(row.id);
    }
    return ids;
  }

  function ranks(): Array<{ id: string; waitlist_rank: number | null }> {
    return sqlite
      .prepare(
        `SELECT id, waitlist_rank FROM juku_applications
          WHERE cohort = '202610' ORDER BY waitlist_rank IS NULL, waitlist_rank`,
      )
      .all() as Array<{ id: string; waitlist_rank: number | null }>;
  }

  test('楽観条件が合わなければ 1 行も書かないべき', async () => {
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    const result = await applyJukuTransition(db, {
      ...baseTransition(app.id, 'stale-rev'),
    });

    expect(result.applied).toBe(false);
    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;
    expect(row.status).toBe('applied');
    expect(row.rev).toBe(app.rev);
    const logs = sqlite.prepare(`SELECT COUNT(*) AS c FROM juku_activity_log`).get() as { c: number };
    expect(logs.c).toBe(0);
  });

  test('状態と rev を更新し履歴を残すべき', async () => {
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    const result = await applyJukuTransition(db, {
      ...baseTransition(app.id, app.rev),
      reason: '選考開始',
      detail: '{"from":"applied","to":"screening"}',
    });

    expect(result.applied).toBe(true);
    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;
    expect(row.status).toBe('screening');
    expect(row.rev).not.toBe(app.rev);
    const log = sqlite
      .prepare(`SELECT kind, reason, actor_staff_id, detail FROM juku_activity_log`)
      .get() as { kind: string; reason: string; actor_staff_id: string; detail: string };
    expect(log).toMatchObject({ kind: 'status', reason: '選考開始', actor_staff_id: 'env-owner' });
  });

  test('T3 当選は配席を設定すべき', async () => {
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    await applyJukuTransition(db, {
      ...baseTransition(app.id, app.rev),
      toStatus: 'accepted',
      effects: { ...NO_EFFECTS, setClassCode: true },
      classCode: 'A1',
    });

    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;
    expect(row).toMatchObject({ status: 'accepted', class_code: 'A1' });
  });

  test('T4 補欠化は補欠 0 件でも 1 番から採番すべき', async () => {
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    await applyJukuTransition(db, {
      ...baseTransition(app.id, app.rev),
      toStatus: 'waitlisted',
      effects: { ...NO_EFFECTS, assignWaitlistRank: true },
    });

    expect((await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!.waitlist_rank).toBe(1);
  });

  test('T4 補欠化は既存がいれば末尾に採番すべき', async () => {
    await seedWaitlist(3);
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));

    await applyJukuTransition(db, {
      ...baseTransition(app.id, app.rev),
      toStatus: 'waitlisted',
      effects: { ...NO_EFFECTS, assignWaitlistRank: true },
    });

    expect((await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!.waitlist_rank).toBe(4);
  });

  test('T8 繰り上げは先頭を抜いて後続の順位を詰めるべき (負数退避)', async () => {
    const [first, second, third] = await seedWaitlist(3);
    const target = (await getJukuApplicationByFormSubmissionId(db, 'sub-w1'))!;

    const result = await applyJukuTransition(db, {
      ...baseTransition(first, target.rev),
      toStatus: 'promoted',
      effects: { ...NO_EFFECTS, setClassCode: true, clearWaitlistRank: true },
      classCode: 'A1',
      currentWaitlistRank: 1,
    });

    expect(result.applied).toBe(true);
    const rows = Object.fromEntries(ranks().map((r) => [r.id, r.waitlist_rank]));
    expect(rows[first]).toBeNull(); // 繰り上げた本人は順位を持たない
    expect(rows[second]).toBe(1); // 2 → 1
    expect(rows[third]).toBe(2); // 3 → 2
    const promoted = (await getJukuApplicationByFormSubmissionId(db, 'sub-w1'))!;
    expect(promoted).toMatchObject({ status: 'promoted', class_code: 'A1' });
  });

  test('詰めで順位が動いた行は rev も同じバッチで進めるべき', async () => {
    const [first, second, third] = await seedWaitlist(3);
    const target = (await getJukuApplicationByFormSubmissionId(db, 'sub-w1'))!;
    const before = Object.fromEntries(
      (
        sqlite
          .prepare(`SELECT id, rev FROM juku_applications WHERE cohort = '202610'`)
          .all() as Array<{ id: string; rev: string }>
      ).map((r) => [r.id, r.rev]),
    );

    await applyJukuTransition(db, {
      ...baseTransition(first, target.rev),
      toStatus: 'promoted',
      effects: { ...NO_EFFECTS, setClassCode: true, clearWaitlistRank: true },
      classCode: 'A1',
      currentWaitlistRank: 1,
    });

    // 据え置くと、詰めの前に読んだ古い rev でその行を書けてしまう
    const after = Object.fromEntries(
      (
        sqlite
          .prepare(`SELECT id, rev FROM juku_applications WHERE cohort = '202610'`)
          .all() as Array<{ id: string; rev: string }>
      ).map((r) => [r.id, r.rev]),
    );
    expect(after[second]).not.toBe(before[second]);
    expect(after[third]).not.toBe(before[third]);
    expect(after[second]).not.toBe(after[third]);
  });

  test('中間の順位を抜いても前後が壊れないべき', async () => {
    const [first, second, third] = await seedWaitlist(3);
    const target = (await getJukuApplicationByFormSubmissionId(db, 'sub-w2'))!;

    await applyJukuTransition(db, {
      ...baseTransition(second, target.rev),
      toStatus: 'withdrawn',
      effects: { ...NO_EFFECTS, clearWaitlistRank: true },
      currentWaitlistRank: 2,
    });

    const rows = Object.fromEntries(ranks().map((r) => [r.id, r.waitlist_rank]));
    expect(rows[first]).toBe(1); // 前は動かない
    expect(rows[second]).toBeNull();
    expect(rows[third]).toBe(2); // 3 → 2
  });

  test('末尾を抜いた場合は他の順位が動かないべき', async () => {
    const [first, second, third] = await seedWaitlist(3);
    const target = (await getJukuApplicationByFormSubmissionId(db, 'sub-w3'))!;

    await applyJukuTransition(db, {
      ...baseTransition(third, target.rev),
      toStatus: 'rejected',
      effects: { ...NO_EFFECTS, clearWaitlistRank: true, setRejectionReason: true },
      rejectionReason: 'slot',
      currentWaitlistRank: 3,
    });

    const rows = Object.fromEntries(ranks().map((r) => [r.id, r.waitlist_rank]));
    expect(rows[first]).toBe(1);
    expect(rows[second]).toBe(2);
    expect(rows[third]).toBeNull();
    expect((await getJukuApplicationByFormSubmissionId(db, 'sub-w3'))!.rejection_reason).toBe('slot');
  });

  test('T7 辞退は配席を解放すべき', async () => {
    const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
    sqlite
      .prepare(`UPDATE juku_applications SET status = 'accepted', class_code = 'A1' WHERE id = ?`)
      .run(app.id);
    const seated = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;

    await applyJukuTransition(db, {
      ...baseTransition(app.id, seated.rev),
      toStatus: 'withdrawn',
      effects: { ...NO_EFFECTS, releaseClassCode: true },
    });

    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-old'))!;
    expect(row).toMatchObject({ status: 'withdrawn', class_code: null });
  });

  test('競合時は付随更新も履歴も書かれないべき', async () => {
    const [first] = await seedWaitlist(2);

    const result = await applyJukuTransition(db, {
      ...baseTransition(first, 'stale-rev'),
      toStatus: 'promoted',
      effects: { ...NO_EFFECTS, setClassCode: true, clearWaitlistRank: true },
      classCode: 'A1',
      currentWaitlistRank: 1,
    });

    expect(result.applied).toBe(false);
    const rows = ranks();
    expect(rows.map((r) => r.waitlist_rank)).toEqual([1, 2]); // 詰めが走っていない
    const row = (await getJukuApplicationByFormSubmissionId(db, 'sub-w1'))!;
    expect(row).toMatchObject({ status: 'waitlisted', class_code: null });
    const logs = sqlite.prepare(`SELECT COUNT(*) AS c FROM juku_activity_log`).get() as { c: number };
    expect(logs.c).toBe(0);
  });

  // 集客ファネル: 状態変更とタグ副作用の意図の記録を原子化する (§5.3)
  describe('tagEffect の同梱', () => {
    async function seedTag(): Promise<string> {
      return ensureTagByName(db, '塾202610_当選');
    }

    function pendingRows(): Array<{ friend_id: string; tag_preexisted: number }> {
      return sqlite
        .prepare(`SELECT friend_id, tag_preexisted FROM juku_tag_effect_pending`)
        .all() as Array<{ friend_id: string; tag_preexisted: number }>;
    }

    test('遷移成功時に pending を作り claimed を返すべき', async () => {
      const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
      const tagId = await seedTag();

      const result = await applyJukuTransition(db, {
        ...baseTransition(app.id, app.rev),
        tagEffect: { friendId: 'friend-1', tagId },
      });

      expect(result).toMatchObject({ applied: true, tagPendingClaimed: true });
      expect(pendingRows()).toEqual([{ friend_id: 'friend-1', tag_preexisted: 0 }]);
    });

    test('タグが既に付いていれば tag_preexisted=1 で記録すべき', async () => {
      const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
      const tagId = await seedTag();
      sqlite
        .prepare(`INSERT INTO friend_tags (friend_id, tag_id) VALUES ('friend-1', ?)`)
        .run(tagId);

      await applyJukuTransition(db, {
        ...baseTransition(app.id, app.rev),
        tagEffect: { friendId: 'friend-1', tagId },
      });

      expect(pendingRows()).toEqual([{ friend_id: 'friend-1', tag_preexisted: 1 }]);
    });

    test('以前からの pending が残っていれば claimed=false になるべき', async () => {
      const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
      const tagId = await seedTag();
      sqlite
        .prepare(
          `INSERT INTO juku_tag_effect_pending (friend_id, tag_id, tag_preexisted, created_at)
           VALUES ('friend-1', ?, 0, '2026-07-01T00:00:00.000+09:00')`,
        )
        .run(tagId);

      const result = await applyJukuTransition(db, {
        ...baseTransition(app.id, app.rev),
        tagEffect: { friendId: 'friend-1', tagId },
      });

      expect(result).toMatchObject({ applied: true, tagPendingClaimed: false });
    });

    test('楽観競合では pending も書かれないべき', async () => {
      const app = await createJukuApplication(db, baseInput('sub-old', 'friend-1'));
      const tagId = await seedTag();

      const result = await applyJukuTransition(db, {
        ...baseTransition(app.id, 'stale-rev'),
        tagEffect: { friendId: 'friend-1', tagId },
      });

      expect(result).toMatchObject({ applied: false, tagPendingClaimed: false });
      expect(pendingRows()).toEqual([]);
    });

    test('tagEffect なしの遷移は pending を作らないべき', async () => {
      const app = await createJukuApplication(db, baseInput('sub-old', null));

      const result = await applyJukuTransition(db, baseTransition(app.id, app.rev));

      expect(result).toMatchObject({ applied: true, tagPendingClaimed: false });
      expect(pendingRows()).toEqual([]);
    });
  });
});
