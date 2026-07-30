import { describe, expect, test, beforeEach, vi } from 'vitest';
import type { JukuSeminarRegistrationRow } from '@line-crm/db';

// 説明会同期 (実装要件定義書 §4)。SQL 自体の意味論 (json_insert の append・
// read 値 CAS・config ガード) は packages/db 側の実 SQLite テストが持つので、
// ここでは同期の**政策**を見る: 取得窓と cursor 再開・文数予算での部分完走・
// 応答検証・integrity 4 事象の検知条件・チェックポイントの世代単調。

interface Row {
  id: string;
  line_account_id: string;
  external_id: string;
  line_user_id: string;
  friend_id: string | null;
  cohort: string | null;
  session_id: string;
  session_date: string;
  session_start_at: string;
  status: string;
  attended_at: string | null;
  registered_at: string;
  deleted_at: string | null;
  source_updated_at: string;
  integrity_error: string | null;
  synced_at: string;
  created_at: string;
}

interface Milestone {
  line_account_id: string;
  cohort: string;
  stage: string;
  subject_key: string;
  reached_at: string;
}

const ACCOUNT = 'acc-1';
const CONFIG_KEY = 'juku_seminar_sync_config';
const STATUS_KEY = 'juku_seminar_sync_status';

const WINDOW_202610 = {
  cohort: '202610',
  from: '2026-08-01T00:00:00.000+09:00',
  to: '2026-12-01T00:00:00.000+09:00',
};

const state = {
  /** `${accountId}\u0000${key}` → value */
  settings: new Map<string, string>(),
  rows: [] as Row[],
  friends: [] as Array<{ id: string; line_user_id: string; line_account_id: string }>,
  friendTags: [] as Array<{ friend_id: string; name: string }>,
  milestones: [] as Milestone[],
  observed: [] as Array<{ accountId: string; entries: Array<Record<string, unknown>> }>,
  rederived: [] as Array<{ accountId: string; targets: Array<Record<string, unknown>> }>,
  cohortUpdates: [] as Array<Record<string, unknown>>,
  statusWrites: [] as Array<{ accountId: string; value: string; applied: boolean }>,
  /** upsert が unresolved を返す external_id */
  forceUnresolved: [] as string[],
  /** upsert が configChanged: true を返す (§14-2 Z-1 の繰り延べ経路) */
  forceConfigChanged: false,
  /** cohort UPDATE を 1 回だけ 0 行にして read 値 CAS の競合を再現する */
  cohortConflictOnce: false,
  /** 生 SQL の発行記録 (一括読みの回帰検知に使う) */
  queries: [] as string[],
};

function settingKey(accountId: string, key: string): string {
  return `${accountId}\u0000${key}`;
}

function toJst(date: Date): string {
  return new Date(date.getTime() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00');
}

function earliestOf(values: Array<string | null>): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (!value) continue;
    if (best === null || Date.parse(value) < Date.parse(best)) best = value;
  }
  return best;
}

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getAccountSetting: async (_db: unknown, accountId: string, key: string) =>
      state.settings.get(settingKey(accountId, key)) ?? null,

    /**
     * 単調性ガードと **deriveEvents の呼び出し**を再現する。ここを素通しにすると
     * 事象検知のテストが全部空振りになる (呼ばれない政策は検証できない)。
     */
    upsertJukuSeminarRegistrations: async (
      _db: unknown,
      accountId: string,
      rows: Array<Record<string, string | null>>,
      options: {
        syncedAt?: string;
        deriveEvents?: (previous: Row, next: Record<string, string | null>) => unknown[];
        onStatements?: (statements: number) => void;
      } = {},
    ) => {
      const result = {
        created: 0,
        updated: 0,
        watermarkOnly: 0,
        rejected: 0,
        unresolved: [] as string[],
        configChanged: state.forceConfigChanged,
        statements: 0,
        diffs: [] as unknown[],
      };
      const syncedAt = options.syncedAt ?? '2026-08-10T09:00:00.000+09:00';

      // **逐次**計上する (本体と同じ契約)。合計だけ返すと、予算での打ち切りを
      // 検証しているテストが「ページ上限に当たっただけ」で通ってしまう
      const spendOne = () => {
        result.statements += 1;
        options.onStatements?.(1);
      };

      for (const row of rows) {
        spendOne();
        if (state.forceConfigChanged) {
          result.unresolved.push(String(row.externalId));
          continue;
        }
        const externalId = String(row.externalId);
        if (state.forceUnresolved.includes(externalId)) {
          result.unresolved.push(externalId);
          continue;
        }

        const previous = state.rows.find(
          (stored) => stored.line_account_id === accountId && stored.external_id === externalId,
        );
        if (!previous) {
          state.rows.push({
            id: `row-${externalId}`,
            line_account_id: accountId,
            external_id: externalId,
            line_user_id: String(row.lineUserId),
            friend_id: null,
            cohort: row.cohort ?? null,
            session_id: String(row.sessionId),
            session_date: String(row.sessionDate),
            session_start_at: String(row.sessionStartAt),
            status: String(row.status),
            attended_at: row.attendedAt ?? null,
            registered_at: String(row.registeredAt),
            deleted_at: row.deletedAt ?? null,
            source_updated_at: String(row.sourceUpdatedAt),
            integrity_error: null,
            synced_at: syncedAt,
            created_at: syncedAt,
          });
          result.created += 1;
          continue;
        }

        if (Date.parse(String(row.sourceUpdatedAt)) <= Date.parse(previous.source_updated_at)) {
          result.rejected += 1;
          continue;
        }

        const events = options.deriveEvents?.(previous, row) ?? [];
        const sameContent =
          previous.line_user_id === row.lineUserId &&
          previous.session_id === row.sessionId &&
          previous.session_date === row.sessionDate &&
          previous.session_start_at === row.sessionStartAt &&
          previous.status === row.status &&
          previous.attended_at === (row.attendedAt ?? null) &&
          previous.registered_at === row.registeredAt &&
          previous.deleted_at === (row.deletedAt ?? null);

        if (sameContent && events.length === 0) {
          previous.source_updated_at = String(row.sourceUpdatedAt);
          previous.synced_at = syncedAt;
          result.watermarkOnly += 1;
          continue;
        }

        if (previous.line_user_id !== row.lineUserId) previous.friend_id = null;
        previous.line_user_id = String(row.lineUserId);
        previous.session_id = String(row.sessionId);
        previous.session_date = String(row.sessionDate);
        previous.session_start_at = String(row.sessionStartAt);
        previous.status = String(row.status);
        previous.attended_at = row.attendedAt ?? null;
        previous.registered_at = String(row.registeredAt);
        previous.deleted_at = row.deletedAt ?? null;
        previous.source_updated_at = String(row.sourceUpdatedAt);
        previous.synced_at = syncedAt;
        if (events.length > 0) {
          const existing = previous.integrity_error
            ? (JSON.parse(previous.integrity_error) as unknown[])
            : [];
          previous.integrity_error = JSON.stringify([...existing, ...events]);
        }
        result.updated += 1;
      }

      return result;
    },

    listJukuSeminarRegistrations: async (
      _db: unknown,
      filter: {
        lineAccountId: string;
        activeOnly?: boolean;
        cohortAssigned?: boolean;
        withIntegrityError?: boolean;
      },
    ) =>
      state.rows.filter((row) => {
        if (row.line_account_id !== filter.lineAccountId) return false;
        if (filter.activeOnly && row.deleted_at !== null) return false;
        if (filter.cohortAssigned && row.cohort === null) return false;
        if (filter.withIntegrityError && row.integrity_error === null) return false;
        return true;
      }),

    updateJukuSeminarCohorts: async (
      _db: unknown,
      input: {
        lineAccountId: string;
        expectedConfigValue: string;
        updates: Array<{
          externalId: string;
          expectedSourceUpdatedAt: string;
          expectedCohort: string | null;
          cohort: string | null;
          events: unknown[];
        }>;
      },
    ) => {
      let applied = 0;
      const conflicted: string[] = [];
      // 先行した実行が行を進めた状況 (0 行) を 1 回だけ作る
      const conflictAll = state.cohortConflictOnce;
      state.cohortConflictOnce = false;
      for (const update of input.updates) {
        state.cohortUpdates.push({ ...update });
        if (conflictAll) {
          conflicted.push(update.externalId);
          continue;
        }
        const row = state.rows.find(
          (stored) =>
            stored.line_account_id === input.lineAccountId &&
            stored.external_id === update.externalId,
        );
        const configMatches =
          state.settings.get(settingKey(input.lineAccountId, CONFIG_KEY)) ===
          input.expectedConfigValue;
        if (
          !row ||
          !configMatches ||
          row.source_updated_at !== update.expectedSourceUpdatedAt ||
          row.cohort !== update.expectedCohort
        ) {
          conflicted.push(update.externalId);
          continue;
        }
        row.cohort = update.cohort;
        if (update.events.length > 0) {
          const existing = row.integrity_error
            ? (JSON.parse(row.integrity_error) as unknown[])
            : [];
          row.integrity_error = JSON.stringify([...existing, ...update.events]);
        }
        applied += 1;
      }
      return { applied, conflicted, statements: input.updates.length };
    },

    resolveJukuSeminarFriends: async (_db: unknown, accountId: string) => {
      let resolved = 0;
      for (const row of state.rows) {
        if (row.line_account_id !== accountId || row.friend_id !== null) continue;
        const friend = state.friends.find(
          (f) => f.line_user_id === row.line_user_id && f.line_account_id === accountId,
        );
        if (!friend) continue;
        row.friend_id = friend.id;
        resolved += 1;
      }
      return { resolved, statements: 1 };
    },

    observeJukuMilestones: async (
      _db: unknown,
      accountId: string,
      entries: Array<{ cohort: string; stage: string; subjectKey: string; reachedAt: string }>,
    ) => {
      state.observed.push({ accountId, entries: entries as Array<Record<string, unknown>> });
      for (const entry of entries) {
        const existing = state.milestones.find(
          (m) =>
            m.line_account_id === accountId &&
            m.cohort === entry.cohort &&
            m.stage === entry.stage &&
            m.subject_key === entry.subjectKey,
        );
        if (!existing) {
          state.milestones.push({
            line_account_id: accountId,
            cohort: entry.cohort,
            stage: entry.stage,
            subject_key: entry.subjectKey,
            reached_at: entry.reachedAt,
          });
        } else if (Date.parse(entry.reachedAt) < Date.parse(existing.reached_at)) {
          existing.reached_at = entry.reachedAt;
        }
      }
      return { statements: entries.length };
    },

    rederiveJukuMilestones: async (
      _db: unknown,
      accountId: string,
      targets: Array<Record<string, unknown>>,
    ) => {
      state.rederived.push({ accountId, targets });
      return { deleted: 0, written: 0, unresolved: 0, statements: targets.length * 3 };
    },
  };
});

const { createJukuFunnelBudget } = await import('./juku-funnel-tags.js');
const {
  buildSeminarObservations,
  normalizeJstTimestamp,
  parseJukuSeminarSyncConfig,
  parseSeminarExportRow,
  resolveSeminarCohort,
  seminarRederiveTargets,
  syncJukuSeminarRegistrations,
} = await import('./juku-seminar-sync.js');

function makeDb(): D1Database {
  const bound = (sql: string, params: unknown[]) => ({
    async first<T>() {
      if (sql.includes('COUNT(*) AS count')) {
        const predicate = sql.includes('cohort IS NULL')
          ? (row: Row) => row.cohort === null
          : (row: Row) => row.integrity_error !== null;
        const count = state.rows.filter(
          (row) => row.line_account_id === params[0] && predicate(row),
        ).length;
        return { count } as unknown as T;
      }
      return null;
    },
    async all<T>() {
      state.queries.push(sql);
      if (sql.includes('SELECT line_account_id, value FROM account_settings')) {
        const results = [...state.settings.entries()]
          .filter(([key]) => key.endsWith(`\u0000${params[0]}`))
          .map(([key, value]) => ({ line_account_id: key.split('\u0000')[0], value }))
          .sort((a, b) => a.line_account_id.localeCompare(b.line_account_id));
        return { results: results as unknown as T[] };
      }
      if (sql.includes('external_id IN')) {
        const [accountId, ...ids] = params as string[];
        const results = state.rows.filter(
          (row) => row.line_account_id === accountId && ids.includes(row.external_id),
        );
        return { results: results as unknown as T[] };
      }
      if (sql.includes('FROM friend_tags')) {
        // 一括読み: params は friend_id の列挙。名前の絞りは LIKE '説明会%'
        const friendIds = params as string[];
        const results = state.friendTags
          .filter((tag) => friendIds.includes(tag.friend_id) && tag.name.startsWith('説明会'))
          .map((tag) => ({ friend_id: tag.friend_id, name: tag.name }));
        return { results: results as unknown as T[] };
      }
      if (sql.includes('SELECT external_id, line_user_id, cohort, registered_at, attended_at')) {
        const [accountId, ...lineUserIds] = params as string[];
        const results = state.rows
          .filter(
            (row) =>
              row.line_account_id === accountId &&
              row.cohort !== null &&
              lineUserIds.includes(row.line_user_id) &&
              row.deleted_at === null,
          )
          .map((row) => ({
            external_id: row.external_id,
            line_user_id: row.line_user_id,
            cohort: row.cohort,
            registered_at: row.registered_at,
            attended_at: row.attended_at,
          }));
        return { results: results as unknown as T[] };
      }
      if (sql.includes('FROM juku_funnel_milestones')) {
        // 2 形: tombstone 根拠の一括読み (accountId + subject_key 列挙) と
        // 差分観測の既存値読み (accountId のみ)
        const [accountId, ...subjectKeys] = params as string[];
        const results = state.milestones
          .filter(
            (m) =>
              m.line_account_id === accountId &&
              (subjectKeys.length === 0 || subjectKeys.includes(m.subject_key)) &&
              m.stage.startsWith('seminar_'),
          )
          .map((m) => ({
            cohort: m.cohort,
            stage: m.stage,
            subject_key: m.subject_key,
            reached_at: m.reached_at,
          }));
        return { results: results as unknown as T[] };
      }
      return { results: [] as T[] };
    },
    async run() {
      if (sql.includes('INSERT INTO account_settings')) {
        const [, accountId, key, value] = params as string[];
        const expected = params[6] as string | null;
        const current = state.settings.get(settingKey(String(accountId), String(key))) ?? null;
        // read 値 CAS: 読んだ値と一致しなければ 0 行
        const applied = current === (expected ?? null);
        if (applied) state.settings.set(settingKey(String(accountId), String(key)), String(value));
        state.statusWrites.push({ accountId: String(accountId), value: String(value), applied });
        return { meta: { changes: applied ? 1 : 0 } };
      }
      return { meta: { changes: 1 } };
    },
  });

  return {
    prepare(sql: string) {
      return { bind: (...params: unknown[]) => bound(sql, params) };
    },
  } as unknown as D1Database;
}

let db: D1Database;

const ENV = {
  MAGINAVI_EXPORT_URL: 'https://maginavi.example/api/seminar/admin/export/registrations',
  MAGINAVI_EXPORT_TOKEN: 'export-token',
};

interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

/** 応答を順に返す fetcher。呼ばれた URL を記録する */
function makeFetcher(
  responses: Array<{ status?: number; body?: unknown }>,
): { fetcher: (url: string, init: { headers: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  let index = 0;
  return {
    calls,
    fetcher: async (url, init) => {
      calls.push({ url, headers: init.headers });
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      const status = response.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => response.body ?? { registrations: [], next: null },
      };
    },
  };
}

function exportRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ext-1',
    lineUserId: 'U1',
    sessionId: 'sess-1',
    sessionDate: '2026-09-01',
    sessionStartAt: '2026-09-01T10:00:00.000+09:00',
    status: 'registered',
    registeredAt: '2026-08-05T10:00:00.000+09:00',
    cancelledAt: null,
    attendedAt: null,
    deletedAt: null,
    updatedAt: '2026-08-05T10:00:00.000+09:00',
    ...overrides,
  };
}

function storedRow(externalId = 'ext-1'): Row | undefined {
  return state.rows.find((row) => row.external_id === externalId);
}

/** ミラー 1 行 (純関数の入力用) */
function mirrorRow(overrides: Partial<JukuSeminarRegistrationRow> = {}): JukuSeminarRegistrationRow {
  return {
    id: 'row-1',
    line_account_id: ACCOUNT,
    external_id: 'ext-1',
    line_user_id: 'U1',
    friend_id: null,
    cohort: '202610',
    session_id: 'sess-1',
    session_date: '2026-09-01',
    session_start_at: '2026-09-01T10:00:00.000+09:00',
    status: 'registered',
    attended_at: null,
    registered_at: '2026-08-05T10:00:00.000+09:00',
    deleted_at: null,
    source_updated_at: '2026-08-05T10:00:00.000+09:00',
    integrity_error: null,
    synced_at: NOW_JST,
    created_at: NOW_JST,
    ...overrides,
  };
}

function storedStatus(accountId = ACCOUNT): Record<string, unknown> {
  const raw = state.settings.get(settingKey(accountId, STATUS_KEY));
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function setConfig(cohorts: unknown[], accountId = ACCOUNT): void {
  state.settings.set(settingKey(accountId, CONFIG_KEY), JSON.stringify({ cohorts }));
}

function setStatus(status: Record<string, unknown>, accountId = ACCOUNT): void {
  state.settings.set(settingKey(accountId, STATUS_KEY), JSON.stringify(status));
}

const NOW = new Date('2026-08-10T00:00:00.000Z'); // = 2026-08-10T09:00 JST
const NOW_JST = toJst(NOW);

beforeEach(() => {
  state.settings = new Map();
  state.rows = [];
  state.friends = [];
  state.friendTags = [];
  state.milestones = [];
  state.observed = [];
  state.rederived = [];
  state.cohortUpdates = [];
  state.statusWrites = [];
  state.forceUnresolved = [];
  state.forceConfigChanged = false;
  state.cohortConflictOnce = false;
  state.queries = [];
  setConfig([WINDOW_202610]);
  db = makeDb();
});

async function runSync(
  responses: Array<{ status?: number; body?: unknown }>,
  options: { now?: Date; total?: number } = {},
) {
  const { fetcher, calls } = makeFetcher(responses);
  const result = await syncJukuSeminarRegistrations(db, ENV, {
    now: options.now ?? NOW,
    fetcher,
    budget: createJukuFunnelBudget(options.total ?? 700),
  });
  return { result, calls };
}

describe('未設定・破損時の縮退', () => {
  test('env が欠けていれば sync_status を作らず no-op であるべき', async () => {
    const { fetcher, calls } = makeFetcher([{}]);
    const result = await syncJukuSeminarRegistrations(db, {}, { now: NOW, fetcher });

    expect(result.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    // キーが存在すると画面が「連携停止中」の帯を出す
    expect(state.settings.has(settingKey(ACCOUNT, STATUS_KEY))).toBe(false);
  });

  test('config キーを持つ OA が無ければ no-op であるべき', async () => {
    state.settings.delete(settingKey(ACCOUNT, CONFIG_KEY));

    const { result, calls } = await runSync([{}]);

    expect(result.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(state.statusWrites).toHaveLength(0);
  });

  test('config の JSON が壊れていれば未設定と同じ扱い (no-op) であるべき', async () => {
    state.settings.set(settingKey(ACCOUNT, CONFIG_KEY), '{ broken');

    const { result, calls } = await runSync([{}]);

    // 500 にしない — 画面が configBroken の警告帯で可視化する
    expect(result.skipped).toBe(true);
    expect(calls).toHaveLength(0);
    expect(state.statusWrites).toHaveLength(0);
  });

  test('config が複数 OA にあれば設定エラーで全 OA に記録し失敗すべき', async () => {
    setConfig([WINDOW_202610], 'acc-2');

    const { fetcher } = makeFetcher([{}]);
    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/複数の OA/);

    expect(storedStatus(ACCOUNT).lastError).toMatch(/複数の OA/);
    expect(storedStatus('acc-2').lastError).toMatch(/複数の OA/);
    // チェックポイントは据え置き
    expect(storedStatus(ACCOUNT).lastSuccessAt).toBeUndefined();
  });
});

describe('取得窓とページング', () => {
  test('成功記録が無ければ updated_since 無し (全量) で始めるべき', async () => {
    const { calls } = await runSync([{ body: { registrations: [exportRow()], next: null } }]);

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('updated_since')).toBeNull();
    expect(url.searchParams.get('limit')).toBe('500');
    expect(calls[0].headers.Authorization).toBe('Bearer export-token');
  });

  test('前回成功があれば 1 時間戻した時刻を窓の下限にすべき', async () => {
    setStatus({ lastSuccessAt: '2026-08-09T12:00:00.000+09:00' });

    const { calls } = await runSync([{ body: { registrations: [], next: null } }]);

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('updated_since')).toBe('2026-08-09T11:00:00.000+09:00');
  });

  test('next を辿り、完走で lastSuccessAt = scanStartedAt を書くべき', async () => {
    const { result, calls } = await runSync([
      { body: { registrations: [exportRow({ id: 'ext-1' })], next: 'cursor-1' } },
      { body: { registrations: [exportRow({ id: 'ext-2', lineUserId: 'U2' })], next: null } },
    ]);

    expect(result.completed).toBe(true);
    expect(result.pages).toBe(2);
    expect(result.counts).toMatchObject({ fetched: 2, created: 2 });
    // 後続要求は cursor 単独 (updated_since / limit は cursor が内包する)
    const second = new URL(calls[1].url);
    expect(second.searchParams.get('cursor')).toBe('cursor-1');
    expect(second.searchParams.get('updated_since')).toBeNull();
    expect(second.searchParams.get('limit')).toBeNull();
    // チェックポイントは「同期を開始した時刻」
    expect(storedStatus().lastSuccessAt).toBe(NOW_JST);
    expect(storedStatus().partialCursor).toBeNull();
    expect(storedStatus().scanStartedAt).toBeNull();
    expect(storedStatus().lastCounts).toMatchObject({ fetched: 2, created: 2 });
  });

  test('文数予算を使い切ったら部分完走として cursor を保存すべき', async () => {
    const registrations = Array.from({ length: 300 }, (_, i) =>
      exportRow({ id: `ext-${i}`, lineUserId: `U${i}` }),
    );

    const { result } = await runSync(
      [{ body: { registrations, next: 'cursor-next' } }],
      { total: 600 },
    );

    expect(result.completed).toBe(false);
    expect(result.partial).toBe(true);
    expect(storedStatus().lastSuccessAt).toBeUndefined();
    expect(storedStatus().partialCursor).toBe('cursor-next');
    expect(storedStatus().partialUpdatedSince).toBe('2026-08-05T10:00:00.000+09:00');
    expect(storedStatus().scanStartedAt).toBe(NOW_JST);
  });

  test('保存済み cursor で再開し、完走時は最初の走査世代を lastSuccessAt にすべき', async () => {
    setStatus({
      partialCursor: 'cursor-saved',
      partialUpdatedSince: '2026-08-05T10:00:00.000+09:00',
      scanStartedAt: '2026-08-10T03:00:00.000+09:00',
    });

    const { result, calls } = await runSync([
      { body: { registrations: [exportRow({ id: 'ext-9' })], next: null } },
    ]);

    const url = new URL(calls[0].url);
    expect(url.searchParams.get('cursor')).toBe('cursor-saved');
    expect(url.searchParams.get('updated_since')).toBeNull();
    expect(result.completed).toBe(true);
    // 走査列の最初の実行の開始時刻。これを失うと窓に穴があく
    expect(storedStatus().lastSuccessAt).toBe('2026-08-10T03:00:00.000+09:00');
    expect(storedStatus().partialCursor).toBeNull();
  });

  test('同一 updatedAt の行が続いても cursor 再開で前進すべき', async () => {
    const sameUpdatedAt = '2026-08-05T10:00:00.000+09:00';
    const page = Array.from({ length: 300 }, (_, i) =>
      exportRow({ id: `ext-${i}`, lineUserId: `U${i}`, updatedAt: sameUpdatedAt }),
    );

    // 1 回目: 予算切れで部分完走
    await runSync([{ body: { registrations: page, next: 'cursor-1' } }], { total: 600 });
    expect(storedStatus().partialCursor).toBe('cursor-1');

    // 2 回目: partialUpdatedSince は同じ時刻のままだが、cursor は (updatedAt, id) の
    // 位置を内包するので次のページへ進める (時刻だけの再開だと恒久到達不能)
    const { calls } = await runSync([
      {
        body: {
          registrations: [exportRow({ id: 'ext-300', lineUserId: 'U300', updatedAt: sameUpdatedAt })],
          next: null,
        },
      },
    ]);

    expect(new URL(calls[0].url).searchParams.get('cursor')).toBe('cursor-1');
    expect(storedRow('ext-300')).toBeDefined();
    expect(storedStatus().partialCursor).toBeNull();
  });

  test('ページ上限に達したら部分完走として打ち切るべき (fetch 側の暴走安全弁)', async () => {
    // 空ページを next 付きで返し続ける応答 (makeFetcher は最後の応答を繰り返す)
    const { result } = await runSync([
      { body: { registrations: [], next: 'cursor-loop' } },
    ]);

    expect(result.pages).toBe(60);
    expect(result.completed).toBe(false);
    expect(result.partial).toBe(true);
    expect(storedStatus().partialCursor).toBe('cursor-loop');
    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });

  test('保存済み cursor が 400 なら partialUpdatedSince で窓を張り直すべき', async () => {
    setStatus({
      partialCursor: 'cursor-stale',
      partialUpdatedSince: '2026-08-04T00:00:00.000+09:00',
      scanStartedAt: '2026-08-10T03:00:00.000+09:00',
    });

    const { result, calls } = await runSync([
      { status: 400 },
      { body: { registrations: [exportRow()], next: null } },
    ]);

    expect(calls).toHaveLength(2);
    const retried = new URL(calls[1].url);
    expect(retried.searchParams.get('cursor')).toBeNull();
    expect(retried.searchParams.get('updated_since')).toBe('2026-08-04T00:00:00.000+09:00');
    expect(result.completed).toBe(true);
  });

  test('fallback が前進しないまま部分完走したら resume stalled を記録すべき', async () => {
    const stalledAt = '2026-08-04T00:00:00.000+09:00';
    setStatus({
      partialCursor: 'cursor-stale',
      partialUpdatedSince: stalledAt,
      scanStartedAt: '2026-08-10T03:00:00.000+09:00',
    });
    const page = Array.from({ length: 300 }, (_, i) =>
      exportRow({ id: `ext-${i}`, lineUserId: `U${i}`, updatedAt: stalledAt }),
    );

    const { result } = await runSync(
      [{ status: 400 }, { body: { registrations: page, next: 'cursor-again' } }],
      { total: 600 },
    );

    expect(result.partial).toBe(true);
    // 部分チェックポイントの保存と lastError の記録は両立させる
    expect(storedStatus().partialCursor).toBe('cursor-again');
    expect(storedStatus().lastError).toMatch(/resume stalled/);
    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });

  test('cursor 以外の 4xx は失敗としてチェックポイントを据え置くべき', async () => {
    setStatus({ lastSuccessAt: '2026-08-09T12:00:00.000+09:00' });
    const { fetcher } = makeFetcher([{ status: 401 }]);

    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/401/);

    expect(storedStatus().lastSuccessAt).toBe('2026-08-09T12:00:00.000+09:00');
    expect(storedStatus().lastError).toMatch(/401/);
    expect(storedStatus().lastErrorAt).toBe(NOW_JST);
  });
});

describe('応答検証 (§4 手順 4)', () => {
  test('不正行があれば正常行を保存した上で同期を失敗させるべき', async () => {
    const { fetcher } = makeFetcher([
      {
        body: {
          registrations: [
            exportRow({ id: 'ext-ok' }),
            exportRow({ id: 'ext-bad', status: 'unknown' }),
          ],
          next: null,
        },
      },
    ]);

    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/invalid rows/);

    expect(storedRow('ext-ok')).toBeDefined();
    // スキップして進めると、その行は source が再更新されない限り永久に欠落する
    expect(storedStatus().lastSuccessAt).toBeUndefined();
    expect(storedStatus().lastError).toMatch(/ext-bad/);
  });

  test('オフセット無しの日時・必須欠けは不正行であるべき', () => {
    expect(parseSeminarExportRow(exportRow({ registeredAt: '2026-08-05T10:00:00' }))).toEqual({
      error: 'ext-1: invalid registeredAt',
    });
    expect(parseSeminarExportRow(exportRow({ lineUserId: null }))).toEqual({
      error: 'ext-1: invalid lineUserId',
    });
    expect(parseSeminarExportRow(exportRow({ sessionDate: '2026/09/01' }))).toEqual({
      error: 'ext-1: invalid sessionDate',
    });
    // null 可の項目でも、非 null なら形式を守らせる
    expect(parseSeminarExportRow(exportRow({ attendedAt: 'yesterday' }))).toEqual({
      error: 'ext-1: invalid attendedAt',
    });
  });

  test('sessionDate は実在しない暦日を弾くべき', () => {
    // 形式だけ見ると通ってしまい、セッション表・日次の日付キーとして黙って居座る
    expect(parseSeminarExportRow(exportRow({ sessionDate: '2026-02-31' }))).toEqual({
      error: 'ext-1: invalid sessionDate',
    });
    expect(parseSeminarExportRow(exportRow({ sessionDate: '2026-13-01' }))).toEqual({
      error: 'ext-1: invalid sessionDate',
    });
    // 閏日は通す
    expect(parseSeminarExportRow(exportRow({ sessionDate: '2028-02-29' }))).toEqual({
      row: expect.objectContaining({ sessionDate: '2028-02-29' }),
    });
  });

  test('next フィールドが無い応答は契約違反として失敗すべき', async () => {
    const { fetcher } = makeFetcher([{ body: { registrations: [exportRow()] } }]);

    // 欠落を null と同一視すると、続きがあるのに完走と読んで checkpoint が進む
    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/next/);

    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });

  test('不正行での失敗でも lastCounts に invalid を記録すべき', async () => {
    const { fetcher } = makeFetcher([
      {
        body: {
          registrations: [
            exportRow({ id: 'ext-ok' }),
            exportRow({ id: 'ext-bad', status: 'unknown' }),
          ],
          next: null,
        },
      },
    ]);

    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/invalid rows/);

    // invalid はこの経路でしか観測できない (成功時は 0 件しか記録されない)
    expect(storedStatus().lastCounts).toMatchObject({ fetched: 2, created: 1, invalid: 1 });
    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });

  test('config 差し替えによる未挿入は quiet partial で次 tick に譲るべき', async () => {
    setStatus({
      partialCursor: 'cursor-saved',
      partialUpdatedSince: '2026-08-04T00:00:00.000+09:00',
      scanStartedAt: '2026-08-10T03:00:00.000+09:00',
    });
    state.forceConfigChanged = true;

    const { result } = await runSync([
      { body: { registrations: [exportRow()], next: 'cursor-next' } },
    ]);

    expect(result.partial).toBe(true);
    expect(result.completed).toBe(false);
    // 次 tick が新 config で必ず入れるのでエラーにしない (Z-1 の繰り延べ)
    expect(storedStatus().lastError).toBeUndefined();
    // page.next ではなく**このページの要求 cursor**で再開する (未挿入行を飛ばさない)
    expect(storedStatus().partialCursor).toBe('cursor-saved');
    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });

  test('日時は +09:00 表記へ正規化し sessionDate はそのまま渡すべき', () => {
    const parsed = parseSeminarExportRow(
      exportRow({ registeredAt: '2026-08-05T01:00:00.000Z', sessionDate: '2026-09-01' }),
    );

    expect(parsed).toEqual({
      row: expect.objectContaining({
        // DB 内の TEXT 辞書順比較 (不参加判定) を一貫させるための契約
        registeredAt: '2026-08-05T10:00:00.000+09:00',
        sessionDate: '2026-09-01',
      }),
    });
    expect(normalizeJstTimestamp('2026-08-05T10:00:00+09:00')).toBe(
      '2026-08-05T10:00:00.000+09:00',
    );
    expect(normalizeJstTimestamp('2026-08-05T10:00:00')).toBeNull();
  });

  test('書けなかった行が残ればチェックポイントを進めないべき', async () => {
    state.forceUnresolved = ['ext-1'];
    const { fetcher } = makeFetcher([
      { body: { registrations: [exportRow()], next: null } },
    ]);

    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow(/could not be written/);

    expect(storedStatus().lastSuccessAt).toBeUndefined();
  });
});

describe('integrity 4 事象の検知 (§4 手順 5)', () => {
  async function seed(overrides: Record<string, unknown> = {}) {
    await runSync([{ body: { registrations: [exportRow(overrides)], next: null } }]);
  }

  function events(externalId = 'ext-1'): Array<{ type: string; detail: Record<string, unknown> }> {
    const raw = storedRow(externalId)?.integrity_error;
    return raw ? (JSON.parse(raw) as Array<{ type: string; detail: Record<string, unknown> }>) : [];
  }

  test('参加後退を記録し、旧値と status 変化を併記すべき', async () => {
    await seed({ status: 'attended', attendedAt: '2026-09-01T10:30:00.000+09:00' });

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              status: 'registered',
              attendedAt: null,
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(events()).toEqual([
      expect.objectContaining({
        type: 'attended_regression',
        detail: expect.objectContaining({
          previousAttendedAt: '2026-09-01T10:30:00.000+09:00',
          previousStatus: 'attended',
          status: 'registered',
          lineUserId: 'U1',
          cohort: '202610',
        }),
      }),
    ]);
    // 状態変化なので参加 milestone の再導出はしない (過去は不変)
    expect(state.rederived).toHaveLength(0);
  });

  test('status のみの変化は記録しないべき (参加判定の正は attended_at)', async () => {
    await seed({ status: 'attended', attendedAt: '2026-09-01T10:30:00.000+09:00' });

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              status: 'cancelled',
              attendedAt: '2026-09-01T10:30:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(events()).toHaveLength(0);
  });

  test('line_user_id の変更を記録し friend を強制再解決すべき', async () => {
    state.friends = [
      { id: 'friend-1', line_user_id: 'U1', line_account_id: ACCOUNT },
      { id: 'friend-2', line_user_id: 'U2', line_account_id: ACCOUNT },
    ];
    await seed();
    expect(storedRow()?.friend_id).toBe('friend-1');

    await runSync([
      {
        body: {
          registrations: [
            exportRow({ lineUserId: 'U2', updatedAt: '2026-08-06T10:00:00.000+09:00' }),
          ],
          next: null,
        },
      },
    ]);

    expect(events()[0]).toMatchObject({
      type: 'line_user_id_changed',
      detail: {
        previousLineUserId: 'U1',
        lineUserId: 'U2',
        previousFriendId: 'friend-1',
      },
    });
    // friend_id IS NULL だけを見る通常解決では旧人物に紐づいたまま残る
    expect(storedRow()?.friend_id).toBe('friend-2');
  });

  test('タグも milestone 根拠も無い tombstone は記録しないべき (偽検知なし)', async () => {
    // 同じ人 × 期に、より早い申込の行が残る = この行を消しても milestone は動かない。
    // friend 未解決なのでタグの根拠も無い
    await runSync([
      {
        body: {
          registrations: [
            exportRow({ id: 'ext-1', registeredAt: '2026-08-05T10:00:00.000+09:00' }),
            exportRow({
              id: 'ext-2',
              sessionId: 'sess-2',
              registeredAt: '2026-08-03T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              id: 'ext-1',
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(events('ext-1')).toHaveLength(0);
  });

  test('説明会タグを持つ人の tombstone は記録すべき', async () => {
    state.friends = [{ id: 'friend-1', line_user_id: 'U1', line_account_id: ACCOUNT }];
    state.friendTags = [{ friend_id: 'friend-1', name: '説明会202610_申込' }];
    await seed();

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(events()[0]).toMatchObject({
      type: 'tombstone',
      detail: { tags: ['説明会202610_申込'], lineUserId: 'U1', cohort: '202610' },
    });
  });

  test('milestone の根拠だった tombstone は検知時に判定して記録すべき', async () => {
    // friend 未解決 = タグは持たない。根拠判定 (b) だけで記録されること
    await seed();
    expect(state.milestones).toHaveLength(1);

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    // 手順 8 の再導出に判定を依存させない (「記録するか」が「記録済みか」に
    // 依存する循環を作らない)。detail は「タグ空 + milestone 根拠」を明示する
    expect(events()[0]).toMatchObject({
      type: 'tombstone',
      detail: {
        tags: [],
        milestoneEvidence: true,
        milestoneStages: ['seminar_registered'],
      },
    });
    // 記録された行から再導出 target が作られる (per-target 処理なので 1 件 1 呼び出し)
    expect(state.rederived.flatMap((call) => call.targets)).toEqual(
      expect.arrayContaining([
        { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
        { cohort: '202610', stage: 'seminar_attended', subjectKey: 'U1' },
      ]),
    );
  });

  test('tombstone 候補が多くても根拠の読みは 50 件単位の一括であるべき', async () => {
    const page = Array.from({ length: 100 }, (_, i) =>
      exportRow({ id: `ext-${i}`, lineUserId: `U${i}` }),
    );
    await runSync([{ body: { registrations: page, next: null } }]);

    state.queries = [];
    await runSync([
      {
        body: {
          registrations: page.map((row) => ({
            ...row,
            deletedAt: '2026-08-06T09:00:00.000+09:00',
            updatedAt: '2026-08-06T10:00:00.000+09:00',
          })),
          next: null,
        },
      },
    ]);

    // 候補ごとに 3 文引くと、まとめて取り消されたページだけで invocation の
    // subrequest 上限を超える
    const activeReads = state.queries.filter((sql) =>
      sql.includes('SELECT external_id, line_user_id, cohort'),
    );
    const milestoneReads = state.queries.filter((sql) =>
      sql.includes('FROM juku_funnel_milestones'),
    );
    expect(activeReads).toHaveLength(2);
    expect(milestoneReads).toHaveLength(2);
  });

  test('同一ページで同時に取り消された 2 行は互いをアリバイにしないべき', async () => {
    await runSync([
      {
        body: {
          registrations: [
            exportRow({ id: 'ext-1', registeredAt: '2026-08-05T10:00:00.000+09:00' }),
            exportRow({
              id: 'ext-2',
              sessionId: 'sess-2',
              registeredAt: '2026-08-03T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              id: 'ext-1',
              registeredAt: '2026-08-05T10:00:00.000+09:00',
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
            exportRow({
              id: 'ext-2',
              sessionId: 'sess-2',
              registeredAt: '2026-08-03T10:00:00.000+09:00',
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    // 自分だけを残存から除く判定だと、早い方の行 (ext-2) を根拠に「milestone は
    // 動かない」と誤判定して ext-1 の根拠喪失を見逃す
    expect(events('ext-1')).toHaveLength(1);
    expect(events('ext-2')).toHaveLength(1);
  });

  test('同一更新で複数事象が成立したら全件記録すべき', async () => {
    state.friends = [{ id: 'friend-1', line_user_id: 'U1', line_account_id: ACCOUNT }];
    state.friendTags = [{ friend_id: 'friend-1', name: '説明会202610_参加' }];
    await seed({ status: 'attended', attendedAt: '2026-09-01T10:30:00.000+09:00' });

    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              lineUserId: 'U2',
              status: 'registered',
              attendedAt: null,
              deletedAt: '2026-08-06T09:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(events().map((event) => event.type)).toEqual([
      'attended_regression',
      'line_user_id_changed',
      'tombstone',
    ]);
  });
});

describe('cohort の全行再導出 (§4 手順 6)', () => {
  test('半開区間 [from, to) で帰属を決め、開始時刻が to の行は対象外にすべき', () => {
    expect(resolveSeminarCohort([WINDOW_202610], '2026-08-01T00:00:00.000+09:00')).toBe('202610');
    expect(resolveSeminarCohort([WINDOW_202610], '2026-12-01T00:00:00.000+09:00')).toBeNull();
    expect(resolveSeminarCohort([WINDOW_202610], '2026-07-31T23:59:59.999+09:00')).toBeNull();
  });

  test('期未割り当ての行も保存し、期設定の追加で復旧させるべき (事象にしない)', async () => {
    await runSync([
      {
        body: {
          registrations: [exportRow({ sessionStartAt: '2027-01-10T10:00:00.000+09:00' })],
          next: null,
        },
      },
    ]);
    expect(storedRow()?.cohort).toBeNull();
    expect(storedStatus().lastCounts).toMatchObject({ unassigned: 1 });

    setConfig([
      WINDOW_202610,
      { cohort: '202704', from: '2027-01-01T00:00:00.000+09:00', to: '2027-06-01T00:00:00.000+09:00' },
    ]);
    await runSync([{ body: { registrations: [], next: null } }]);

    expect(storedRow()?.cohort).toBe('202704');
    // NULL → 値の初回割り当ては cohort_moved ではない
    expect(storedRow()?.integrity_error).toBeNull();
  });

  test('値 → 別値 / 値 → NULL の変化だけを cohort_moved として記録すべき', async () => {
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);
    expect(storedRow()?.cohort).toBe('202610');

    // 期設定から外れる期間に差し替える
    setConfig([
      { cohort: '202610', from: '2026-08-01T00:00:00.000+09:00', to: '2026-08-20T00:00:00.000+09:00' },
    ]);
    await runSync([{ body: { registrations: [], next: null } }]);

    expect(storedRow()?.cohort).toBeNull();
    const events = JSON.parse(storedRow()!.integrity_error!) as Array<{
      type: string;
      detail: Record<string, unknown>;
    }>;
    expect(events[0]).toMatchObject({
      type: 'cohort_moved',
      detail: { previousCohort: '202610', cohort: null, lineUserId: 'U1' },
    });
  });

  test('セッション日時の訂正で別の期へ移ったら cohort_moved を記録すべき', async () => {
    setConfig([
      WINDOW_202610,
      { cohort: '202704', from: '2027-01-01T00:00:00.000+09:00', to: '2027-06-01T00:00:00.000+09:00' },
    ]);
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);
    expect(storedRow()?.cohort).toBe('202610');

    // maginavi 側でセッションが翌期へ動いた
    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              sessionStartAt: '2027-02-01T10:00:00.000+09:00',
              updatedAt: '2026-08-06T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(storedRow()?.cohort).toBe('202704');
    const events = JSON.parse(storedRow()!.integrity_error!) as Array<{
      type: string;
      detail: Record<string, unknown>;
    }>;
    expect(events).toEqual([
      expect.objectContaining({
        type: 'cohort_moved',
        detail: expect.objectContaining({ previousCohort: '202610', cohort: '202704' }),
      }),
    ]);
  });

  test('read 値 CAS で 0 行になったら読み直して再試行すべき', async () => {
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);
    expect(storedRow()?.cohort).toBe('202610');

    // 同じ期間を別の期コードに差し替える → 全行が再導出対象になる
    setConfig([{ ...WINDOW_202610, cohort: '202704' }]);
    state.cohortConflictOnce = true;

    await runSync([{ body: { registrations: [], next: null } }], {
      now: new Date('2026-08-11T00:00:00.000Z'),
    });

    // 1 回目は 0 行 → 読み直して再計算・再試行して適用される
    expect(state.cohortUpdates.length).toBeGreaterThanOrEqual(2);
    expect(storedRow()?.cohort).toBe('202704');
  });

  test('config が差し替わっていたら再導出は 0 行で次 tick に譲るべき', async () => {
    // 期未割り当ての行を作る
    setConfig([]);
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);
    expect(storedRow()?.cohort).toBeNull();

    // 期設定を追加 → 次の同期は '202610' を割り当てようとする。その実行中に
    // DB 側の config が差し替わる状況を作る (読み直し確認との TOCTOU)
    setConfig([WINDOW_202610]);
    const { fetcher } = makeFetcher([{ body: { registrations: [], next: null } }]);
    await syncJukuSeminarRegistrations(db, ENV, {
      now: new Date('2026-08-11T00:00:00.000Z'),
      fetcher: async (url, init) => {
        setConfig([]);
        return fetcher(url, init);
      },
      budget: createJukuFunnelBudget(),
    });

    // UPDATE は試みたが、文の config 一致検査で 0 行になる (旧 config の上書きは通らない)
    expect(state.cohortUpdates).toHaveLength(1);
    expect(storedRow()?.cohort).toBeNull();
  });
});

describe('milestone の観測と訂正追随 (§4 手順 8)', () => {
  test('friend 未解決でも (line_user_id, cohort) で観測すべき', async () => {
    await runSync([
      {
        body: {
          registrations: [
            exportRow({ id: 'ext-1', registeredAt: '2026-08-05T10:00:00.000+09:00' }),
            exportRow({
              id: 'ext-2',
              sessionId: 'sess-2',
              registeredAt: '2026-08-03T10:00:00.000+09:00',
              status: 'attended',
              attendedAt: '2026-09-01T10:30:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    // 人 × 期で畳んだ最早値 (行単位ではない)。順序は飢餓回避のシャッフルで変わる
    expect(state.observed[0].entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'seminar_registered',
          subjectKey: 'U1',
          reachedAt: '2026-08-03T10:00:00.000+09:00',
        }),
        expect.objectContaining({
          stage: 'seminar_attended',
          subjectKey: 'U1',
          reachedAt: '2026-09-01T10:30:00.000+09:00',
        }),
      ]),
    );
    expect(state.observed[0].entries).toHaveLength(2);
  });

  test('tombstone 行は観測の根拠にしないべき', () => {
    const entries = buildSeminarObservations([
      mirrorRow({
        registered_at: '2026-08-01T10:00:00.000+09:00',
        deleted_at: '2026-08-05T00:00:00.000+09:00',
      }),
      mirrorRow({ external_id: 'ext-2', registered_at: '2026-08-03T10:00:00.000+09:00' }),
    ]);

    expect(entries).toEqual([
      { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1', reachedAt: '2026-08-03T10:00:00.000+09:00' },
    ]);
  });

  test('既存 milestone と同じ観測は 2 回目に発行しないべき (差分方式)', async () => {
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);
    expect(state.observed).toHaveLength(1);

    state.observed = [];
    await runSync([{ body: { registrations: [], next: null } }]);

    // 定常状態の消費は 0 文 (取り込み済み行数に比例した消費を毎 tick 焼かない)
    expect(state.observed).toHaveLength(0);
  });

  test('より早い申込が現れたときは差分として観測すべき', async () => {
    await runSync([{ body: { registrations: [exportRow()], next: null } }]);

    state.observed = [];
    await runSync([
      {
        body: {
          registrations: [
            exportRow({
              id: 'ext-2',
              sessionId: 'sess-2',
              registeredAt: '2026-08-01T10:00:00.000+09:00',
            }),
          ],
          next: null,
        },
      },
    ]);

    expect(state.observed[0].entries).toEqual([
      expect.objectContaining({
        stage: 'seminar_registered',
        reachedAt: '2026-08-01T10:00:00.000+09:00',
      }),
    ]);
  });

  test('再導出 target は旧値を含む直積で作るべき (複合訂正で移送元を残さない)', () => {
    const targets = seminarRederiveTargets({
      line_user_id: 'U2',
      cohort: '202704',
      integrity_error: JSON.stringify([
        {
          type: 'line_user_id_changed',
          detail: { previousLineUserId: 'U1', lineUserId: 'U2', cohort: '202610', previousCohort: '202610' },
        },
        {
          type: 'cohort_moved',
          detail: { previousCohort: '202610', cohort: '202704', lineUserId: 'U2', previousLineUserId: 'U2' },
        },
      ]),
    });

    // 旧ID × 旧cohort が漏れると移送元の milestone が残る
    expect(targets).toEqual(
      expect.arrayContaining([
        { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
        { cohort: '202610', stage: 'seminar_attended', subjectKey: 'U1' },
        { cohort: '202704', stage: 'seminar_registered', subjectKey: 'U2' },
      ]),
    );
    expect(targets).toHaveLength(8); // 2 cohort × 2 lineUserId × 2 stage
  });

  test('attended_regression だけの行では再導出しないべき', () => {
    expect(
      seminarRederiveTargets({
        line_user_id: 'U1',
        cohort: '202610',
        integrity_error: JSON.stringify([
          { type: 'attended_regression', detail: { lineUserId: 'U1', cohort: '202610' } },
        ]),
      }),
    ).toEqual([]);
  });

  test('cohort が NULL の値は target から除外すべき', () => {
    const targets = seminarRederiveTargets({
      line_user_id: 'U1',
      cohort: null,
      integrity_error: JSON.stringify([
        { type: 'cohort_moved', detail: { previousCohort: '202610', cohort: null, lineUserId: 'U1' } },
      ]),
    });

    // milestone の cohort は NOT NULL — 期未割り当ては milestone を持たない
    expect(targets).toEqual([
      { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
      { cohort: '202610', stage: 'seminar_attended', subjectKey: 'U1' },
    ]);
  });
});

describe('チェックポイントの世代単調 (§2.3)', () => {
  test('古い実行の完走は新しい成功を巻き戻せないべき', async () => {
    setStatus({ lastSuccessAt: '2026-08-10T12:00:00.000+09:00' });

    await runSync([{ body: { registrations: [], next: null } }], {
      now: new Date('2026-08-10T00:00:00.000Z'), // = 09:00 JST。保存済みより古い世代
    });

    expect(storedStatus().lastSuccessAt).toBe('2026-08-10T12:00:00.000+09:00');
  });

  test('古い実行の部分完走は部分状態を再導入できないべき', async () => {
    // 完走が lastSuccessAt を書いた後の状態
    setStatus({ lastSuccessAt: '2026-08-10T12:00:00.000+09:00' });
    const registrations = Array.from({ length: 300 }, (_, i) =>
      exportRow({ id: `ext-${i}`, lineUserId: `U${i}` }),
    );

    await runSync([{ body: { registrations, next: 'cursor-old' } }], {
      now: new Date('2026-08-10T03:00:00.000Z'), // = 12:00 JST。等号は許さない
      total: 600,
    });

    expect(storedStatus().partialCursor).toBeUndefined();
    expect(storedStatus().lastSuccessAt).toBe('2026-08-10T12:00:00.000+09:00');
  });

  test('失敗の記録は世代条件なしで書けるべき', async () => {
    setStatus({ lastSuccessAt: '2026-08-10T12:00:00.000+09:00', partialCursor: 'keep-me' });
    const { fetcher } = makeFetcher([{ status: 500 }]);

    await expect(
      syncJukuSeminarRegistrations(db, ENV, {
        now: NOW,
        fetcher,
        budget: createJukuFunnelBudget(),
      }),
    ).rejects.toThrow();

    expect(storedStatus().lastError).toMatch(/500/);
    // マージなので部分完走の走査状態は保たれる
    expect(storedStatus().partialCursor).toBe('keep-me');
  });
});

describe('parseJukuSeminarSyncConfig', () => {
  test('cohorts が空配列でも有効な設定であるべき', () => {
    expect(parseJukuSeminarSyncConfig('{"cohorts":[]}')).toEqual({ cohorts: [] });
  });

  test('壊れた値・オフセット無し・from >= to は null (未設定扱い) であるべき', () => {
    expect(parseJukuSeminarSyncConfig('{ broken')).toBeNull();
    expect(parseJukuSeminarSyncConfig('{"cohorts":{}}')).toBeNull();
    expect(
      parseJukuSeminarSyncConfig(
        '{"cohorts":[{"cohort":"202610","from":"2026-08-01T00:00:00","to":"2026-12-01T00:00:00.000+09:00"}]}',
      ),
    ).toBeNull();
    expect(
      parseJukuSeminarSyncConfig(
        '{"cohorts":[{"cohort":"202610","from":"2026-12-01T00:00:00.000+09:00","to":"2026-08-01T00:00:00.000+09:00"}]}',
      ),
    ).toBeNull();
  });
});
