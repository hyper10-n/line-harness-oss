import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  aggregateJukuDailySeries,
  jstDateOf,
  listJukuMilestones,
  observeJukuMilestones,
  rederiveJukuMilestones,
} from '../src/juku-milestones.js';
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
      VALUES ('sub-early', 'form-1', '{}', '2026-08-01T09:00:00.000+09:00');
    INSERT INTO form_submissions (id, form_id, data, created_at)
      VALUES ('sub-late', 'form-1', '{}', '2026-08-20T09:00:00.000+09:00');
  `);
  db = asD1(sqlite);
});

function seedApplication(
  id: string,
  submissionId: string,
  overrides: { duplicateKind?: 'old' | 'new' | null; friendId?: string | null } = {},
): void {
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          duplicate_kind, duplicate_cleared, rev, confirmation_status)
       VALUES (?, 'acc-1', '202610', 1, ?, ?, 'applied', ?, 0, ?, 'pending')`,
    )
    .run(
      id,
      submissionId,
      overrides.friendId === undefined ? 'friend-1' : overrides.friendId,
      overrides.duplicateKind ?? null,
      `rev-${id}`,
    );
}

function seedRegistration(
  id: string,
  values: {
    lineUserId?: string;
    cohort?: string | null;
    registeredAt: string;
    attendedAt?: string | null;
    deletedAt?: string | null;
  },
): void {
  sqlite
    .prepare(
      `INSERT INTO juku_seminar_registrations
         (id, line_account_id, external_id, line_user_id, cohort, session_id, session_date,
          session_start_at, status, attended_at, registered_at, deleted_at,
          source_updated_at, synced_at)
       VALUES (?, 'acc-1', ?, ?, ?, 'sess-1', '2026-09-01', '2026-09-01T10:00:00.000+09:00',
               ?, ?, ?, ?, '2026-08-01T00:00:00.000+09:00', '2026-08-01T00:00:00.000+09:00')`,
    )
    .run(
      id,
      `ext-${id}`,
      values.lineUserId ?? 'U1',
      values.cohort === undefined ? '202610' : values.cohort,
      values.attendedAt ? 'attended' : 'registered',
      values.attendedAt ?? null,
      values.registeredAt,
      values.deletedAt ?? null,
    );
}

function milestoneOf(stage: string, subjectKey: string) {
  return sqlite
    .prepare(
      `SELECT reached_at, reached_on FROM juku_funnel_milestones
        WHERE line_account_id = 'acc-1' AND cohort = '202610'
          AND stage = ? AND subject_key = ?`,
    )
    .get(stage, subjectKey) as { reached_at: string; reached_on: string } | undefined;
}

describe('055_juku_funnel マイグレーション', () => {
  test('3 テーブルが作られるべき', () => {
    const names = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
           ('juku_seminar_registrations','juku_funnel_milestones','juku_tag_effect_pending')
          ORDER BY name`,
      )
      .all() as Array<{ name: string }>;

    expect(names.map((row) => row.name)).toEqual([
      'juku_funnel_milestones',
      'juku_seminar_registrations',
      'juku_tag_effect_pending',
    ]);
  });

  test('友だち削除でミラー行は残り friend_id だけ NULL になるべき', () => {
    seedRegistration('r1', { registeredAt: '2026-08-01T10:00:00.000+09:00' });
    sqlite.prepare(`UPDATE juku_seminar_registrations SET friend_id = 'friend-1'`).run();

    sqlite.prepare(`DELETE FROM friends WHERE id = 'friend-1'`).run();

    const row = sqlite
      .prepare(`SELECT friend_id FROM juku_seminar_registrations WHERE id = 'r1'`)
      .get() as { friend_id: string | null };
    expect(row.friend_id).toBeNull();
  });

  test('友だち削除で pending 台帳の行は消えるべき', async () => {
    const tagId = await ensureTagByName(db, '塾202610_応募');
    sqlite
      .prepare(
        `INSERT INTO juku_tag_effect_pending (friend_id, tag_id, tag_preexisted, created_at)
         VALUES ('friend-1', ?, 0, '2026-08-01T00:00:00.000+09:00')`,
      )
      .run(tagId);

    sqlite.prepare(`DELETE FROM friends WHERE id = 'friend-1'`).run();

    const count = sqlite
      .prepare(`SELECT COUNT(*) AS c FROM juku_tag_effect_pending`)
      .get() as { c: number };
    expect(count.c).toBe(0);
  });
});

describe('ensureTagByName', () => {
  test('同じ名前を何度呼んでも 1 行に収束すべき', async () => {
    const first = await ensureTagByName(db, '説明会202610_申込');
    const second = await ensureTagByName(db, '説明会202610_申込');

    expect(second).toBe(first);
    const count = sqlite.prepare(`SELECT COUNT(*) AS c FROM tags`).get() as { c: number };
    expect(count.c).toBe(1);
  });

  test('color / created_at は既定値で埋まるべき', async () => {
    const id = await ensureTagByName(db, '診断_受診済み');

    const row = sqlite.prepare(`SELECT * FROM tags WHERE id = ?`).get(id) as {
      color: string;
      created_at: string;
    };
    expect(row.color).toBe('#3B82F6');
    expect(row.created_at).not.toBe('');
  });
});

describe('jstDateOf', () => {
  test('オフセット付き ISO はタイムゾーンを JST に変換して暦日を返すべき', () => {
    expect(jstDateOf('2026-08-01T00:10:00.000+09:00')).toBe('2026-08-01');
    // Z (UTC) も許容する — JST は UTC+9 なので 15:30 UTC は翌日の 00:30 JST
    expect(jstDateOf('2026-07-31T15:30:00.000Z')).toBe('2026-08-01');
  });

  test('オフセット無し (naive) の入力は throw すべき (Workers と開発機でタイムゾーン解釈が割れるため)', () => {
    expect(() => jstDateOf('2026-08-01T00:10:00.000')).toThrow(
      'timestamp missing timezone offset',
    );
  });
});

describe('observeJukuMilestones', () => {
  test('reachedAt がオフセット無しなら観測時に throw すべき (呼び出し元は全てオフセット付きで渡す契約)', async () => {
    await expect(
      observeJukuMilestones(db, 'acc-1', [
        {
          cohort: '202610',
          stage: 'seminar_attended',
          subjectKey: 'U1',
          reachedAt: '2026-08-05T10:00:00.000',
        },
      ]),
    ).rejects.toThrow('timestamp missing timezone offset');

    const count = sqlite
      .prepare(`SELECT COUNT(*) AS c FROM juku_funnel_milestones`)
      .get() as { c: number };
    expect(count.c).toBe(0);
  });

  test('初到達は一意で、後の観測では動かないべき', async () => {
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-05T10:00:00.000+09:00',
      },
    ]);
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-20T10:00:00.000+09:00',
      },
    ]);

    expect(milestoneOf('seminar_registered', 'U1')?.reached_on).toBe('2026-08-05');
  });

  test('より早い値の観測では更新されるべき', async () => {
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        reachedAt: '2026-08-20T10:00:00.000+09:00',
      },
    ]);
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        reachedAt: '2026-08-01T10:00:00.000+09:00',
      },
    ]);

    expect(milestoneOf('applied', 'friend-1')?.reached_on).toBe('2026-08-01');
  });

  test('insert-only モードでは既存の reached_at を早めないべき', async () => {
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        reachedAt: '2026-08-20T10:00:00.000+09:00',
      },
    ]);
    // 正本再選定で古い応募が有効へ切り替わっても日次は動かない (Phase 1 §4-4)
    await observeJukuMilestones(
      db,
      'acc-1',
      [
        {
          cohort: '202610',
          stage: 'applied',
          subjectKey: 'friend-1',
          reachedAt: '2026-08-01T10:00:00.000+09:00',
        },
      ],
      'insert-only',
    );

    expect(milestoneOf('applied', 'friend-1')?.reached_on).toBe('2026-08-20');
  });

  test('未知の stage は書き込む前に throw すべき', async () => {
    await expect(
      observeJukuMilestones(db, 'acc-1', [
        {
          cohort: '202610',
          stage: 'seminar_confirmed',
          subjectKey: 'U1',
          reachedAt: '2026-08-05T10:00:00.000+09:00',
        },
      ]),
    ).rejects.toThrow('unknown juku funnel stage');

    const count = sqlite
      .prepare(`SELECT COUNT(*) AS c FROM juku_funnel_milestones`)
      .get() as { c: number };
    expect(count.c).toBe(0);
  });

  test('reached_on は JST の暦日で切るべき', async () => {
    // UTC 表記で来ても JST に落として日付を決める
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_attended',
        subjectKey: 'U1',
        reachedAt: '2026-07-31T15:30:00.000Z',
      },
    ]);

    expect(milestoneOf('seminar_attended', 'U1')?.reached_on).toBe('2026-08-01');
    expect(jstDateOf('2026-08-01T00:10:00.000+09:00')).toBe('2026-08-01');
  });

  test('attended_at の消失 (参加後退) だけでは seminar_attended milestone は動かないべき (状態変化 — Phase 1 §4-4 の不変条件)', async () => {
    seedRegistration('r1', {
      registeredAt: '2026-08-05T10:00:00.000+09:00',
      attendedAt: '2026-08-10T10:00:00.000+09:00',
    });
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_attended',
        subjectKey: 'U1',
        reachedAt: '2026-08-10T10:00:00.000+09:00',
      },
    ]);

    // 参加後退 (attended_at の消失) は帰属の訂正ではなく状態変化。
    // rederiveJukuMilestones を明示的に呼ばない限り milestone は追随しない —
    // §6 の「attended_regression では再導出しない」不変条件をここで直接固定する
    sqlite
      .prepare(
        `UPDATE juku_seminar_registrations
            SET attended_at = NULL, status = 'registered'
          WHERE id = 'r1'`,
      )
      .run();

    expect(milestoneOf('seminar_attended', 'U1')?.reached_on).toBe('2026-08-10');
  });
});

describe('rederiveJukuMilestones', () => {
  test('根拠を失った説明会 milestone は削除されるべき', async () => {
    seedRegistration('r1', {
      registeredAt: '2026-08-05T10:00:00.000+09:00',
      deletedAt: '2026-08-10T00:00:00.000+09:00',
    });
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-05T10:00:00.000+09:00',
      },
    ]);

    const result = await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
    ]);

    expect(result.deleted).toBe(1);
    expect(milestoneOf('seminar_registered', 'U1')).toBeUndefined();
  });

  test('残存根拠があれば最早値へ再導出し、遅い方向にも動かすべき', async () => {
    // 訂正で早い方の根拠 (tombstone) が消え、残るのは遅い行だけ
    seedRegistration('r-old', {
      registeredAt: '2026-08-01T10:00:00.000+09:00',
      deletedAt: '2026-08-10T00:00:00.000+09:00',
    });
    seedRegistration('r-new', { registeredAt: '2026-08-15T10:00:00.000+09:00' });
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-01T10:00:00.000+09:00',
      },
    ]);

    await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
    ]);

    expect(milestoneOf('seminar_registered', 'U1')?.reached_on).toBe('2026-08-15');
  });

  test('cohort 移動は旧期の消込みと新期の記録で移送になるべき', async () => {
    seedRegistration('r1', { cohort: '202704', registeredAt: '2026-08-05T10:00:00.000+09:00' });
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-05T10:00:00.000+09:00',
      },
    ]);

    await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
      { cohort: '202704', stage: 'seminar_registered', subjectKey: 'U1' },
    ]);

    expect(milestoneOf('seminar_registered', 'U1')).toBeUndefined();
    const moved = sqlite
      .prepare(
        `SELECT reached_on FROM juku_funnel_milestones
          WHERE cohort = '202704' AND stage = 'seminar_registered' AND subject_key = 'U1'`,
      )
      .get() as { reached_on: string };
    expect(moved.reached_on).toBe('2026-08-05');
  });

  test('applied は有効応募の最早提出日時から再導出すべき', async () => {
    seedApplication('app-late', 'sub-late');
    seedApplication('app-early', 'sub-early');
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        reachedAt: '2026-08-20T09:00:00.000+09:00',
      },
    ]);

    await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'applied', subjectKey: 'friend-1' },
    ]);

    expect(milestoneOf('applied', 'friend-1')?.reached_on).toBe('2026-08-01');
  });

  test('紐づけが完全に外れた applied milestone は削除されるべき', async () => {
    seedApplication('app-1', 'sub-early', { friendId: null });
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        reachedAt: '2026-08-01T09:00:00.000+09:00',
      },
    ]);

    const result = await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'applied', subjectKey: 'friend-1' },
    ]);

    expect(result.deleted).toBe(1);
    expect(milestoneOf('applied', 'friend-1')).toBeUndefined();
  });

  test('重複マーク付きの応募は applied の根拠にしないべき', async () => {
    seedApplication('app-dup', 'sub-early', { duplicateKind: 'old' });
    seedApplication('app-primary', 'sub-late');

    await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'applied', subjectKey: 'friend-1' },
    ]);

    expect(milestoneOf('applied', 'friend-1')?.reached_on).toBe('2026-08-20');
  });

  test('同じ target を重ねて渡しても 1 回しか処理しないべき (冪等)', async () => {
    seedApplication('app-1', 'sub-early');

    const result = await rederiveJukuMilestones(db, 'acc-1', [
      { cohort: '202610', stage: 'applied', subjectKey: 'friend-1' },
      { cohort: '202610', stage: 'applied', subjectKey: 'friend-1' },
    ]);

    expect(result.written).toBe(1);
    expect(await listJukuMilestones(db, { lineAccountId: 'acc-1', stage: 'applied' })).toHaveLength(
      1,
    );
  });
});

describe('aggregateJukuDailySeries', () => {
  test('stage × reached_on で数え、範囲は半開区間であるべき', async () => {
    await observeJukuMilestones(db, 'acc-1', [
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U1',
        reachedAt: '2026-08-01T10:00:00.000+09:00',
      },
      {
        cohort: '202610',
        stage: 'seminar_registered',
        subjectKey: 'U2',
        reachedAt: '2026-08-01T11:00:00.000+09:00',
      },
      {
        cohort: '202610',
        stage: 'seminar_attended',
        subjectKey: 'U1',
        reachedAt: '2026-08-31T10:00:00.000+09:00',
      },
    ]);

    const rows = await aggregateJukuDailySeries(db, 'acc-1', '202610', {
      from: '2026-08-01',
      to: '2026-08-31',
    });

    expect(rows).toEqual([
      { stage: 'seminar_registered', reached_on: '2026-08-01', count: 2 },
    ]);
  });
});
