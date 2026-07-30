import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  aggregateJukuFriendAddDaily,
  aggregateJukuSeminarKpi,
  countJukuApplicationPersons,
  countJukuOpenSeats,
  countJukuSeminarApplicationOverlap,
  countJukuSeminarHealth,
  countJukuSeminarRows,
  getJukuMilestoneDateBounds,
  getTagIdsByNames,
  listJukuSeminarCohortAccounts,
  listJukuSeminarSessionStats,
  listJukuSeminarSyncConfigRows,
} from '../src/juku-funnel-dashboard.js';
import { ensureTagByName } from '../src/tags.js';

// ダッシュボードの集計 (実装要件定義書 §7)。KPI の数え方 (distinct・参加判定・
// 開催済みの境界・1 人 1 分類) は SQL の意味論そのものなので、実 SQLite に対して
// 固定する。ルート側の政策 (OA スコープ・round の適用範囲・表示範囲) は
// apps/worker の juku-dashboard-routes.test.ts が持つ。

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
      // bind なしの first()/all() も実 D1 と同じく使えるようにする
      return { ...bound(query, []), bind: (...params: unknown[]) => bound(query, params) };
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

/** 集計の基準時刻。session_start_at と同じ表記 (+09:00) で渡す契約 */
const NOW = '2026-10-15T12:00:00.000+09:00';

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
  `);
  db = asD1(sqlite);
});

interface SeminarRowInput {
  externalId: string;
  lineUserId: string;
  accountId?: string;
  cohort?: string | null;
  sessionId?: string;
  sessionDate?: string;
  sessionStartAt?: string;
  status?: 'registered' | 'cancelled' | 'attended';
  attendedAt?: string | null;
  registeredAt?: string;
  deletedAt?: string | null;
  friendId?: string | null;
  integrityError?: string | null;
}

function insertSeminar(input: SeminarRowInput): void {
  sqlite
    .prepare(
      `INSERT INTO juku_seminar_registrations
         (id, line_account_id, external_id, line_user_id, friend_id, cohort, session_id,
          session_date, session_start_at, status, attended_at, registered_at, deleted_at,
          source_updated_at, integrity_error, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `reg-${input.externalId}`,
      input.accountId ?? 'acc-1',
      input.externalId,
      input.lineUserId,
      input.friendId ?? null,
      input.cohort === undefined ? '202610' : input.cohort,
      input.sessionId ?? 'sess-past',
      input.sessionDate ?? '2026-10-01',
      input.sessionStartAt ?? '2026-10-01T10:00:00.000+09:00',
      input.status ?? 'registered',
      input.attendedAt ?? null,
      input.registeredAt ?? '2026-09-01T10:00:00.000+09:00',
      input.deletedAt ?? null,
      '2026-10-02T00:00:00.000+09:00',
      input.integrityError ?? null,
      '2026-10-02T00:00:00.000+09:00',
    );
}

function insertFriend(id: string, lineUserId: string, accountId = 'acc-1', createdAt?: string): void {
  sqlite
    .prepare(
      `INSERT INTO friends (id, line_user_id, metadata, line_account_id${createdAt ? ', created_at' : ''})
       VALUES (?, ?, '{}', ?${createdAt ? ', ?' : ''})`,
    )
    .run(...(createdAt ? [id, lineUserId, accountId, createdAt] : [id, lineUserId, accountId]));
}

interface ApplicationInput {
  id: string;
  friendId: string | null;
  status?: string;
  round?: number;
  cohort?: string;
  classCode?: string | null;
  duplicateKind?: 'old' | 'new' | null;
  accountId?: string;
}

function insertApplication(input: ApplicationInput): void {
  sqlite
    .prepare(`INSERT INTO form_submissions (id, form_id, data) VALUES (?, 'form-1', '{}')`)
    .run(`sub-${input.id}`);
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          class_code, duplicate_kind, rev)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.accountId ?? 'acc-1',
      input.cohort ?? '202610',
      input.round ?? 1,
      `sub-${input.id}`,
      input.friendId,
      input.status ?? 'applied',
      input.classCode ?? null,
      input.duplicateKind ?? null,
      `rev-${input.id}`,
    );
}

describe('aggregateJukuSeminarKpi — KPI 1 / 1′ / 2 と不参加', () => {
  test('同一人物の複数申込は 1 人として distinct で数えるべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', sessionId: 'sess-a' });
    insertSeminar({ externalId: 'e2', lineUserId: 'U1', sessionId: 'sess-b' });
    insertSeminar({ externalId: 'e3', lineUserId: 'U2', sessionId: 'sess-a' });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registered).toBe(2);
    expect(kpi.registeredHeld).toBe(2);
  });

  test('取消のみの人は申込者から外れ、取消後に実参加した人は含めるべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', status: 'cancelled' });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U2',
      status: 'cancelled',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registered).toBe(1);
    expect(kpi.attended).toBe(1);
  });

  test('参加の判定は attended_at のみで status に依らないべき', async () => {
    // status だけ attended (attended_at 未設定) は参加に数えない
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', status: 'attended' });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U2',
      status: 'registered',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.attended).toBe(1);
    expect(kpi.registered).toBe(2);
  });

  test('開催前セッションにのみ申し込んだ人は 1′ に入らず未到来になるべき', async () => {
    insertSeminar({
      externalId: 'e1',
      lineUserId: 'U1',
      sessionId: 'sess-future',
      sessionStartAt: '2026-11-01T10:00:00.000+09:00',
    });
    insertSeminar({ externalId: 'e2', lineUserId: 'U2', sessionId: 'sess-past' });
    // 開催前と開催済みの両方に申し込んだ人は 1' に含める (混在ケース)
    insertSeminar({ externalId: 'e3', lineUserId: 'U3', sessionId: 'sess-past' });
    insertSeminar({
      externalId: 'e4',
      lineUserId: 'U3',
      sessionId: 'sess-future',
      sessionStartAt: '2026-11-01T10:00:00.000+09:00',
    });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registered).toBe(3);
    expect(kpi.registeredHeld).toBe(2);
    // KPI 3' は 1 − 1' の恒等式 (呼び出し側が引く)
    expect(kpi.registered - kpi.registeredHeld).toBe(1);
  });

  test('開催済みの境界は now との辞書順比較で 1 分単位まで正しく効くべき', async () => {
    insertSeminar({
      externalId: 'e1',
      lineUserId: 'U1',
      sessionId: 'sess-just-past',
      sessionStartAt: '2026-10-15T11:59:00.000+09:00',
    });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U2',
      sessionId: 'sess-just-future',
      sessionStartAt: '2026-10-15T12:01:00.000+09:00',
    });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registeredHeld).toBe(1);
    expect(kpi.registered).toBe(2);
  });

  test('tombstone 行と別 OA・別期の行は集計に入らないべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', deletedAt: '2026-10-03T00:00:00.000+09:00' });
    insertSeminar({ externalId: 'e2', lineUserId: 'U2', cohort: '202604' });
    insertSeminar({ externalId: 'e3', lineUserId: 'U3', accountId: 'acc-2' });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registered).toBe(0);
  });

  test('友だち未解決は人単位で数え、1 行でも解決済みなら解決扱いにすべき', async () => {
    insertFriend('friend-1', 'U1');
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', friendId: 'friend-1', sessionId: 'sess-a' });
    // 同じ人の別行がまだ未解決でも「人としては解決済み」
    insertSeminar({ externalId: 'e2', lineUserId: 'U1', sessionId: 'sess-b' });
    insertSeminar({ externalId: 'e3', lineUserId: 'U2', sessionId: 'sess-a' });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.registeredHeld).toBe(2);
    expect(kpi.registeredHeldUnresolved).toBe(1);
  });

  test('一度も参加しなかった申込者は開催済みの未参加かつ参加行なしで数えるべき', async () => {
    // 開催済みに未参加 + 別セッションで参加 → 対象外
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', sessionId: 'sess-a' });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U1',
      sessionId: 'sess-b',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });
    // 開催済みに未参加のみ → 対象
    insertSeminar({ externalId: 'e3', lineUserId: 'U2', sessionId: 'sess-a' });
    // 開催前に申込のみ → 対象外
    insertSeminar({
      externalId: 'e4',
      lineUserId: 'U3',
      sessionId: 'sess-future',
      sessionStartAt: '2026-11-01T10:00:00.000+09:00',
    });
    // 取消のみ → 対象外 (status が registered でない)
    insertSeminar({ externalId: 'e5', lineUserId: 'U4', status: 'cancelled' });

    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi.neverAttended).toBe(1);
  });

  test('行が無い期ではすべて 0 を返すべき', async () => {
    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });

    expect(kpi).toEqual({
      registered: 0,
      registeredHeld: 0,
      registeredHeldUnresolved: 0,
      attended: 0,
      attendedUnresolved: 0,
      neverAttended: 0,
    });
  });
});

describe('listJukuSeminarSessionStats — 1 人 1 分類', () => {
  test('参加 > 申込 > キャンセルの優先順位で 1 人 1 分類に畳むべき', async () => {
    // 同一セッションで cancelled → 再申込 → 参加 の 3 行を持つ人は「参加」1 人
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', sessionId: 'sess-a', status: 'cancelled' });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U1',
      sessionId: 'sess-a',
      status: 'attended',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });
    // cancelled と registered を併せ持つ人は「申込」
    insertSeminar({ externalId: 'e3', lineUserId: 'U2', sessionId: 'sess-a', status: 'cancelled' });
    insertSeminar({ externalId: 'e4', lineUserId: 'U2', sessionId: 'sess-a', status: 'registered' });
    // cancelled のみは「キャンセル」
    insertSeminar({ externalId: 'e5', lineUserId: 'U3', sessionId: 'sess-a', status: 'cancelled' });

    const [session] = await listJukuSeminarSessionStats(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(session.attended).toBe(1);
    expect(session.registeredOnly).toBe(1);
    expect(session.cancelled).toBe(1);
  });

  test('セッションは開催日の昇順で返し、attended_at 未設定の status=attended は申込に数えるべき', async () => {
    insertSeminar({
      externalId: 'e1',
      lineUserId: 'U1',
      sessionId: 'sess-late',
      sessionDate: '2026-10-20',
    });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U2',
      sessionId: 'sess-early',
      sessionDate: '2026-10-05',
      status: 'attended',
    });

    const sessions = await listJukuSeminarSessionStats(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(sessions.map((s) => s.sessionId)).toEqual(['sess-early', 'sess-late']);
    expect(sessions[0].registeredOnly).toBe(1);
    expect(sessions[0].attended).toBe(0);
  });
});

describe('countJukuApplicationPersons — KPI 4 / 6 / 7 / 補欠', () => {
  test('有効応募を friend で distinct し、未紐づけは件数で分けて返すべき', async () => {
    insertFriend('friend-1', 'U1');
    insertFriend('friend-2', 'U2');
    insertApplication({ id: 'app-1', friendId: 'friend-1', round: 1 });
    // 同一人物の別ラウンド応募は期集計では 1 人
    insertApplication({ id: 'app-2', friendId: 'friend-1', round: 2 });
    insertApplication({ id: 'app-3', friendId: 'friend-2' });
    // 未紐づけは 2 件として過大に出る (人単位に畳めない — 画面に注記)
    insertApplication({ id: 'app-4', friendId: null });
    insertApplication({ id: 'app-5', friendId: null });
    // 重複マーク付きは有効応募から除く
    insertApplication({ id: 'app-6', friendId: 'friend-2', duplicateKind: 'old' });

    const total = await countJukuApplicationPersons(db, { cohort: '202610' });

    expect(total).toEqual({ friends: 2, unlinked: 2 });
  });

  test('round 指定はそのラウンドの応募だけを数えるべき', async () => {
    insertFriend('friend-1', 'U1');
    insertFriend('friend-2', 'U2');
    insertApplication({ id: 'app-1', friendId: 'friend-1', round: 1 });
    insertApplication({ id: 'app-2', friendId: 'friend-2', round: 2 });

    const round2 = await countJukuApplicationPersons(db, { cohort: '202610', round: 2 });

    expect(round2.friends).toBe(1);
  });

  test('status 指定で当選 (現在) と受講確定を分けて数えるべき', async () => {
    insertFriend('friend-1', 'U1');
    insertFriend('friend-2', 'U2');
    insertFriend('friend-3', 'U3');
    insertApplication({ id: 'app-1', friendId: 'friend-1', status: 'accepted' });
    insertApplication({ id: 'app-2', friendId: 'friend-2', status: 'confirmed' });
    insertApplication({ id: 'app-3', friendId: 'friend-3', status: 'waitlisted' });

    const accepted = await countJukuApplicationPersons(db, {
      cohort: '202610',
      statuses: ['accepted', 'confirmed', 'promoted'],
    });
    const confirmed = await countJukuApplicationPersons(db, {
      cohort: '202610',
      statuses: ['confirmed'],
    });
    const waitlisted = await countJukuApplicationPersons(db, {
      cohort: '202610',
      statuses: ['waitlisted'],
    });

    expect(accepted.friends).toBe(2);
    expect(confirmed.friends).toBe(1);
    expect(waitlisted.friends).toBe(1);
  });
});

describe('countJukuOpenSeats', () => {
  test('定員合計から当選系の配席済み件数を引くべき (round では絞らない)', async () => {
    insertFriend('friend-1', 'U1');
    insertFriend('friend-2', 'U2');
    // 202610 のクラスマスタは migration 053 が 10 クラス × 4 席 = 40 席を投入する
    insertApplication({ id: 'app-1', friendId: 'friend-1', status: 'accepted', classCode: 'A1' });
    insertApplication({
      id: 'app-2',
      friendId: 'friend-2',
      status: 'confirmed',
      classCode: 'A2',
      round: 2,
    });
    // 当選系でない配席 (仮置き) と配席なしの当選は引かない
    insertApplication({ id: 'app-3', friendId: null, status: 'screening', classCode: 'B1' });
    insertApplication({ id: 'app-4', friendId: null, status: 'accepted', classCode: null });

    expect(await countJukuOpenSeats(db, '202610')).toBe(38);
  });

  test('定員超過のクラスがあると選考ボードのクラス別クランプとは差が出るべき', async () => {
    // ダッシュボードの算式 (Phase 1 §6-1 3 / §7) は期全体の単純差なので、
    // 1 クラスが定員超過でも超過分を 0 で止めない。選考ボードの emptySeats は
    // クラスごとに max(0, capacity - filled) で畳むため 36 になる —
    // 「同じ 空席 ラベルで値が違い得る」ことを仕様として固定する
    for (let i = 0; i < 5; i++) {
      insertFriend(`friend-${i}`, `U${i}`);
      insertApplication({
        id: `app-${i}`,
        friendId: `friend-${i}`,
        status: 'accepted',
        classCode: 'A1',
      });
    }

    expect(await countJukuOpenSeats(db, '202610')).toBe(35);
  });
});

describe('countJukuSeminarApplicationOverlap — KPI 5 / 9 の分子', () => {
  beforeEach(() => {
    insertFriend('friend-1', 'U1');
    insertFriend('friend-2', 'U2');
    insertFriend('friend-3', 'U3');
    // U1: 参加 + 応募 (当選) / U2: 参加のみ / U3: 応募のみ
    insertSeminar({
      externalId: 'e1',
      lineUserId: 'U1',
      friendId: 'friend-1',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });
    insertSeminar({
      externalId: 'e2',
      lineUserId: 'U2',
      friendId: 'friend-2',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });
    insertApplication({ id: 'app-1', friendId: 'friend-1', status: 'accepted' });
    insertApplication({ id: 'app-3', friendId: 'friend-3' });
  });

  test('参加者と応募者の積集合を数え、当選・確定を内訳で返すべき', async () => {
    const overlap = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(overlap).toEqual({ applied: 1, accepted: 1, confirmed: 0 });
  });

  test('積集合は参加者数・応募者数のどちらも超えないべき', async () => {
    const kpi = await aggregateJukuSeminarKpi(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      now: NOW,
    });
    const applicants = await countJukuApplicationPersons(db, { cohort: '202610' });
    const overlap = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(overlap.applied).toBeLessThanOrEqual(kpi.attended);
    expect(overlap.applied).toBeLessThanOrEqual(applicants.friends);
    expect(overlap.accepted).toBeLessThanOrEqual(overlap.applied);
  });

  test('複数応募を持つ人も 1 人として数え、当選は状態の OR で判定すべき', async () => {
    insertApplication({ id: 'app-2', friendId: 'friend-1', round: 2, status: 'confirmed' });

    const overlap = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(overlap).toEqual({ applied: 1, accepted: 1, confirmed: 1 });
  });

  test('別 OA に属する friend は line_user_id が一致しても突合対象にしないべき', async () => {
    // 説明会側 (acc-1) の参加者と同じ line_user_id を持つ friend が別 OA にいる場合。
    // OA を跨いで突合すると誤帰属になる (認可も friend 解決も OA 単位)
    insertFriend('friend-4', 'U4', 'acc-2');
    insertSeminar({
      externalId: 'e4',
      lineUserId: 'U4',
      attendedAt: '2026-10-01T10:30:00.000+09:00',
    });
    insertApplication({ id: 'app-4', friendId: 'friend-4', accountId: 'acc-2' });

    const overlap = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(overlap.applied).toBe(1);
  });

  test('未紐づけ応募は分子に算入しないべき', async () => {
    insertApplication({ id: 'app-unlinked', friendId: null });

    const overlap = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
    });

    expect(overlap.applied).toBe(1);
  });

  test('round 指定は応募側にだけ効くべき', async () => {
    const round2 = await countJukuSeminarApplicationOverlap(db, {
      lineAccountId: 'acc-1',
      cohort: '202610',
      round: 2,
    });

    expect(round2.applied).toBe(0);
  });
});

describe('health / ゼロ状態の判定材料', () => {
  test('期未割り当てと integrity は OA・期で絞らずに数えるべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', cohort: null });
    insertSeminar({ externalId: 'e2', lineUserId: 'U2', accountId: 'acc-2', cohort: null });
    insertSeminar({
      externalId: 'e3',
      lineUserId: 'U3',
      cohort: '202604',
      integrityError: '[{"type":"tombstone"}]',
    });

    expect(await countJukuSeminarHealth(db)).toEqual({ unassigned: 2, integrity: 1 });
  });

  test('OA を指定したら期未割り当てはその OA だけ、integrity は全件を数えるべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', cohort: null });
    insertSeminar({ externalId: 'e2', lineUserId: 'U2', accountId: 'acc-2', cohort: null });
    insertSeminar({
      externalId: 'e3',
      lineUserId: 'U3',
      accountId: 'acc-2',
      integrityError: '[{"type":"tombstone"}]',
    });

    // integrity は listSeminarIntegrityRows と同じ述語 (OA を絞らない) で数える
    expect(await countJukuSeminarHealth(db, { lineAccountId: 'acc-1' })).toEqual({
      unassigned: 1,
      integrity: 1,
    });
  });

  test('別期にだけデータがある場合は選択期の行数が 0 になるべき', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1', cohort: '202604' });

    expect(await countJukuSeminarRows(db, { lineAccountId: 'acc-1', cohort: '202610' })).toBe(0);
    expect(await countJukuSeminarRows(db, { lineAccountId: 'acc-1', cohort: '202604' })).toBe(1);
  });

  test('全行が tombstone の期は 0 件として扱うべき (全段 0 のバーを出さない)', async () => {
    insertSeminar({
      externalId: 'e1',
      lineUserId: 'U1',
      deletedAt: '2026-10-03T00:00:00.000+09:00',
    });

    expect(await countJukuSeminarRows(db, { lineAccountId: 'acc-1', cohort: '202610' })).toBe(0);
  });

  test('当該期の行を持つ OA を列挙できるべき (設定キーが無い移管中の解決用)', async () => {
    insertSeminar({ externalId: 'e1', lineUserId: 'U1' });

    expect(await listJukuSeminarCohortAccounts(db, '202610')).toEqual(['acc-1']);
  });

  test('同期設定キーを持つ OA と生値を返すべき', async () => {
    const value = JSON.stringify({ cohorts: [] });
    sqlite
      .prepare(
        `INSERT INTO account_settings (id, line_account_id, key, value)
         VALUES ('s1', 'acc-1', 'juku_seminar_sync_config', ?)`,
      )
      .run(value);

    expect(await listJukuSeminarSyncConfigRows(db)).toEqual([
      { lineAccountId: 'acc-1', value },
    ]);
  });
});

describe('日次系列の材料', () => {
  test('milestone の最小・最大 reached_on を OA 横断で返すべき', async () => {
    sqlite.exec(`
      INSERT INTO juku_funnel_milestones
        (id, line_account_id, cohort, stage, subject_key, reached_at, reached_on)
        VALUES ('m1', 'acc-1', '202610', 'seminar_registered', 'U1',
                '2026-09-10T10:00:00.000+09:00', '2026-09-10');
      INSERT INTO juku_funnel_milestones
        (id, line_account_id, cohort, stage, subject_key, reached_at, reached_on)
        VALUES ('m2', 'acc-2', '202610', 'applied', 'friend-1',
                '2026-10-20T10:00:00.000+09:00', '2026-10-20');
      INSERT INTO juku_funnel_milestones
        (id, line_account_id, cohort, stage, subject_key, reached_at, reached_on)
        VALUES ('m3', 'acc-1', '202604', 'applied', 'friend-2',
                '2026-01-01T10:00:00.000+09:00', '2026-01-01');
    `);

    const bounds = await getJukuMilestoneDateBounds(db, {
      lineAccountIds: ['acc-1', 'acc-2'],
      cohort: '202610',
    });

    expect(bounds).toEqual({ min: '2026-09-10', max: '2026-10-20' });
  });

  test('友だち追加は OA 全体を JST 日付で数え、範囲は半開区間であるべき', async () => {
    insertFriend('friend-1', 'U1', 'acc-1', '2026-10-01T09:00:00.000+09:00');
    insertFriend('friend-2', 'U2', 'acc-1', '2026-10-01T20:00:00.000+09:00');
    insertFriend('friend-3', 'U3', 'acc-1', '2026-10-03T09:00:00.000+09:00');
    insertFriend('friend-4', 'U4', 'acc-2', '2026-10-01T09:00:00.000+09:00');

    const series = await aggregateJukuFriendAddDaily(db, {
      lineAccountId: 'acc-1',
      from: '2026-10-01',
      to: '2026-10-03',
    });

    expect(series).toEqual([{ day: '2026-10-01', count: 2 }]);
  });

  test('未明の友だち追加も JST の日付に入るべき (milestone の reached_on と同じ軸)', async () => {
    // friends.created_at は列の既定 (strftime '+9 hours') もアプリの書き込み
    // (jstNow) も JST。UTC で入っていると同じチャート上で日次が 1 日ずれるので、
    // 00:00〜09:00 JST の境界をここで固定する
    insertFriend('friend-1', 'U1', 'acc-1', '2026-10-02T00:30:00.000+09:00');
    // 列の既定と同じオフセットなしの JST 表記も同じ日に入る
    insertFriend('friend-2', 'U2', 'acc-1', '2026-10-02T08:59:59.999');

    const series = await aggregateJukuFriendAddDaily(db, {
      lineAccountId: 'acc-1',
      from: '2026-10-02',
      to: '2026-10-03',
    });

    expect(series).toEqual([{ day: '2026-10-02', count: 2 }]);
  });
});

describe('getTagIdsByNames', () => {
  test('存在するタグだけを返し、未作成のタグは作らないべき', async () => {
    await ensureTagByName(db, '説明会202610_申込');

    const map = await getTagIdsByNames(db, ['説明会202610_申込', '説明会202610_参加']);

    expect(map.get('説明会202610_申込')).toBeTruthy();
    expect(map.has('説明会202610_参加')).toBe(false);
    expect(
      (sqlite.prepare(`SELECT COUNT(*) AS c FROM tags`).get() as { c: number }).c,
    ).toBe(1);
  });
});
