import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// 選考ボード (M2) のルート検証:
//   - ★ エンドポイントの requireRole
//   - 一覧の 3 つの分母 (表示スコープ / サマリー / クラス充足) が食い違わないこと
//   - PATCH の楽観制御と当選系の未配席化拒否
//   - bulk-transition の全件拒否モデルと競合時の途中停止

interface Row {
  id: string;
  line_account_id: string;
  cohort: string;
  round: number;
  form_submission_id: string;
  friend_id: string | null;
  status: string;
  rejection_reason: string | null;
  class_code: string | null;
  waitlist_rank: number | null;
  note: string | null;
  duplicate_of: string | null;
  duplicate_kind: 'old' | 'new' | null;
  duplicate_cleared: number;
  promotion_deadline: string | null;
  integrity_error: string | null;
  rev: string;
  confirmation_status: string;
  created_at: string;
  updated_at: string;
  answers: string;
  submitted_at: string;
  friend_display_name: string | null;
  friend_line_user_id: string | null;
  friend_is_following: number | null;
  flag_kinds: string | null;
  notifications_json: string | null;
  diagnosis_id: string | null;
  diagnosis_taken_at: string | null;
  diagnosis_payload: string | null;
  diagnosis_link_kind: string | null;
  diagnosis_total: number;
}

function row(overrides: Partial<Row> & { id: string }): Row {
  return {
    line_account_id: 'acc-1',
    cohort: '202610',
    round: 1,
    form_submission_id: `sub-${overrides.id}`,
    friend_id: 'friend-1',
    status: 'applied',
    rejection_reason: null,
    class_code: null,
    waitlist_rank: null,
    note: null,
    duplicate_of: null,
    duplicate_kind: null,
    duplicate_cleared: 0,
    promotion_deadline: null,
    integrity_error: null,
    rev: `rev-${overrides.id}`,
    confirmation_status: 'sent',
    created_at: '2026-07-01T00:00:00.000+09:00',
    updated_at: '2026-07-01T00:00:00.000+09:00',
    answers: '{}',
    submitted_at: '2026-07-01T00:00:00.000+09:00',
    friend_display_name: null,
    friend_line_user_id: null,
    friend_is_following: 1,
    flag_kinds: null,
    notifications_json: '[]',
    diagnosis_id: null,
    diagnosis_taken_at: null,
    diagnosis_payload: null,
    diagnosis_link_kind: null,
    diagnosis_total: 0,
    ...overrides,
  };
}

const CLASSES = [
  { cohort: '202610', code: 'A1', weekday_time: '月曜12:00〜13:15', schedule: '10/5', capacity: 4 },
  { cohort: '202610', code: 'C2', weekday_time: '土曜10:30〜11:45', schedule: '10/10', capacity: 4 },
];

const state = {
  rows: [] as Row[],
  patchApplied: true,
  lastPatch: null as Record<string, unknown> | null,
  transitionApplied: true,
  /** 一括遷移の何件目 (0 起点) で楽観競合にするか */
  transitionFailAt: null as number | null,
  transitionCalls: [] as Record<string, unknown>[],
  observed: [] as Array<{ lineAccountId: string; entries: unknown[]; mode: string }>,
  rederived: [] as Array<{ lineAccountId: string; targets: unknown[] }>,
  maxWaitlistRank: 3,
  orphans: [] as Array<Record<string, unknown>>,
  unmatchedGroups: [] as Array<{ line_user_id: string | null; total: number }>,
  integrityWrites: [] as Array<{ id: string; value: string | null }>,
  submission: {
    id: 'sub-1',
    form_id: 'form-1',
    friend_id: 'friend-1' as string | null,
    data: '{}',
    created_at: '2026-07-01T00:00:00.000+09:00',
  },
  friend: { id: 'friend-2', line_account_id: 'acc-1', display_name: '佐藤' } as Record<
    string,
    unknown
  > | null,
};

const reconcileDuplicatesMock = vi.fn(
  async (_db: unknown, _application: Record<string, unknown>) => undefined,
);
const runJukuIntakeMock = vi.fn(async (_env: unknown, _input: Record<string, unknown>) => ({
  application: { id: 'app-1', integrity_error: null as string | null },
  failures: [] as Array<{ step: string; error: string }>,
}));
// 引数をそのまま渡す。握り潰すと「どの友だちの群を再構成したか」を検証できない
vi.mock('../services/juku-intake.js', () => ({
  reconcileDuplicates: (...args: unknown[]) => reconcileDuplicatesMock(...(args as [never, never])),
  runJukuIntake: (...args: unknown[]) => runJukuIntakeMock(...(args as [never, never])),
}));

// 集客ファネル: 名前導出は本物のまま、付与と milestone だけ差し替える
const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
const attachStageTagsMock = vi.fn(async (..._args: unknown[]) => ({ attached: 1 }));
vi.mock('../services/juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
    attachJukuApplicationStageTags: (...args: unknown[]) => attachStageTagsMock(...args),
  };
});

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  const find = (id: string) => state.rows.find((r) => r.id === id) ?? null;
  return {
    ...actual,
    ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
    observeJukuMilestones: vi.fn(
      async (_db: unknown, lineAccountId: string, entries: unknown[], mode = 'earlier-only') => {
        state.observed.push({ lineAccountId, entries, mode });
        return { statements: entries.length };
      },
    ),
    rederiveJukuMilestones: vi.fn(
      async (_db: unknown, lineAccountId: string, targets: unknown[]) => {
        state.rederived.push({ lineAccountId, targets });
        return { deleted: 0, written: targets.length, statements: targets.length * 2 };
      },
    ),
    getJukuFormSettingsList: vi.fn(async () => [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
    ]),
    getAccountSetting: vi.fn(async () => null),
    listJukuClasses: vi.fn(async () => CLASSES),
    listJukuApplications: vi.fn(
      async (_db: unknown, input: { round?: number | null; id?: string }) =>
        state.rows.filter(
          (r) =>
            (input.id === undefined || r.id === input.id) &&
            (input.round == null || r.round === input.round),
        ),
    ),
    getJukuApplicationById: vi.fn(async (_db: unknown, id: string) => find(id)),
    getJukuApplicationWithAnswers: vi.fn(async (_db: unknown, id: string) => find(id)),
    getJukuApplicationByFormSubmissionId: vi.fn(
      async (_db: unknown, submissionId: string) =>
        state.rows.find((r) => r.form_submission_id === submissionId) ?? null,
    ),
    setJukuApplicationIntegrityError: vi.fn(
      async (_db: unknown, id: string, value: string | null) => {
        state.integrityWrites.push({ id, value });
      },
    ),
    getJukuMaxWaitlistRank: vi.fn(async () => state.maxWaitlistRank),
    listJukuActivityLog: vi.fn(async () => []),
    listJukuNotificationsForApplication: vi.fn(async () => []),
    listJukuDiagnosisForApplication: vi.fn(async () => []),
    listFriendSelectionFlags: vi.fn(async () => []),
    listJukuIntegrityApplications: vi.fn(async () => []),
    listJukuOrphanSubmissions: vi.fn(async () => state.orphans),
    countUnmatchedJukuDiagnosisByLineUser: vi.fn(async () => state.unmatchedGroups),
    searchJukuFriendCandidates: vi.fn(async () => [
      {
        id: 'friend-2',
        display_name: '佐藤',
        picture_url: null,
        line_user_id: 'U2',
        is_following: 1,
      },
    ]),
    addFriendSelectionFlag: vi.fn(async () => ({
      kind: 'caution',
      reason: null,
      created_at: '2026-07-01T00:00:00.000+09:00',
    })),
    removeFriendSelectionFlag: vi.fn(async () => true),
    patchJukuApplication: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.lastPatch = input;
      return { applied: state.patchApplied };
    }),
    setJukuApplicationFriend: vi.fn(
      async (_db: unknown, input: { id: string; friendId: string | null }) => {
        const target = state.rows.find((r) => r.id === input.id);
        if (target) target.friend_id = input.friendId;
        return { applied: true };
      },
    ),
    clearJukuDuplicate: vi.fn(async () => ({ applied: true })),
    resolveJukuConfirmationManually: vi.fn(async () => ({ applied: true })),
    applyJukuTransition: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.transitionCalls.push(input);
      // 一括の途中で楽観競合が起きる状況の再現 (0 起点の適用順)
      const applied =
        state.transitionFailAt === null
          ? state.transitionApplied
          : state.transitionCalls.length - 1 !== state.transitionFailAt;
      return { applied, tagPendingClaimed: applied };
    }),
    getFormSubmissionById: vi.fn(async () => state.submission),
    getJukuFormSettings: vi.fn(async () => ({
      form_id: 'form-1',
      line_account_id: 'acc-1',
      cohort: '202610',
      round: 1,
      is_open: 1,
    })),
    getFormById: vi.fn(async () => ({ id: 'form-1', name: 'f', fields: '[]' })),
  };
});

const { juku } = await import('./juku.js');
const { toJstString } = await import('@line-crm/db');

// bind を挟まない prepare().all() も D1 の正規の使い方 (プレースホルダの無い
// クエリ)。両方生やしておかないとモックの穴で本番と挙動が食い違う
const dbStub = {
  prepare: (sql: string) => {
    const statementStub = {
      // applied milestone は提出日時に遡って記録するので form_submissions も引く
      first: async () =>
        sql.includes('FROM form_submissions')
          ? { created_at: state.submission.created_at }
          : state.friend,
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 1 } }),
    };
    return { ...statementStub, bind: () => statementStub };
  },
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

function get(path: string, role: 'owner' | 'admin' | 'staff' = 'owner') {
  return app(role).request(path, {}, env);
}

function send(
  path: string,
  method: string,
  body: Record<string, unknown>,
  role: 'owner' | 'admin' | 'staff' = 'owner',
) {
  return app(role).request(
    path,
    { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    env,
  );
}

beforeEach(() => {
  state.rows = [];
  state.patchApplied = true;
  state.lastPatch = null;
  state.transitionApplied = true;
  state.transitionFailAt = null;
  state.transitionCalls = [];
  state.observed = [];
  state.rederived = [];
  attachFunnelTagMock.mockClear();
  attachFunnelTagMock.mockImplementation(async () => ({ added: true }));
  attachStageTagsMock.mockClear();
  attachStageTagsMock.mockImplementation(async () => ({ attached: 1 }));
  state.maxWaitlistRank = 3;
  state.orphans = [];
  state.unmatchedGroups = [];
  state.integrityWrites = [];
  state.submission = {
    id: 'sub-1',
    form_id: 'form-1',
    friend_id: 'friend-1',
    data: '{}',
    created_at: '2026-07-01T00:00:00.000+09:00',
  };
  runJukuIntakeMock.mockImplementation(async () => ({
    application: { id: 'app-1', integrity_error: null },
    failures: [],
  }));
  state.friend = { id: 'friend-2', line_account_id: 'acc-1', display_name: '佐藤' };
  reconcileDuplicatesMock.mockClear();
  runJukuIntakeMock.mockClear();
});

describe('★ エンドポイントの権限', () => {
  const cases: Array<[string, string, Record<string, unknown> | null]> = [
    ['/api/juku/friend-candidates?applicationId=app-1&q=山田', 'GET', null],
    ['/api/juku/applications/app-1/link-friend', 'POST', { friendId: 'friend-2', expectedRev: 'r' }],
    ['/api/juku/applications/app-1/unlink-friend', 'POST', { expectedRev: 'r' }],
    ['/api/juku/applications/app-1/clear-duplicate', 'POST', { expectedRev: 'r' }],
    ['/api/juku/intake/retry', 'POST', { formSubmissionId: 'sub-1' }],
    [
      '/api/juku/intake/confirm-resolve',
      'POST',
      { applicationId: 'app-1', result: 'sent', expectedRev: 'r' },
    ],
  ];

  test.each(cases)('staff トークンでは %s が 403 になるべき', async (path, method, body) => {
    const res = body ? await send(path, method, body, 'staff') : await get(path, 'staff');
    expect(res.status).toBe(403);
  });

  test('選考フラグは staff でも操作できるべき (§4.1 staff 可)', async () => {
    const res = await send(
      '/api/juku/flags',
      'POST',
      { friendId: 'friend-1', kind: 'caution', reason: '前回の期に辞退' },
      'staff',
    );
    expect(res.status).toBe(200);
  });

  test('選考フラグは理由が無ければ拒否すべき', async () => {
    const res = await send(
      '/api/juku/flags',
      'POST',
      { friendId: 'friend-1', kind: 'caution', reason: '   ' },
      'owner',
    );
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('reason_required');
  });

  test('一覧・詳細・配席ボードは staff でも読めるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    expect((await get('/api/juku/applications', 'staff')).status).toBe(200);
    expect((await get('/api/juku/classes', 'staff')).status).toBe(200);
    expect((await get('/api/juku/applications/app-1', 'staff')).status).toBe(200);
  });
});

describe('GET /api/juku/applications — 件数の 3 つの分母', () => {
  test('仮置き (当選系以外の配席) はクラスの充足数に数えないべき', async () => {
    state.rows = [
      row({ id: 'seated', status: 'accepted', class_code: 'A1' }),
      row({ id: 'confirmed', status: 'confirmed', class_code: 'A1' }),
      // 選考中のまま配席だけある「仮」席。4 席の枠外なので n/4 には入らない
      row({ id: 'provisional', status: 'screening', class_code: 'A1' }),
    ];

    const res = await get('/api/juku/applications');
    const body = (await res.json()) as { data: { classes: Array<Record<string, number>> } };
    const a1 = body.data.classes.find((c) => (c as unknown as { code: string }).code === 'A1')!;

    expect(a1.filled).toBe(2);
    expect(a1.provisional).toBe(1);
    expect(a1.emptySeats).toBe(2);
    expect(a1.isOver).toBe(false);
  });

  test('定員超過は保存を止めずに超過として表面化すべき', async () => {
    state.rows = Array.from({ length: 5 }, (_, i) =>
      row({ id: `app-${i}`, status: 'accepted', class_code: 'C2' }),
    );

    const res = await get('/api/juku/applications');
    const body = (await res.json()) as {
      data: {
        classes: Array<{ code: string; filled: number; isOver: boolean; emptySeats: number }>;
        summary: { overCapacityClasses: string[]; emptySeats: number };
      };
    };
    const c2 = body.data.classes.find((c) => c.code === 'C2')!;

    expect(c2.filled).toBe(5);
    expect(c2.isOver).toBe(true);
    expect(c2.emptySeats).toBe(0);
    expect(body.data.summary.overCapacityClasses).toEqual(['C2']);
    // 空席は A1 の 4 席のみ (超過分をマイナスで相殺しない)
    expect(body.data.summary.emptySeats).toBe(4);
  });

  test('重複(旧) は表示トグルに関係なくサマリーと充足数から外すべき', async () => {
    state.rows = [
      row({ id: 'primary', status: 'accepted', class_code: 'A1' }),
      row({ id: 'old', status: 'accepted', class_code: 'A1', duplicate_kind: 'old' }),
    ];

    const hidden = (await (await get('/api/juku/applications')).json()) as {
      data: {
        total: number;
        classes: Array<{ code: string; filled: number }>;
        summary: { total: number; statuses: Record<string, number> };
      };
    };
    expect(hidden.data.total).toBe(1);
    expect(hidden.data.summary.total).toBe(1);
    expect(hidden.data.classes.find((c) => c.code === 'A1')!.filled).toBe(1);

    const shown = (await (
      await get('/api/juku/applications?includeDuplicateOld=1')
    ).json()) as {
      data: {
        total: number;
        classes: Array<{ code: string; filled: number }>;
        summary: { total: number };
      };
    };
    // 表示スコープだけが増え、サマリーと充足数の分母は変わらない
    expect(shown.data.total).toBe(2);
    expect(shown.data.summary.total).toBe(1);
    expect(shown.data.classes.find((c) => c.code === 'A1')!.filled).toBe(1);
  });

  test('補欠順位の上限は件数ではなく期内の実際の最大順位を返すべき', async () => {
    // 重複(旧) の行も順位の梯子の段を占めるが、件数の分母からは外れる
    state.rows = [
      row({ id: 'w1', status: 'waitlisted', waitlist_rank: 1 }),
      row({ id: 'w2', status: 'waitlisted', waitlist_rank: 2 }),
      row({ id: 'w3', status: 'waitlisted', waitlist_rank: 3, duplicate_kind: 'old' }),
      row({ id: 'w4', status: 'waitlisted', waitlist_rank: 4 }),
    ];
    state.maxWaitlistRank = 4;

    const res = (await (await get('/api/juku/applications')).json()) as {
      data: { summary: { waitlistCount: number; maxWaitlistRank: number } };
    };

    expect(res.data.summary.waitlistCount).toBe(3);
    expect(res.data.summary.maxWaitlistRank).toBe(4);
  });

  test('第1希望需要のバッジ件数は同条件のフィルタ結果と一致すべき', async () => {
    const withChoice = (id: string, status: string) =>
      row({
        id,
        status,
        answers: JSON.stringify({ class_choice_1: 'C2｜土曜10:30〜11:45｜10/10' }),
      });
    state.rows = [
      withChoice('a', 'applied'),
      withChoice('b', 'screening'),
      // 決定済みは未決定に数えない
      withChoice('c', 'accepted'),
    ];

    const board = (await (await get('/api/juku/applications')).json()) as {
      data: { classes: Array<{ code: string; firstChoicePending: number }> };
    };
    const filtered = (await (
      await get('/api/juku/applications?choiceClass=C2&choiceScope=first&status=applied,screening')
    ).json()) as { data: { filtered: number } };

    expect(board.data.classes.find((c) => c.code === 'C2')!.firstChoicePending).toBe(2);
    expect(filtered.data.filtered).toBe(2);
  });

  test('GET /api/juku/classes は一覧と同じ充足数を返すべき', async () => {
    state.rows = [
      row({ id: 'seated', status: 'promoted', class_code: 'A1' }),
      row({ id: 'provisional', status: 'rejected', class_code: 'A1' }),
    ];

    const list = (await (await get('/api/juku/applications')).json()) as {
      data: { classes: Array<{ code: string; filled: number; provisional: number }> };
    };
    const board = (await (await get('/api/juku/classes')).json()) as {
      data: { classes: Array<{ code: string; filled: number; provisional: number }> };
    };

    expect(board.data.classes).toEqual(list.data.classes);
    expect(board.data.classes.find((c) => c.code === 'A1')!.filled).toBe(1);
  });
});

describe('GET /api/juku/applications — フィルタ', () => {
  test('特記 (同業・未視聴) は回答の実値で判定すべき', async () => {
    state.rows = [
      row({
        id: 'clean',
        answers: JSON.stringify({
          industry_check: '小学校受験・幼児教育・教育支援事業には関わっていません',
          webinar_status: '視聴した',
        }),
      }),
      row({
        id: 'flagged',
        answers: JSON.stringify({
          industry_check: '幼児教室・教育関連事業に関わっています',
          webinar_status: 'まだ視聴していない',
        }),
      }),
    ];

    const industry = (await (
      await get('/api/juku/applications?marks=industry')
    ).json()) as { data: { applications: Array<{ id: string }> } };
    const unwatched = (await (
      await get('/api/juku/applications?marks=unwatched')
    ).json()) as { data: { applications: Array<{ id: string }> } };

    expect(industry.data.applications.map((a) => a.id)).toEqual(['flagged']);
    expect(unwatched.data.applications.map((a) => a.id)).toEqual(['flagged']);
  });

  test('検索は氏名・かな・メール・電話を対象にすべき', async () => {
    state.rows = [
      row({
        id: 'app-1',
        answers: JSON.stringify({
          applicant_name: '山田 花子',
          furigana: 'やまだ はなこ',
          phone: '09012345678',
        }),
      }),
      row({ id: 'app-2', answers: JSON.stringify({ applicant_name: '佐藤 太郎' }) }),
    ];

    for (const q of ['山田', 'やまだ', '0901234']) {
      const res = (await (
        await get(`/api/juku/applications?q=${encodeURIComponent(q)}`)
      ).json()) as { data: { applications: Array<{ id: string }> } };
      expect(res.data.applications.map((a) => a.id)).toEqual(['app-1']);
    }
  });

  test('未突合プールが空なら未突合フィルタは 0 件・バッジも出ないべき', async () => {
    state.rows = [row({ id: 'app-1', friend_line_user_id: 'U1' })];

    const res = (await (
      await get('/api/juku/applications?diagnosis=unmatched')
    ).json()) as { data: { filtered: number; summary: { unmatchedDiagnosisCount: number } } };

    expect(res.data.filtered).toBe(0);
    expect(res.data.summary.unmatchedDiagnosisCount).toBe(0);
  });

  test('未突合の候補がある応募だけを未突合フィルタで拾うべき', async () => {
    state.rows = [
      row({ id: 'app-1', friend_line_user_id: 'U1' }),
      row({ id: 'app-2', friend_line_user_id: 'U2' }),
      // 未紐づけの応募は LINE userId が無いので候補を持てない
      row({ id: 'app-3', friend_id: null, friend_line_user_id: null }),
    ];
    state.unmatchedGroups = [
      { line_user_id: 'U1', total: 2 },
      // 誰の結果か分からない未突合も総数には数える (解消は必要)
      { line_user_id: null, total: 1 },
    ];

    const filtered = (await (
      await get('/api/juku/applications?diagnosis=unmatched')
    ).json()) as {
      data: {
        applications: Array<{ id: string; unmatchedCandidateCount: number }>;
        summary: { unmatchedDiagnosisCount: number };
      };
    };

    expect(filtered.data.applications.map((a) => a.id)).toEqual(['app-1']);
    expect(filtered.data.applications[0].unmatchedCandidateCount).toBe(2);
    expect(filtered.data.summary.unmatchedDiagnosisCount).toBe(3);
  });

  test('診断連携のキーが未作成なら syncStatus は null を返すべき (帯を出さない)', async () => {
    state.rows = [row({ id: 'app-1' })];

    const res = (await (await get('/api/juku/applications')).json()) as {
      data: { diagnosisSyncStatus: unknown };
    };

    expect(res.data.diagnosisSyncStatus).toBeNull();
  });
});

describe('PATCH /api/juku/applications/:id', () => {
  test('expectedRev が無ければ 400 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/applications/app-1', 'PATCH', { note: 'x' });
    expect(res.status).toBe(400);
  });

  test('楽観競合では 409 と最新状態を返すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.patchApplied = false;

    const res = await send('/api/juku/applications/app-1', 'PATCH', {
      expectedRev: 'stale',
      note: 'メモ',
    });
    const body = (await res.json()) as { code: string; data: { rev: string } };

    expect(res.status).toBe(409);
    expect(body.code).toBe('conflict');
    expect(body.data.rev).toBe('rev-app-1');
  });

  test('当選系の未配席化は拒否すべき (配席を外すには先に状態を変える)', async () => {
    state.rows = [row({ id: 'app-1', status: 'accepted', class_code: 'A1' })];

    const res = await send('/api/juku/applications/app-1', 'PATCH', {
      expectedRev: 'rev-app-1',
      classCode: null,
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('seat_required');
  });

  test('非当選系なら仮配席の解除を許すべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening', class_code: 'A1' })];

    const res = await send('/api/juku/applications/app-1', 'PATCH', {
      expectedRev: 'rev-app-1',
      classCode: null,
    });

    expect(res.status).toBe(200);
    expect(state.lastPatch).toMatchObject({ classCode: null });
  });

  test('この期に存在しないクラスへの配席は拒否すべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening' })];

    const res = await send('/api/juku/applications/app-1', 'PATCH', {
      expectedRev: 'rev-app-1',
      classCode: 'Z9',
    });

    expect(res.status).toBe(400);
  });

  test('補欠順位は補欠の応募にだけ設定でき、最大順位でクランプすべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'applied' })];
    expect(
      (
        await send('/api/juku/applications/app-1', 'PATCH', {
          expectedRev: 'rev-app-1',
          waitlistRank: 1,
        })
      ).status,
    ).toBe(400);

    state.rows = [row({ id: 'app-2', status: 'waitlisted', waitlist_rank: 2 })];
    const res = await send('/api/juku/applications/app-2', 'PATCH', {
      expectedRev: 'rev-app-2',
      waitlistRank: 99,
    });

    expect(res.status).toBe(200);
    expect(state.lastPatch).toMatchObject({ rankMove: { from: 2, to: 3 } });
  });

  test('落選理由は落選の応募にだけ設定できるべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'accepted' })];
    expect(
      (
        await send('/api/juku/applications/app-1', 'PATCH', {
          expectedRev: 'rev-app-1',
          rejectionReason: 'slot',
        })
      ).status,
    ).toBe(400);

    state.rows = [row({ id: 'app-2', status: 'rejected', rejection_reason: 'slot' })];
    expect(
      (
        await send('/api/juku/applications/app-2', 'PATCH', {
          expectedRev: 'rev-app-2',
          rejectionReason: 'mismatch',
        })
      ).status,
    ).toBe(200);
  });

  test('重複扱いの応募は編集できないべき', async () => {
    state.rows = [row({ id: 'app-1', duplicate_kind: 'new' })];

    const res = await send('/api/juku/applications/app-1', 'PATCH', {
      expectedRev: 'rev-app-1',
      note: 'メモ',
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('duplicate_locked');
  });
});

describe('POST /api/juku/applications/bulk-transition', () => {
  test('1 件でも対象外なら全件を実行しないべき (全件拒否モデル)', async () => {
    state.rows = [
      row({ id: 'ok', status: 'applied' }),
      // 落選済みは「選考中にする」の対象外
      row({ id: 'ng', status: 'rejected' }),
    ];

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'screen',
      targets: [
        { id: 'ok', expectedRev: 'rev-ok' },
        { id: 'ng', expectedRev: 'rev-ng' },
      ],
    });
    const body = (await res.json()) as {
      code: string;
      data: { ineligible: Array<{ id: string; code: string }> };
    };

    expect(res.status).toBe(400);
    expect(body.code).toBe('ineligible_targets');
    expect(body.data.ineligible).toEqual([{ id: 'ng', code: 'invalid_transition', message: expect.any(String) }]);
    expect(state.transitionCalls).toHaveLength(0);
  });

  test('補欠希望なしが混ざった一括補欠化は部分実行しないべき', async () => {
    state.rows = [
      row({ id: 'yes', status: 'screening', answers: JSON.stringify({ waitlist_opt: '希望する' }) }),
      row({ id: 'no', status: 'screening', answers: JSON.stringify({ waitlist_opt: '希望しない' }) }),
    ];

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'waitlist',
      targets: [
        { id: 'yes', expectedRev: 'rev-yes' },
        { id: 'no', expectedRev: 'rev-no' },
      ],
    });
    const body = (await res.json()) as { data: { ineligible: Array<{ code: string }> } };

    expect(res.status).toBe(400);
    expect(body.data.ineligible[0].code).toBe('waitlist_opt_out');
    expect(state.transitionCalls).toHaveLength(0);
  });

  test('落選の一括は理由区分が無ければ対象外になるべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening' })];

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'reject',
      targets: [{ id: 'app-1', expectedRev: 'rev-app-1' }],
    });
    const body = (await res.json()) as { data: { ineligible: Array<{ code: string }> } };

    expect(res.status).toBe(400);
    expect(body.data.ineligible[0].code).toBe('rejection_reason_required');
  });

  test('重複扱いの応募は一括操作の対象外になるべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'applied', duplicate_kind: 'old' })];

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'screen',
      targets: [{ id: 'app-1', expectedRev: 'rev-app-1' }],
    });
    const body = (await res.json()) as { data: { ineligible: Array<{ code: string }> } };

    expect(body.data.ineligible[0].code).toBe('duplicate_locked');
  });

  test('全件通れば対象ごとに遷移を適用すべき', async () => {
    state.rows = [row({ id: 'a', status: 'applied' }), row({ id: 'b', status: 'applied' })];

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'screen',
      targets: [
        { id: 'a', expectedRev: 'rev-a' },
        { id: 'b', expectedRev: 'rev-b' },
      ],
    });
    const body = (await res.json()) as { data: { applied: string[] } };

    expect(res.status).toBe(200);
    expect(body.data.applied).toEqual(['a', 'b']);
    expect(state.transitionCalls).toHaveLength(2);
    expect(state.transitionCalls[0]).toMatchObject({ toStatus: 'screening' });
  });

  test('楽観競合が出た時点で停止し、適用済みと未適用の内訳を返すべき', async () => {
    state.rows = [row({ id: 'a', status: 'applied' }), row({ id: 'b', status: 'applied' })];
    state.transitionApplied = false;

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'screen',
      targets: [
        { id: 'a', expectedRev: 'rev-a' },
        { id: 'b', expectedRev: 'rev-b' },
      ],
    });
    const body = (await res.json()) as {
      data: { applied: string[]; conflicted: string; remaining: string[] };
    };

    expect(res.status).toBe(409);
    expect(body.data).toEqual({ applied: [], conflicted: 'a', remaining: ['b'] });
    expect(state.transitionCalls).toHaveLength(1);
  });

  test('途中で競合したら適用済み分だけタグが付くべき', async () => {
    state.rows = [row({ id: 'a', status: 'screening' }), row({ id: 'b', status: 'screening' })];
    state.transitionFailAt = 1;

    const res = await send('/api/juku/applications/bulk-transition', 'POST', {
      action: 'reject',
      rejectionReason: 'slot',
      targets: [
        { id: 'a', expectedRev: 'rev-a' },
        { id: 'b', expectedRev: 'rev-b' },
      ],
    });

    expect(res.status).toBe(409);
    // 未適用分は状態も変わっていないのでタグも付かない (整合が取れている)
    expect(attachFunnelTagMock).toHaveBeenCalledTimes(1);
    expect(attachFunnelTagMock.mock.calls[0][2]).toBe('tag:塾202610_落選');
  });
});

describe('紐づけ (§4.1 UC5)', () => {
  test('別 OA の友だちへの紐づけは拒否すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null })];
    state.friend = { id: 'friend-x', line_account_id: 'acc-2', display_name: '別OA' };

    const res = await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-x',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(400);
    expect(reconcileDuplicatesMock).not.toHaveBeenCalled();
  });

  test('紐づけ後は重複判定を再構成すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null })];

    const res = await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    expect(reconcileDuplicatesMock).toHaveBeenCalledTimes(1);
  });

  test('解除でも解除前の友だちの群を再構成すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-1' })];

    const res = await send('/api/juku/applications/app-1/unlink-friend', 'POST', {
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    expect(reconcileDuplicatesMock).toHaveBeenCalledTimes(1);
  });

  // 集客ファネル: 遡及タグと applied milestone の追随 (ファネル実装要件定義書 §5.3 / §6)
  test('紐づけ後に有効な応募なら到達済みの全段タグを遡及付与すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null })];

    await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });

    // 到達段は activity log 履歴から導く (現在状態だけでは当選 → 辞退を復元できない)
    expect(attachStageTagsMock).toHaveBeenCalledTimes(1);
    const [, application] = attachStageTagsMock.mock.calls[0] as [
      unknown,
      { id: string; friend_id: string },
    ];
    expect(application).toMatchObject({ id: 'app-1', friend_id: 'friend-2' });
    // 提出日に遡って applied を観測する
    expect(state.observed).toEqual([
      {
        lineAccountId: 'acc-1',
        mode: 'earlier-only',
        entries: [
          {
            cohort: '202610',
            stage: 'applied',
            subjectKey: 'friend-2',
            reachedAt: '2026-07-01T00:00:00.000+09:00',
          },
        ],
      },
    ]);
  });

  test('重複判定の再構成に失敗したら遡及付与しないべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null })];
    reconcileDuplicatesMock.mockRejectedValueOnce(new Error('conflicted'));

    const res = await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    // 判定が確定していない応募へタグを付けない (自己修復が計算分類で拾う)
    expect(attachStageTagsMock).not.toHaveBeenCalled();
    expect(state.observed).toEqual([]);
  });

  test('重複扱いの応募には遡及付与しないべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null, duplicate_kind: 'new' })];

    await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });

    expect(attachStageTagsMock).not.toHaveBeenCalled();
    expect(state.observed).toEqual([]);
  });

  test('解除では旧 friend の applied milestone を再導出すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-9' })];

    await send('/api/juku/applications/app-1/unlink-friend', 'POST', {
      expectedRev: 'rev-app-1',
    });

    expect(state.rederived).toEqual([
      {
        lineAccountId: 'acc-1',
        targets: [{ cohort: '202610', stage: 'applied', subjectKey: 'friend-9' }],
      },
    ]);
  });

  test('解除後の再構成が失敗したら再導出も見送るべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-9' })];
    reconcileDuplicatesMock.mockRejectedValueOnce(new Error('conflicted'));

    const res = await send('/api/juku/applications/app-1/unlink-friend', 'POST', {
      expectedRev: 'rev-app-1',
    });

    // 古い重複マークのまま再計算すると誤った提出日時を書き、その値は帰属チェックの
    // 集合に含まれるため自己修復でも直らない。触らなければ次の tick が直す
    expect(res.status).toBe(200);
    expect(state.rederived).toEqual([]);
  });
});

describe('POST /api/juku/intake/confirm-resolve', () => {
  test("result は 'sent' / 'failed' 以外を拒否すべき", async () => {
    const res = await send('/api/juku/intake/confirm-resolve', 'POST', {
      applicationId: 'app-1',
      result: 'unknown',
      expectedRev: 'rev-app-1',
    });
    expect(res.status).toBe(400);
  });

  test('解消できたら最新の受付確認状態を返すべき', async () => {
    state.rows = [row({ id: 'app-1', confirmation_status: 'sent' })];

    const res = await send('/api/juku/intake/confirm-resolve', 'POST', {
      applicationId: 'app-1',
      result: 'sent',
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { data: { confirmationStatus: string } };

    expect(res.status).toBe(200);
    expect(body.data.confirmationStatus).toBe('sent');
  });
});

describe('差し戻し修正の回帰 (レビューゲート P1)', () => {
  test('単一遷移でも重複扱いの応募はロックすべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'applied', duplicate_kind: 'new' })];

    const res = await send('/api/juku/applications/app-1/transition', 'POST', {
      action: 'screen',
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('duplicate_locked');
    expect(state.transitionCalls).toHaveLength(0);
  });

  test('補欠希望なしでも任意遷移なら補欠にできるべき', async () => {
    state.rows = [
      row({
        id: 'app-1',
        status: 'applied',
        answers: JSON.stringify({ waitlist_opt: '希望しない' }),
      }),
    ];

    const res = await send('/api/juku/applications/app-1/transition', 'POST', {
      adminTarget: 'waitlisted',
      reason: '本人から希望変更の連絡あり',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    expect(state.transitionCalls[0]).toMatchObject({ toStatus: 'waitlisted' });
  });

  test('任意遷移で未配席のまま受講確定にはできないべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'applied', class_code: null })];

    const blocked = await send('/api/juku/applications/app-1/transition', 'POST', {
      adminTarget: 'confirmed',
      reason: '入金確認済み',
      expectedRev: 'rev-app-1',
    });
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { code: string }).code).toBe('seat_required');
    expect(state.transitionCalls).toHaveLength(0);

    const allowed = await send('/api/juku/applications/app-1/transition', 'POST', {
      adminTarget: 'confirmed',
      reason: '入金確認済み',
      classCode: 'A1',
      expectedRev: 'rev-app-1',
    });
    expect(allowed.status).toBe(200);
    // 指定した席が実際に書かれること (ガードだけ通って席が入らない、を防ぐ)
    expect(state.transitionCalls[0]).toMatchObject({
      classCode: 'A1',
      effects: expect.objectContaining({ setClassCode: true }),
    });
  });

  test('通常経路の受講確定は既存の配席を書き換えないべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'accepted', class_code: 'A1' })];

    await send('/api/juku/applications/app-1/transition', 'POST', {
      action: 'confirm',
      expectedRev: 'rev-app-1',
    });

    expect(state.transitionCalls[0]).toMatchObject({
      effects: expect.objectContaining({ setClassCode: false }),
    });
  });

  test('存在しないクラスへの配席は 500 ではなく 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening' })];

    const res = await send('/api/juku/applications/app-1/transition', 'POST', {
      action: 'accept',
      classCode: 'Z9',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(400);
  });

  test('一括では当選・確定・辞退を実行できないべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening' })];

    for (const action of ['accept', 'confirm', 'withdraw', 'promote']) {
      const res = await send('/api/juku/applications/bulk-transition', 'POST', {
        action,
        targets: [{ id: 'app-1', expectedRev: 'rev-app-1' }],
      });
      expect(res.status, action).toBe(400);
    }
    expect(state.transitionCalls).toHaveLength(0);
  });

  test('重複扱いでない応募の重複解除は拒否すべき', async () => {
    state.rows = [row({ id: 'app-1', duplicate_kind: null })];

    const res = await send('/api/juku/applications/app-1/clear-duplicate', 'POST', {
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('not_duplicate');
  });

  test('紐づけ済みの応募への付け替えは拒否すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-1' })];

    const res = await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { code: string };

    expect(res.status).toBe(400);
    expect(body.code).toBe('already_linked');
    expect(reconcileDuplicatesMock).not.toHaveBeenCalled();
  });

  test('解除は解除前の友だちの群を対象に再構成すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-9' })];

    await send('/api/juku/applications/app-1/unlink-friend', 'POST', {
      expectedRev: 'rev-app-1',
    });

    expect(reconcileDuplicatesMock).toHaveBeenCalledTimes(1);
    const [, passed] = reconcileDuplicatesMock.mock.calls[0] as [unknown, { friend_id: string }];
    expect(passed.friend_id).toBe('friend-9');
  });

  test('解除後の再構成が失敗したら整合エラーとして残すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-9' })];
    reconcileDuplicatesMock.mockRejectedValueOnce(new Error('conflicted'));

    const res = await send('/api/juku/applications/app-1/unlink-friend', 'POST', {
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { success: boolean; warnings: string[] };

    // 解除自体は成功しているので 200。積み残しは警告 + integrity_error で残す
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(state.integrityWrites).toHaveLength(1);
    const recorded = JSON.parse(state.integrityWrites[0].value!) as {
      failures: Array<{ step: string; previousFriendId: string }>;
    };
    expect(recorded.failures[0]).toMatchObject({
      step: 'duplicate',
      previousFriendId: 'friend-9',
    });
  });

  test('再実行は積み残した再構成を解除前の友だちで拾い直すべき', async () => {
    state.rows = [
      row({
        id: 'app-1',
        friend_id: null,
        integrity_error: JSON.stringify({
          failures: [{ step: 'duplicate', error: 'conflicted', previousFriendId: 'friend-9' }],
        }),
      }),
    ];

    const res = await send('/api/juku/intake/retry', 'POST', { formSubmissionId: 'sub-app-1' });

    expect(res.status).toBe(200);
    expect(reconcileDuplicatesMock).toHaveBeenCalledTimes(1);
    const [, passed] = reconcileDuplicatesMock.mock.calls[0] as [unknown, { friend_id: string }];
    expect(passed.friend_id).toBe('friend-9');
  });

  test('再実行は応募側の紐づけ解除を submission で上書きしないべき', async () => {
    // 応募は手動で解除済み。submission には受付時の friend が残っている
    state.rows = [row({ id: 'app-1', friend_id: null })];
    state.submission = {
      id: 'sub-app-1',
      form_id: 'form-1',
      friend_id: 'friend-1',
      data: '{}',
      created_at: '2026-07-01T00:00:00.000+09:00',
    };

    await send('/api/juku/intake/retry', 'POST', { formSubmissionId: 'sub-app-1' });

    const [, input] = runJukuIntakeMock.mock.calls[0] as [unknown, { friendId: string | null }];
    expect(input.friendId).toBeNull();
  });

  test('応募行が無い orphan の復旧では submission の friend を使うべき', async () => {
    state.rows = [];
    state.submission = {
      id: 'sub-orphan',
      form_id: 'form-1',
      friend_id: 'friend-1',
      data: '{}',
      created_at: '2026-07-01T00:00:00.000+09:00',
    };

    await send('/api/juku/intake/retry', 'POST', { formSubmissionId: 'sub-orphan' });

    const [, input] = runJukuIntakeMock.mock.calls[0] as [unknown, { friendId: string | null }];
    expect(input.friendId).toBe('friend-1');
  });

  test('募集ラウンドで絞っても充足数と分母は期の全件で数えるべき', async () => {
    state.rows = [
      row({ id: 'r1', round: 1, status: 'accepted', class_code: 'A1' }),
      // 第 2 次が埋めた席も同じ 4 席を占める
      row({ id: 'r2', round: 2, status: 'accepted', class_code: 'A1' }),
      row({ id: 'r3', round: 2, status: 'applied' }),
    ];

    const all = (await (await get('/api/juku/applications')).json()) as {
      data: { total: number; filtered: number; classes: Array<{ code: string; filled: number }> };
    };
    const round1 = (await (await get('/api/juku/applications?round=1')).json()) as {
      data: {
        total: number;
        filtered: number;
        classes: Array<{ code: string; filled: number }>;
        summary: { emptySeats: number };
      };
    };

    expect(round1.data.filtered).toBe(1);
    // 分母 (「n 件中 m 件」) と充足数はラウンドで変わらない
    expect(round1.data.total).toBe(all.data.total);
    expect(round1.data.classes.find((c) => c.code === 'A1')!.filled).toBe(2);
    expect(round1.data.summary.emptySeats).toBe(6);
  });

  test('round は 1 以上の整数以外を 400 で弾くべき', async () => {
    state.rows = [row({ id: 'app-1' })];

    for (const value of ['0', '-1', '1.5', 'abc']) {
      const res = await get(`/api/juku/applications?round=${value}`);
      expect(res.status, value).toBe(400);
    }
    // 'all' と未指定は従来どおり全ラウンド
    expect((await get('/api/juku/applications?round=all')).status).toBe(200);
    expect((await get('/api/juku/applications')).status).toBe(200);
  });

  test('整合エラーのバッジ件数は一覧の行数と一致すべき', async () => {
    const stale = '2026-01-01T00:00:00.000+09:00';
    state.rows = [
      row({ id: 'err', integrity_error: '{"failures":[]}' }),
      row({ id: 'sending', confirmation_status: 'sending' }),
      // 受付確認が保留のまま猶予を超えた (JST 同士の比較で拾えること)
      row({
        id: 'pending',
        confirmation_status: 'pending',
        friend_id: 'friend-1',
        created_at: stale,
      }),
      // 未紐づけの保留は宛先が無く正常
      row({ id: 'unlinked', confirmation_status: 'pending', friend_id: null, created_at: stale }),
      // 重複(旧) は件数からもエラー一覧からも外れる。片方だけが拾うと
      // 「バッジは 1 件なのに開くと 0 件」になる
      row({ id: 'dup-old', duplicate_kind: 'old', integrity_error: '{"failures":[]}' }),
      row({ id: 'ok' }),
    ];
    state.orphans = [
      { id: 'sub-orphan', form_id: 'form-1', data: '{}', created_at: stale, cohort: '202610', round: 1 },
    ];

    const board = (await (await get('/api/juku/applications')).json()) as {
      data: { summary: { integrityCount: number } };
    };
    const integrity = (await (await get('/api/juku/integrity')).json()) as {
      data: { applications: Array<{ id: string }>; orphans: Array<{ formSubmissionId: string }> };
    };

    expect(integrity.data.applications.map((a) => a.id).sort()).toEqual([
      'err',
      'pending',
      'sending',
    ]);
    expect(integrity.data.orphans).toHaveLength(1);
    expect(board.data.summary.integrityCount).toBe(
      integrity.data.applications.length + integrity.data.orphans.length,
    );
  });
});

describe('再ゲート修正の回帰', () => {
  test('既存配席がある応募の管理者遷移は、配席無指定なら席を書き換えないべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'accepted', class_code: 'A1' })];

    // ガードは currentClassCode を根拠に classCode の省略を許す。
    // 書き込み側が揃っていないと、指定の無い null で A1 が消える
    const res = await send('/api/juku/applications/app-1/transition', 'POST', {
      adminTarget: 'promoted',
      reason: '繰り上げ枠の振り替え',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    expect(state.transitionCalls[0]).toMatchObject({
      effects: expect.objectContaining({ setClassCode: false }),
    });
  });

  test('管理者遷移で配席を指定したときは指定席を書くべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'accepted', class_code: 'A1' })];

    await send('/api/juku/applications/app-1/transition', 'POST', {
      adminTarget: 'promoted',
      reason: 'クラス変更を伴う繰り上げ',
      classCode: 'C2',
      expectedRev: 'rev-app-1',
    });

    expect(state.transitionCalls[0]).toMatchObject({
      classCode: 'C2',
      effects: expect.objectContaining({ setClassCode: true }),
    });
  });

  test('通常経路の当選は従来どおり指定席を書くべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'screening' })];

    await send('/api/juku/applications/app-1/transition', 'POST', {
      action: 'accept',
      classCode: 'A1',
      expectedRev: 'rev-app-1',
    });

    expect(state.transitionCalls[0]).toMatchObject({
      classCode: 'A1',
      effects: expect.objectContaining({ setClassCode: true }),
    });
  });

  test('紐づけの再構成が失敗しても 500 にせず整合エラーに残すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: null })];
    reconcileDuplicatesMock.mockRejectedValueOnce(new Error('conflicted'));

    const res = await send('/api/juku/applications/app-1/link-friend', 'POST', {
      friendId: 'friend-2',
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { success: boolean; warnings: string[] };

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(state.integrityWrites).toHaveLength(1);
    const recorded = JSON.parse(state.integrityWrites[0].value!) as {
      failures: Array<{ step: string; previousFriendId?: string }>;
    };
    // 紐づけ後の応募は自分の群にいるので、再実行の通常経路で復旧できる。
    // previousFriendId を書くと二重に再構成することになる
    expect(recorded.failures[0].step).toBe('duplicate');
    expect(recorded.failures[0].previousFriendId).toBeUndefined();
  });

  test('重複解除の再構成が失敗しても 500 にせず整合エラーに残すべき', async () => {
    state.rows = [row({ id: 'app-1', friend_id: 'friend-1', duplicate_kind: 'new' })];
    reconcileDuplicatesMock.mockRejectedValueOnce(new Error('conflicted'));

    const res = await send('/api/juku/applications/app-1/clear-duplicate', 'POST', {
      expectedRev: 'rev-app-1',
    });
    const body = (await res.json()) as { success: boolean; warnings: string[] };

    expect(res.status).toBe(200);
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(state.integrityWrites).toHaveLength(1);
  });

  test('受付確認の放置判定は JST 同士で比較すべき (9 分は拾わず 11 分は拾う)', async () => {
    // 旧実装は cutoff だけ UTC で作っていたため 9 時間ずれ、どちらも拾えなかった
    const minutesAgo = (n: number) => toJstString(new Date(Date.now() - n * 60_000));
    state.rows = [
      row({
        id: 'fresh',
        confirmation_status: 'pending',
        friend_id: 'friend-1',
        created_at: minutesAgo(9),
      }),
      row({
        id: 'stale',
        confirmation_status: 'pending',
        friend_id: 'friend-1',
        created_at: minutesAgo(11),
      }),
    ];

    const res = (await (await get('/api/juku/integrity')).json()) as {
      data: { applications: Array<{ id: string }> };
    };

    expect(res.data.applications.map((a) => a.id)).toEqual(['stale']);
  });
});
