import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { JukuDashboardResponse } from '@line-crm/shared';
import type { Env } from '../index.js';

// 集客ダッシュボード API (実装要件定義書 §7) のルート検証。
//
// KPI の数え方そのもの (distinct・参加判定・1 人 1 分類・積集合) は SQL の意味論
// なので packages/db の juku-funnel-dashboard.test.ts が実 SQLite に対して固定する。
// ここでは**ルートの政策**を見る: 権限・入力検証・OA スコープの停止条件・
// round の適用範囲・日次の表示範囲・ゼロ状態・応答の形。

interface FormSetting {
  form_id: string;
  line_account_id: string;
  cohort: string;
  round: number;
  is_open: number;
}

const state = {
  settings: [] as FormSetting[],
  /** 同期設定キーを持つ OA (複数 = 設定異常) */
  configRows: [] as Array<{ lineAccountId: string; value: string }>,
  /** cohort → その期の行を持つ OA */
  cohortAccounts: new Map<string, string[]>(),
  seminarRows: 0,
  kpi: {
    registered: 0,
    registeredHeld: 0,
    registeredHeldUnresolved: 0,
    attended: 0,
    attendedUnresolved: 0,
    neverAttended: 0,
  },
  sessions: [] as Array<{
    sessionId: string;
    sessionDate: string;
    registeredOnly: number;
    attended: number;
    cancelled: number;
  }>,
  applications: { friends: 0, unlinked: 0 },
  applicationsByStatus: new Map<string, { friends: number; unlinked: number }>(),
  overlap: { applied: 0, accepted: 0, confirmed: 0 },
  openSeats: 40,
  health: { unassigned: 0, integrity: 0 },
  bounds: { min: null as string | null, max: null as string | null },
  /** milestone の日次。SQL と同じく窓で絞ってから返す */
  dailyRows: [] as Array<{ stage: string; reached_on: string; count: number }>,
  friendAdds: [] as Array<{ day: string; count: number }>,
  tagIds: new Map<string, string>(),
  syncStatus: null as string | null,
  calls: {
    applications: [] as Array<{ cohort: string; round: number | null; statuses?: readonly string[] }>,
    openSeats: [] as string[],
    overlap: [] as Array<{ lineAccountId: string; cohort: string; round: number | null }>,
    daily: [] as Array<{ accountId: string; cohort: string; from: string; to: string }>,
    friendAdd: [] as Array<{ lineAccountId: string; from: string; to: string }>,
    kpi: [] as Array<{ lineAccountId: string; cohort: string; now: string }>,
    tagNames: [] as string[][],
  },
};

const CONFIG_VALUE = JSON.stringify({
  cohorts: [
    {
      cohort: '202610',
      from: '2026-10-01T00:00:00.000+09:00',
      to: '2026-10-10T00:00:00.000+09:00',
    },
  ],
});

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getJukuFormSettingsList: vi.fn(async () => state.settings),
    listJukuSeminarSyncConfigRows: vi.fn(async () => state.configRows),
    listJukuSeminarCohortAccounts: vi.fn(
      async (_db: unknown, cohort: string) => state.cohortAccounts.get(cohort) ?? [],
    ),
    countJukuSeminarRows: vi.fn(async () => state.seminarRows),
    aggregateJukuSeminarKpi: vi.fn(
      async (_db: unknown, input: { lineAccountId: string; cohort: string; now: string }) => {
        state.calls.kpi.push(input);
        return state.kpi;
      },
    ),
    listJukuSeminarSessionStats: vi.fn(async () => state.sessions),
    countJukuApplicationPersons: vi.fn(
      async (
        _db: unknown,
        input: { cohort: string; round?: number | null; statuses?: readonly string[] },
      ) => {
        state.calls.applications.push({
          cohort: input.cohort,
          round: input.round ?? null,
          statuses: input.statuses,
        });
        const key = input.statuses ? [...input.statuses].join(',') : '';
        return state.applicationsByStatus.get(key) ?? state.applications;
      },
    ),
    countJukuSeminarApplicationOverlap: vi.fn(
      async (
        _db: unknown,
        input: { lineAccountId: string; cohort: string; round?: number | null },
      ) => {
        state.calls.overlap.push({
          lineAccountId: input.lineAccountId,
          cohort: input.cohort,
          round: input.round ?? null,
        });
        return state.overlap;
      },
    ),
    countJukuOpenSeats: vi.fn(async (_db: unknown, cohort: string) => {
      state.calls.openSeats.push(cohort);
      return state.openSeats;
    }),
    countJukuSeminarHealth: vi.fn(async () => state.health),
    getJukuMilestoneDateBounds: vi.fn(async () => state.bounds),
    aggregateJukuDailySeries: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        cohort: string,
        range: { from: string; to: string },
      ) => {
        state.calls.daily.push({ accountId, cohort, from: range.from, to: range.to });
        // SQL 側の半開区間の絞り込みを写す (両端の自動拡張を検証するため)
        return state.dailyRows.filter(
          (row) => row.reached_on >= range.from && row.reached_on < range.to,
        );
      },
    ),
    aggregateJukuFriendAddDaily: vi.fn(
      async (_db: unknown, input: { lineAccountId: string; from: string; to: string }) => {
        state.calls.friendAdd.push(input);
        return state.friendAdds.filter((row) => row.day >= input.from && row.day < input.to);
      },
    ),
    getTagIdsByNames: vi.fn(async (_db: unknown, names: string[]) => {
      state.calls.tagNames.push(names);
      return state.tagIds;
    }),
    getAccountSetting: vi.fn(async () => state.syncStatus),
    // 以下は同じ Hono アプリに載る他ルートが起動時に触るもの
    listJukuClasses: vi.fn(async () => []),
    listJukuApplications: vi.fn(async () => []),
    countUnmatchedJukuDiagnosisByLineUser: vi.fn(async () => []),
    listJukuOrphanSubmissions: vi.fn(async () => []),
  };
});

const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
vi.mock('../services/juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
  };
});

const { juku } = await import('./juku.js');

const dbStub = {
  prepare: () => ({
    bind: () => ({
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 1 } }),
    }),
  }),
} as unknown as D1Database;

const env = { DB: dbStub, API_KEY: 'env-key' } as Env['Bindings'];

function app(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: '横山', role });
    await next();
  });
  a.route('/', juku);
  return a;
}

async function get(
  query = '',
  role: 'owner' | 'admin' | 'staff' = 'owner',
): Promise<{ status: number; body: { success: boolean; error?: string; data?: JukuDashboardResponse } }> {
  const res = await app(role).request(`/api/juku/dashboard${query}`, {}, env);
  return { status: res.status, body: (await res.json()) as never };
}

/** 2026-10-15 12:00 JST 固定 (開催済み判定・今日 + 1 の上限を安定させる) */
const NOW = new Date('2026-10-15T03:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  state.settings = [
    { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
    { form_id: 'form-2', line_account_id: 'acc-1', cohort: '202610', round: 2, is_open: 1 },
  ];
  state.configRows = [{ lineAccountId: 'acc-1', value: CONFIG_VALUE }];
  state.cohortAccounts = new Map();
  state.seminarRows = 3;
  state.kpi = {
    registered: 10,
    registeredHeld: 8,
    registeredHeldUnresolved: 2,
    attended: 4,
    attendedUnresolved: 1,
    neverAttended: 4,
  };
  state.sessions = [
    {
      sessionId: 'sess-1',
      sessionDate: '2026-10-05',
      registeredOnly: 3,
      attended: 2,
      cancelled: 1,
    },
  ];
  state.applications = { friends: 6, unlinked: 2 };
  state.applicationsByStatus = new Map();
  state.overlap = { applied: 3, accepted: 2, confirmed: 1 };
  state.openSeats = 38;
  state.health = { unassigned: 0, integrity: 0 };
  state.bounds = { min: null, max: null };
  state.dailyRows = [];
  state.friendAdds = [];
  state.tagIds = new Map();
  state.syncStatus = null;
  state.calls = {
    applications: [],
    openSeats: [],
    overlap: [],
    daily: [],
    friendAdd: [],
    kpi: [],
    tagNames: [],
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('権限と入力検証', () => {
  test('staff は 403 になるべき (画面の出し分けとは別にサーバーで拒否する)', async () => {
    const res = await get('', 'staff');

    expect(res.status).toBe(403);
  });

  test('和集合に無い期を指定したら 400 になるべき', async () => {
    const res = await get('?cohort=209912');

    expect(res.status).toBe(400);
  });

  test('この期に無い round・数値でない round は 400 になるべき', async () => {
    expect((await get('?cohort=202610&round=9')).status).toBe(400);
    expect((await get('?cohort=202610&round=abc')).status).toBe(400);
    expect((await get('?cohort=202610&round=0')).status).toBe(400);
  });

  test('選考ボードが URL に書く round=all は絞り込みなしとして通すべき', async () => {
    const res = await get('?cohort=202610&round=all');

    expect(res.status).toBe(200);
    expect(res.body.data?.round).toBeNull();
  });
});

describe('期の解決 (判断 #14)', () => {
  test('期の一覧は応募側と説明会側の和集合を降順で返すべき', async () => {
    state.settings = [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202604', round: 1, is_open: 1 },
    ];
    state.configRows = [
      {
        lineAccountId: 'acc-1',
        value: JSON.stringify({
          cohorts: [
            {
              cohort: '202610',
              from: '2026-10-01T00:00:00.000+09:00',
              to: '2026-10-10T00:00:00.000+09:00',
            },
          ],
        }),
      },
    ];

    const res = await get();

    expect(res.body.data?.cohorts).toEqual(['202610', '202604']);
    // 既定は最新
    expect(res.body.data?.cohort).toBe('202610');
  });

  test('期が 1 つも無ければ cohort は null で 200 を返すべき', async () => {
    state.settings = [];
    state.configRows = [];

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body.data?.cohort).toBeNull();
    expect(res.body.data?.seminarLinked).toBe(false);
    expect(res.body.data?.cards.applicantsTotal).toEqual({ friends: 0, unlinked: 0 });
  });
});

describe('ファネルとカード', () => {
  test('段の人数と転換率が直前段を分母にして並ぶべき', async () => {
    const res = await get('?cohort=202610');
    const funnel = res.body.data!.funnel;

    expect(funnel.stages.map((s) => [s.key, s.count])).toEqual([
      ['seminar_registered_held', 8],
      ['seminar_attended', 4],
      ['applied', 3],
      ['accepted', 2],
      ['confirmed', 1],
    ]);
    expect(funnel.stages[0].rate).toBeNull();
    expect(funnel.stages[1].rate).toBeCloseTo(4 / 8);
    expect(funnel.stages[2].rate).toBeCloseTo(3 / 4);
    expect(funnel.stages[3].rate).toBeCloseTo(2 / 3);
    expect(funnel.stages[4].rate).toBeCloseTo(1 / 2);
  });

  test('未到来は KPI 1 − 1′ で、開催前後が混在しても引き算と一致すべき', async () => {
    const res = await get('?cohort=202610');

    expect(res.body.data?.funnel.notYetHeld).toBe(2);
  });

  test('段ごとの友だち未解決件数を併記すべき', async () => {
    const res = await get('?cohort=202610');
    const stages = res.body.data!.funnel.stages;

    expect(stages[0].unresolvedFriends).toBe(2);
    expect(stages[1].unresolvedFriends).toBe(1);
  });

  test('ゼロ分母の転換率は 0% ではなく null を返すべき', async () => {
    state.kpi = { ...state.kpi, registeredHeld: 0, attended: 0 };
    state.overlap = { applied: 0, accepted: 0, confirmed: 0 };
    state.applications = { friends: 0, unlinked: 0 };

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.funnel.stages[1].rate).toBeNull();
    expect(data.funnel.stages[2].rate).toBeNull();
    expect(data.cards.seminarShare).toBeNull();
  });

  test('カードは friend distinct と未紐づけ件数を分けて返すべき', async () => {
    state.applicationsByStatus.set('accepted,confirmed,promoted', { friends: 3, unlinked: 1 });
    state.applicationsByStatus.set('confirmed', { friends: 2, unlinked: 0 });
    state.applicationsByStatus.set('waitlisted', { friends: 1, unlinked: 0 });

    const res = await get('?cohort=202610');
    const cards = res.body.data!.cards;

    expect(cards.applicantsTotal).toEqual({ friends: 6, unlinked: 2 });
    expect(cards.acceptedNow).toEqual({ friends: 3, unlinked: 1 });
    expect(cards.confirmedNow).toEqual({ friends: 2, unlinked: 0 });
    expect(cards.waitlisted).toEqual({ friends: 1, unlinked: 0 });
    // KPI 9 の分母は応募者全体 = friend distinct + 未紐づけ件数 (KPI 5 とは別指標)
    expect(cards.seminarShare).toBeCloseTo(3 / 8);
    expect(cards.neverAttended).toBe(4);
  });

  test('セッション表の参加率は申込者 (参加 + 申込) を分母にし、0 なら null にすべき', async () => {
    state.sessions.push({
      sessionId: 'sess-2',
      sessionDate: '2026-10-06',
      registeredOnly: 0,
      attended: 0,
      cancelled: 2,
    });

    const res = await get('?cohort=202610');
    const sessions = res.body.data!.sessions;

    expect(sessions[0].attendanceRate).toBeCloseTo(2 / 5);
    expect(sessions[1].attendanceRate).toBeNull();
  });
});

describe('round の適用範囲 (判断 #10)', () => {
  test('round は応募系にだけ渡し、空席と日次には渡さないべき', async () => {
    const withoutRound = await get('?cohort=202610');
    const openSeatsBefore = withoutRound.body.data!.cards.openSeats;
    const dailyBefore = withoutRound.body.data!.daily;
    state.calls.applications = [];
    state.calls.overlap = [];

    const withRound = await get('?cohort=202610&round=2');

    expect(withRound.body.data?.round).toBe(2);
    expect(state.calls.applications.every((call) => call.round === 2)).toBe(true);
    expect(state.calls.overlap.every((call) => call.round === 2)).toBe(true);
    // 空席は cohort 全体の契約。日次は milestone が round を持たない
    expect(withRound.body.data?.cards.openSeats).toBe(openSeatsBefore);
    expect(withRound.body.data?.daily).toEqual(dailyBefore);
  });

  test('rounds セレクタは当該期の募集ラウンドを昇順で返すべき', async () => {
    const res = await get('?cohort=202610');

    expect(res.body.data?.rounds).toEqual([1, 2]);
  });
});

describe('日次の表示範囲 (§7)', () => {
  test('期の前後に出た到達も days と total に含めるべき (両端の自動拡張)', async () => {
    state.bounds = { min: '2026-09-20', max: '2026-10-12' };
    state.dailyRows = [
      // 期 from (10/01) より前の申込
      { stage: 'seminar_registered', reached_on: '2026-09-20', count: 2 },
      // 期 to (10/10) 以後の応募
      { stage: 'applied', reached_on: '2026-10-12', count: 1 },
    ];

    const res = await get('?cohort=202610');
    const daily = res.body.data!.daily;

    expect(daily.days[0]).toBe('2026-09-20');
    expect(daily.days.at(-1)).toBe('2026-10-12');
    expect(daily.series.find((s) => s.key === 'seminar_registered')?.total).toBe(2);
    expect(daily.series.find((s) => s.key === 'applied')?.total).toBe(1);
  });

  test('期設定が無い期は最小 reached_on から今日までにフォールバックすべき', async () => {
    state.settings = [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202611', round: 1, is_open: 1 },
    ];
    state.bounds = { min: '2026-09-10', max: '2026-09-30' };

    const res = await get('?cohort=202611');
    const days = res.body.data!.daily.days;

    expect(days[0]).toBe('2026-09-10');
    expect(days.at(-1)).toBe('2026-10-15');
  });

  test('期設定も milestone も無ければ直近 28 日を返すべき (判断 #16)', async () => {
    state.settings = [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202611', round: 1, is_open: 1 },
    ];
    state.bounds = { min: null, max: null };

    const res = await get('?cohort=202611');
    const days = res.body.data!.daily.days;

    expect(days).toHaveLength(28);
    expect(days[0]).toBe('2026-09-18');
    expect(days.at(-1)).toBe('2026-10-15');
  });

  test('ゼロ件日も 0 で埋め、全系列の長さが days と一致すべき', async () => {
    state.bounds = { min: '2026-10-13', max: '2026-10-13' };
    state.dailyRows = [{ stage: 'seminar_attended', reached_on: '2026-10-13', count: 1 }];
    // 軸の上限は期 to と最大 reached_on から決まる。友だち追加は参考系列なので
    // 軸を伸ばさない (範囲外の日は total に入らない)
    state.friendAdds = [
      { day: '2026-10-13', count: 5 },
      { day: '2026-10-14', count: 7 },
    ];

    const res = await get('?cohort=202610');
    const daily = res.body.data!.daily;

    expect(daily.series.map((s) => s.key)).toEqual([
      'seminar_registered',
      'seminar_attended',
      'applied',
      'friend_add',
    ]);
    for (const series of daily.series) {
      expect(series.counts).toHaveLength(daily.days.length);
    }
    const attended = daily.series.find((s) => s.key === 'seminar_attended')!;
    expect(attended.counts[daily.days.indexOf('2026-10-13')]).toBe(1);
    expect(attended.counts[daily.days.indexOf('2026-10-12')]).toBe(0);
    // 友だち追加は OA 全体の参考系列
    expect(daily.series.find((s) => s.key === 'friend_add')?.total).toBe(5);
  });
});

describe('OA スコープの検証 (§7)', () => {
  test('応募側と説明会側の OA が違えば突合系を null にして警告を立てるべき', async () => {
    state.configRows = [{ lineAccountId: 'acc-2', value: CONFIG_VALUE }];

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.health.accountMismatch).toBe(true);
    expect(data.funnel.stages[2].count).toBeNull();
    expect(data.funnel.stages[3].count).toBeNull();
    expect(data.funnel.stages[4].count).toBeNull();
    expect(data.cards.seminarShare).toBeNull();
    // 突合を伴わない応募系の集計は影響を受けない
    expect(data.cards.applicantsTotal).toEqual({ friends: 6, unlinked: 2 });
    // 説明会側だけで完結する数字も出す
    expect(data.funnel.stages[0].count).toBe(8);
    expect(state.calls.overlap).toHaveLength(0);
  });

  test('説明会側 OA が確定しないときは突合系を null にすべき (0.0% にしない)', async () => {
    // マージ直後の本番既定: 同期設定も取り込み行も無い状態
    state.configRows = [];
    state.cohortAccounts = new Map();
    state.seminarRows = 0;

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.seminarAccountId).toBeNull();
    expect(data.health.configured).toBe(false);
    expect(data.funnel.stages[2].count).toBeNull();
    expect(data.funnel.stages[3].count).toBeNull();
    expect(data.funnel.stages[4].count).toBeNull();
    expect(data.funnel.stages[2].rate).toBeNull();
    // 「対象がいて全員が通過しなかった」と読める 0.0% を出さない (Phase 1 §4-2)
    expect(data.cards.seminarShare).toBeNull();
    // 説明会側だけの数字は 0 のまま (算出できている)
    expect(data.funnel.stages[0].count).toBe(0);
    expect(state.calls.overlap).toHaveLength(0);
    // 応募系のカードは自立して出す
    expect(data.cards.applicantsTotal).toEqual({ friends: 6, unlinked: 2 });
  });

  test('期の応募フォームが複数 OA に分かれていたら応募系・突合系を null にすべき', async () => {
    state.settings = [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
      { form_id: 'form-2', line_account_id: 'acc-2', cohort: '202610', round: 2, is_open: 1 },
    ];

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.health.multiAccountCohort).toBe(true);
    expect(data.cards.applicantsTotal).toBeNull();
    expect(data.cards.acceptedNow).toBeNull();
    expect(data.cards.seminarShare).toBeNull();
    expect(data.funnel.stages[2].count).toBeNull();
    expect(state.calls.applications).toHaveLength(0);
    // 0 件の系列を描くと「設定異常による欠落」が「実測 0」に見えるので系列ごと落とす
    expect(data.daily.series.map((s) => s.key)).toEqual([
      'seminar_registered',
      'seminar_attended',
      'friend_add',
    ]);
  });

  test('round を指定しても複数 OA 混在は cohort 全体で判定すべき (Z-3)', async () => {
    state.settings = [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
      { form_id: 'form-2', line_account_id: 'acc-2', cohort: '202610', round: 2, is_open: 1 },
    ];

    const res = await get('?cohort=202610&round=1');

    expect(res.body.data?.health.multiAccountCohort).toBe(true);
    expect(res.body.data?.cards.applicantsTotal).toBeNull();
  });

  test('同期設定が複数 OA にあるのは設定破損として扱うべき', async () => {
    state.configRows = [
      { lineAccountId: 'acc-1', value: CONFIG_VALUE },
      { lineAccountId: 'acc-2', value: CONFIG_VALUE },
    ];
    state.cohortAccounts.set('202610', ['acc-1']);

    const res = await get('?cohort=202610');

    expect(res.body.data?.health.configured).toBe(true);
    expect(res.body.data?.health.configBroken).toBe(true);
    expect(res.body.data?.syncConfig.lineAccountId).toBeNull();
  });

  test('設定の JSON が壊れていれば configBroken を立て、期設定は空で返すべき', async () => {
    state.configRows = [{ lineAccountId: 'acc-1', value: '{' }];

    const res = await get('?cohort=202610');

    expect(res.body.data?.health.configBroken).toBe(true);
    expect(res.body.data?.syncConfig.cohorts).toEqual([]);
  });

  test('設定キーが無くても当該期の行から説明会側 OA を決めるべき (移管中)', async () => {
    state.configRows = [];
    state.cohortAccounts.set('202610', ['acc-1']);

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.health.configured).toBe(false);
    // データはあるので未連携にはしない
    expect(data.seminarLinked).toBe(true);
    expect(data.funnel.stages[0].count).toBe(8);
    expect(state.calls.overlap).toHaveLength(1);
  });
});

describe('health とゼロ状態', () => {
  test('期未割り当てと integrity の件数、同期状態を返すべき', async () => {
    state.health = { unassigned: 2, integrity: 3 };
    state.syncStatus = JSON.stringify({
      lastSuccessAt: '2026-10-15T06:00:00.000+09:00',
      lastErrorAt: '2026-10-14T06:00:00.000+09:00',
      lastError: 'boom',
    });

    const res = await get('?cohort=202610');
    const health = res.body.data!.health;

    expect(health.unassignedCount).toBe(2);
    expect(health.integrityCount).toBe(3);
    expect(health.lastSuccessAt).toBe('2026-10-15T06:00:00.000+09:00');
    expect(health.lastError).toBe('boom');
    expect(health.configured).toBe(true);
  });

  test('別の期にだけデータがある場合は seminarLinked を false にしてセッション表を出さないべき', async () => {
    state.seminarRows = 0;

    const res = await get('?cohort=202610');
    const data = res.body.data!;

    expect(data.seminarLinked).toBe(false);
    expect(data.sessions).toEqual([]);
    // 自立する応募系のカードは出す
    expect(data.cards.applicantsTotal).toEqual({ friends: 6, unlinked: 2 });
  });

  test('導線用のタグ id は未作成なら null を返し、タグを作らないべき', async () => {
    state.tagIds = new Map([['説明会202610_申込', 'tag-applied']]);

    const res = await get('?cohort=202610');

    expect(res.body.data?.seminarTagIds).toEqual({
      applied: 'tag-applied',
      attended: null,
      notAttended: null,
      cancelled: null,
    });
    // KPI 8 の導線用に `塾<期>_入金済み` も同じ 1 文で引く (§12-4)。タグ未作成なら
    // null のまま返り、ここでもタグは作らない
    expect(state.calls.tagNames[0]).toEqual([
      '説明会202610_申込',
      '説明会202610_参加',
      '説明会202610_不参加',
      '説明会202610_キャンセル',
      '塾202610_入金済み',
    ]);
    expect(res.body.data?.paymentTagIds).toEqual({ paid: null });
  });

  test('実効の説明会側 OA を応答に載せるべき (導線の lineAccountId)', async () => {
    const configured = await get('?cohort=202610');
    expect(configured.body.data?.seminarAccountId).toBe('acc-1');

    // 設定キーが無い移管中でも、行から導出した OA が導線に載る
    state.configRows = [];
    state.cohortAccounts.set('202610', ['acc-1']);
    const migrating = await get('?cohort=202610');
    expect(migrating.body.data?.seminarAccountId).toBe('acc-1');
    expect(migrating.body.data?.syncConfig.lineAccountId).toBeNull();
  });

  test('設定パネル用に更新先 OA と期設定を返すべき', async () => {
    const res = await get('?cohort=202610');

    expect(res.body.data?.syncConfig).toEqual({
      lineAccountId: 'acc-1',
      cohorts: [
        {
          cohort: '202610',
          from: '2026-10-01T00:00:00.000+09:00',
          to: '2026-10-10T00:00:00.000+09:00',
        },
      ],
    });
  });

  test('KPI の基準時刻は session_start_at と同じ +09:00 表記で渡すべき', async () => {
    await get('?cohort=202610');

    expect(state.calls.kpi[0].now).toBe('2026-10-15T12:00:00.000+09:00');
  });
});
