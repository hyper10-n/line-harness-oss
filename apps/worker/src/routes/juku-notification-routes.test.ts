import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// 通知 (M3) のルート検証:
//   - ★ エンドポイントの requireRole
//   - サマリーの件数恒等式 (対象 − 内訳合計 = 送信できる)
//   - 送信のサーバー側ゲート: テスト未実施 / テスト後の変更 / 定員超過 / 未解消 run
//   - テスト送信の成功判定 (sent ≥ 1 かつ failed = 0) とゲートの解放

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
    friend_id: `friend-${overrides.id}`,
    status: 'accepted',
    rejection_reason: null,
    class_code: 'A1',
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
    answers: JSON.stringify({ applicant_name: `応募者 ${overrides.id}` }),
    submitted_at: '2026-07-01T00:00:00.000+09:00',
    friend_display_name: null,
    friend_line_user_id: `U-${overrides.id}`,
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

interface NotificationRow {
  id: string;
  application_id: string;
  type: string;
  result: string;
  run_id: string | null;
  sent_friend_id: string | null;
  sent_line_user_id: string | null;
  rendered_content: string | null;
  rendered_message_type: string | null;
  failure_reason: string | null;
  alt_contact_at: string | null;
  created_at: string;
}

function notification(overrides: Partial<NotificationRow> & { id: string }): NotificationRow {
  return {
    application_id: 'app-1',
    type: 'accepted',
    result: 'success',
    run_id: null,
    sent_friend_id: null,
    sent_line_user_id: null,
    rendered_content: null,
    rendered_message_type: null,
    failure_reason: null,
    alt_contact_at: null,
    created_at: '2026-07-29T10:00:00.000+09:00',
    ...overrides,
  };
}

const CLASSES = [
  { cohort: '202610', code: 'A1', weekday_time: '月曜12:00〜13:15', schedule: '10/5', capacity: 4 },
  { cohort: '202610', code: 'C2', weekday_time: '土曜10:30〜11:45', schedule: '10/10', capacity: 4 },
];

const TEMPLATE = {
  id: 'tpl-1',
  name: '当選のご連絡',
  category: 'general',
  message_type: 'text',
  message_content: '{{name}} 様 {{class}} に決まりました。お振込期限 {{deadline}}',
  created_at: '2026-07-01T00:00:00.000+09:00',
  updated_at: '2026-07-01T00:00:00.000+09:00',
};

const state = {
  rows: [] as Row[],
  notifications: [] as NotificationRow[],
  activeRuns: [] as Array<Record<string, unknown>>,
  runNotifications: [] as NotificationRow[],
  latestTest: null as Record<string, unknown> | null,
  savedTests: [] as Record<string, unknown>[],
  claimRunOk: true,
  testRecipients: [{ id: 'friend-test', line_user_id: 'U-test', display_name: '高木' }],
  testRecipientSetting: JSON.stringify(['friend-test']) as string | null,
  pushFailures: new Set<string>(),
  altContactCalls: [] as Record<string, unknown>[],
  altContactResult: { ok: true } as Record<string, unknown>,
  manualResolveCalls: [] as Record<string, unknown>[],
  closeResult: { ok: true } as Record<string, unknown>,
  finalized: [] as Array<{ runId: string; status: string }>,
  /** 宛先ループが push ごとに引き直す定員超過クラス */
  overCapacityClasses: [] as string[],
  template: TEMPLATE as typeof TEMPLATE,
  // ── 決済リンクの送付 (§7) ──
  paymentPurpose: { code: 'juku_tuition', default_amount: 98000, currency: 'jpy' } as Record<
    string,
    unknown
  > | null,
  paymentLinks: new Map<string, Record<string, unknown>>(),
  payments: new Map<string, Record<string, unknown>>(),
  issuedPayments: [] as Array<{ targetId: string; dueAt: string }>,
  canceledPayments: [] as Array<Record<string, unknown>>,
  dueAtUpdates: [] as Array<{ paymentId: string; dueAt: string }>,
};

vi.mock('../services/juku-intake.js', () => ({
  reconcileDuplicates: async () => undefined,
  runJukuIntake: async () => ({ application: { id: 'app-1', integrity_error: null }, failures: [] }),
}));

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    async pushMessage(to: string) {
      if (state.pushFailures.has(to)) throw new Error('LINE API error');
    }
  },
}));

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  const find = (id: string) => state.rows.find((r) => r.id === id) ?? null;
  return {
    ...actual,
    getJukuFormSettingsList: vi.fn(async () => [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
      { form_id: 'form-2', line_account_id: 'acc-1', cohort: '202610', round: 2, is_open: 1 },
    ]),
    getAccountSetting: vi.fn(async (_db: unknown, _accountId: string, key: string) =>
      key === 'test_recipients' ? state.testRecipientSetting : null,
    ),
    getLineAccountById: vi.fn(async () => ({ id: 'acc-1', channel_access_token: 'oa-token' })),
    getTemplateById: vi.fn(async (_db: unknown, id: string) =>
      id === state.template.id ? state.template : null,
    ),
    listJukuClasses: vi.fn(async () => CLASSES),
    listJukuApplications: vi.fn(async (_db: unknown, input: { id?: string }) =>
      state.rows.filter((r) => input.id === undefined || r.id === input.id),
    ),
    getJukuApplicationById: vi.fn(async (_db: unknown, id: string) => find(id)),
    getJukuApplicationWithAnswers: vi.fn(async (_db: unknown, id: string) => find(id)),
    getJukuMaxWaitlistRank: vi.fn(async () => 0),
    listJukuOrphanSubmissions: vi.fn(async () => []),
    listJukuNotificationsForCohort: vi.fn(async () => state.notifications),
    listActiveJukuNotificationRuns: vi.fn(async () => state.activeRuns),
    listJukuNotificationsByRun: vi.fn(async () => state.runNotifications),
    getJukuNotificationRunById: vi.fn(async () => state.activeRuns[0] ?? null),
    finalizeJukuNotificationRun: vi.fn(async (_db: unknown, runId: string, status: string) => {
      state.finalized.push({ runId, status });
      return true;
    }),
    closeJukuNotificationRun: vi.fn(async () => state.closeResult),
    getLatestJukuNotificationTest: vi.fn(async () => state.latestTest),
    saveJukuNotificationTest: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.savedTests.push(input);
      // テスト成功をそのままゲートの根拠にする (test → send の連続を再現する)
      state.latestTest = {
        template_id: input.templateId,
        template_content_hash: input.templateContentHash,
        variables_hash: input.variablesHash,
        targets_hash: input.targetsHash,
      };
    }),
    claimJukuNotificationRun: vi.fn(async (_db: unknown, input: Record<string, unknown>) =>
      state.claimRunOk
        ? {
            ok: true,
            run: {
              id: 'run-1',
              cohort: input.cohort,
              round: input.round,
              type: input.type,
              status: 'running',
              expected_targets: JSON.stringify(input.expectedTargets),
              started_at: '2026-07-29T10:00:00.000+09:00',
              actor_name: '高木',
            },
          }
        : { ok: false, reason: 'running', run: state.activeRuns[0] ?? null },
    ),
    listJukuOverCapacityClasses: vi.fn(async () => state.overCapacityClasses),
    claimJukuNotificationTarget: vi.fn(
      async (_db: unknown, input: { applicationId: string; renderedContent: string }) => {
        const created = notification({
          id: `notif-${input.applicationId}`,
          application_id: input.applicationId,
          result: 'sending',
          run_id: 'run-1',
          rendered_content: input.renderedContent,
          // 宛先は run の expected_targets 由来 (呼び出し側の値は使わない)
          sent_friend_id: `friend-${input.applicationId}`,
          sent_line_user_id: `U-${input.applicationId}`,
        });
        state.runNotifications.push(created);
        return created;
      },
    ),
    isJukuNotificationSendable: vi.fn(async () => true),
    resolveJukuNotification: vi.fn(async (_db: unknown, input: { id: string; result: string }) => {
      const target = state.runNotifications.find((n) => n.id === input.id);
      if (target) target.result = input.result;
      return { applied: true };
    }),
    resolveJukuNotificationManually: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.manualResolveCalls.push(input);
      return { applied: true };
    }),
    recordJukuAltContact: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.altContactCalls.push(input);
      return state.altContactResult;
    }),
    // ── 決済リンクの送付 (§7 の 5 手) ──
    getPaymentPurpose: vi.fn(async () => state.paymentPurpose),
    issuePayment: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      const targetId = input.targetId as string;
      const existing = state.payments.get(`pay-${targetId}`);
      if (existing) return { payment: existing, created: false };
      const payment = {
        id: `pay-${targetId}`,
        purpose: input.purpose,
        target_id: targetId,
        status: 'pending',
        due_at: input.dueAt,
        amount: input.amount,
        stripe_session_id: null,
      };
      state.payments.set(payment.id, payment);
      state.issuedPayments.push({ targetId, dueAt: input.dueAt as string });
      return { payment, created: true };
    }),
    ensurePaymentLink: vi.fn(async (_db: unknown, purpose: string, targetId: string) => {
      const existing = state.paymentLinks.get(targetId);
      if (existing) return existing;
      const link = { token: `tok-${targetId}`, purpose, target_id: targetId, revoked: 0 };
      state.paymentLinks.set(targetId, link);
      return link;
    }),
    getPaymentLinkByTarget: vi.fn(
      async (_db: unknown, _purpose: string, targetId: string) =>
        state.paymentLinks.get(targetId) ?? null,
    ),
    getPaymentById: vi.fn(async (_db: unknown, id: string) => state.payments.get(id) ?? null),
    cancelPaymentIfUndelivered: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.canceledPayments.push(input);
      return true;
    }),
    updatePaymentDueAt: vi.fn(async (_db: unknown, paymentId: string, dueAt: string) => {
      state.dueAtUpdates.push({ paymentId, dueAt });
      return true;
    }),
  };
});

const { juku } = await import('./juku.js');

const dbStub = {
  prepare: (query: string) => ({
    bind: (...binds: unknown[]) => ({
      first: async () =>
        /FROM juku_notifications/.test(query)
          ? state.notifications.find((n) => n.id === binds[0]) ?? null
          : null,
      all: async () => ({
        results: /FROM friends/.test(query) ? state.testRecipients : [],
      }),
      run: async () => ({ meta: { changes: 1 } }),
    }),
  }),
} as unknown as D1Database;

const env = {
  DB: dbStub,
  API_KEY: 'env-key',
  LINE_CHANNEL_ACCESS_TOKEN: 'fallback-token',
} as unknown as Env['Bindings'];

function app(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: '高木', role });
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
  body: Record<string, unknown>,
  role: 'owner' | 'admin' | 'staff' = 'owner',
) {
  return app(role).request(
    path,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    env,
  );
}

/** JSON として壊れた本文・型違いを送るための素の POST */
function sendRaw(path: string, raw: string) {
  return app('owner').request(
    path,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw },
    env,
  );
}

const SEND_BODY = {
  cohort: '202610',
  round: 1,
  type: 'accepted',
  templateId: 'tpl-1',
  variables: { deadline: '2026年8月26日' },
};

beforeEach(() => {
  state.rows = [];
  state.notifications = [];
  state.activeRuns = [];
  state.runNotifications = [];
  state.latestTest = null;
  state.savedTests = [];
  state.claimRunOk = true;
  state.testRecipientSetting = JSON.stringify(['friend-test']);
  state.pushFailures = new Set();
  state.altContactCalls = [];
  state.altContactResult = { ok: true };
  state.manualResolveCalls = [];
  state.closeResult = { ok: true };
  state.finalized = [];
  state.overCapacityClasses = [];
  state.template = TEMPLATE;
  state.paymentPurpose = { code: 'juku_tuition', default_amount: 98000, currency: 'jpy' };
  state.paymentLinks = new Map();
  state.payments = new Map();
  state.issuedPayments = [];
  state.canceledPayments = [];
  state.dueAtUpdates = [];
});

describe('★ エンドポイントの権限', () => {
  test('テスト送信・本送信・クローズ・結果確定・代替連絡は staff では 403 になるべき', async () => {
    const responses = await Promise.all([
      send('/api/juku/notifications/test', SEND_BODY, 'staff'),
      send('/api/juku/notifications/send', SEND_BODY, 'staff'),
      send('/api/juku/notifications/runs/run-1/close', {}, 'staff'),
      send('/api/juku/notifications/notif-1/resolve', { result: 'success' }, 'staff'),
      send('/api/juku/applications/app-1/alt-contact', { type: 'accepted', expectedRev: 'r' }, 'staff'),
    ]);
    expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
  });

  test('サマリーは staff でも読めるべき (§4 の既定 Bearer)', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await get('/api/juku/notifications/summary?cohort=202610', 'staff');
    expect(res.status).toBe(200);
  });
});

describe('GET /api/juku/notifications/summary', () => {
  test('cohort が無ければ 400 になるべき (別期の混在防止)', async () => {
    const res = await get('/api/juku/notifications/summary');
    expect(res.status).toBe(400);
  });

  test('ラウンド未指定なら進行中 (最大) のラウンドを既定にすべき', async () => {
    state.rows = [row({ id: 'app-1' }), row({ id: 'app-2', round: 2 })];
    const res = await get('/api/juku/notifications/summary?cohort=202610');
    const body = await res.json<{ data: { round: number; rounds: number[]; types: Array<{ type: string; targetCount: number }> } }>();

    expect(body.data.round).toBe(2);
    expect(body.data.rounds).toEqual([1, 2]);
    expect(body.data.types.find((t) => t.type === 'accepted')!.targetCount).toBe(1);
  });

  test('対象 − 内訳合計 = 送信できる が成立すべき', async () => {
    state.rows = [
      row({ id: 'app-1' }),
      row({ id: 'app-2', duplicate_kind: 'old' }),
      row({ id: 'app-3', friend_id: null, friend_line_user_id: null }),
      row({ id: 'app-4', friend_is_following: 0 }),
      row({ id: 'app-5' }),
    ];
    state.notifications = [notification({ id: 'n-5', application_id: 'app-5', result: 'success' })];

    const res = await get('/api/juku/notifications/summary?cohort=202610&round=1');
    const body = await res.json<{
      data: { types: Array<{ type: string; targetCount: number; sendableCount: number; counts: Record<string, number> }> };
    }>();
    const accepted = body.data.types.find((t) => t.type === 'accepted')!;
    const excluded = Object.values(accepted.counts).reduce((sum, n) => sum + n, 0);

    expect(accepted.targetCount).toBe(5);
    expect(accepted.sendableCount).toBe(1);
    expect(excluded + accepted.sendableCount).toBe(accepted.targetCount);
  });

  test('未解消 run は完了評価を通し、未確定の宛先を導線として返すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.activeRuns = [
      {
        id: 'run-1',
        cohort: '202610',
        round: 1,
        type: 'accepted',
        status: 'running',
        expected_targets: JSON.stringify([{ applicationId: 'app-1' }]),
        started_at: '2026-07-29T10:00:00.000+09:00',
        actor_name: '高木',
      },
    ];
    state.runNotifications = [
      notification({ id: 'n-1', application_id: 'app-1', result: 'sending', run_id: 'run-1' }),
    ];

    const res = await get('/api/juku/notifications/summary?cohort=202610&round=1');
    const body = await res.json<{
      data: { types: Array<{ type: string; activeRun: { unresolved: Array<{ notificationId: string }> } | null }> };
    }>();
    const accepted = body.data.types.find((t) => t.type === 'accepted')!;

    expect(state.finalized).toEqual([]);
    expect(accepted.activeRun?.unresolved.map((u) => u.notificationId)).toEqual(['n-1']);
  });

  test('expected_targets が全員確定した run は summary 取得時に確定させるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.activeRuns = [
      {
        id: 'run-1',
        cohort: '202610',
        round: 1,
        type: 'accepted',
        status: 'running',
        expected_targets: JSON.stringify([{ applicationId: 'app-1' }]),
        started_at: '2026-07-29T10:00:00.000+09:00',
        actor_name: '高木',
      },
    ];
    state.runNotifications = [
      notification({ id: 'n-1', application_id: 'app-1', result: 'success', run_id: 'run-1' }),
    ];

    await get('/api/juku/notifications/summary?cohort=202610&round=1');
    expect(state.finalized).toEqual([{ runId: 'run-1', status: 'done' }]);
  });
});

describe('POST /api/juku/notifications/test', () => {
  test('テスト送信先が未設定なら 400 で理由を返すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.testRecipientSetting = null;

    const res = await send('/api/juku/notifications/test', SEND_BODY);
    const body = await res.json<{ code: string }>();
    expect(res.status).toBe(400);
    expect(body.code).toBe('no_test_recipients');
  });

  test('差し込み変数が未入力なら 400 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/test', { ...SEND_BODY, variables: {} });
    const body = await res.json<{ code: string; data: { missing: string[] } }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('variables_missing');
    expect(body.data.missing).toEqual(['deadline']);
  });

  test('空白だけの差し込み変数は未入力として 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/test', {
      ...SEND_BODY,
      variables: { deadline: '   ' },
    });
    const body = await res.json<{ code: string; data: { missing: string[] } }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('variables_missing');
    expect(body.data.missing).toEqual(['deadline']);
    expect(state.savedTests.length).toBe(0);
  });

  test('画像テンプレートは text 化せず 400 で拒否すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.template = {
      ...TEMPLATE,
      message_type: 'image',
      message_content: '{"originalContentUrl":"https://x/a.png"}',
    };

    const res = await send('/api/juku/notifications/test', { ...SEND_BODY, variables: {} });
    const body = await res.json<{ code: string }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('unsupported_template_type');
  });

  test('JSON が壊れた Flex テンプレートは 400 で拒否すべき (生文字列で送らない)', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.template = { ...TEMPLATE, message_type: 'flex', message_content: '{"type":"bubble",' };

    const res = await send('/api/juku/notifications/test', { ...SEND_BODY, variables: {} });
    const body = await res.json<{ code: string }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('invalid_flex');
  });

  test('繰り上げ当選の文面に期限の変数があれば 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'promoted' })];

    const res = await send('/api/juku/notifications/test', {
      ...SEND_BODY,
      type: 'promoted',
      variables: { deadline: '2026年8月26日' },
    });
    const body = await res.json<{ code: string; data: { forbidden: string[] } }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('forbidden_variable');
    expect(body.data.forbidden).toEqual(['deadline']);
  });

  test('全宛先に届いたテストだけがゲートを開けるべき (sent ≥ 1 かつ failed = 0)', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.testRecipients = [
      { id: 'friend-test', line_user_id: 'U-test', display_name: '高木' },
      { id: 'friend-test2', line_user_id: 'U-test2', display_name: '横山' },
    ];
    state.pushFailures = new Set(['U-test2']);

    const res = await send('/api/juku/notifications/test', SEND_BODY);
    const body = await res.json<{ data: { sent: number; failed: number; testPassed: boolean } }>();

    expect(body.data).toMatchObject({ sent: 1, failed: 1, testPassed: false });
    expect(state.savedTests.length).toBe(0);

    state.pushFailures = new Set();
    state.testRecipients = [{ id: 'friend-test', line_user_id: 'U-test', display_name: '高木' }];
    const ok = await send('/api/juku/notifications/test', SEND_BODY);
    const okBody = await ok.json<{ data: { testPassed: boolean } }>();
    expect(okBody.data.testPassed).toBe(true);
    expect(state.savedTests.length).toBe(1);
  });
});

describe('入力の検証 (500 ではなく 400 に落とす)', () => {
  test('JSON として壊れた本文は 400 にすべき', async () => {
    const responses = await Promise.all([
      sendRaw('/api/juku/notifications/test', '{"cohort":'),
      sendRaw('/api/juku/notifications/send', 'not json'),
      sendRaw('/api/juku/notifications/notif-1/resolve', '{'),
      sendRaw('/api/juku/applications/app-1/alt-contact', '[]'),
    ]);
    expect(responses.map((r) => r.status)).toEqual([400, 400, 400, 400]);
  });

  test('cohort に数値を渡されても 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/test', { ...SEND_BODY, cohort: 202610 });
    const body = await res.json<{ error: string }>();

    expect(res.status).toBe(400);
    expect(body.error).toContain('cohort');
  });

  test('templateId に数値を渡されても 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/send', { ...SEND_BODY, templateId: 1 });
    expect(res.status).toBe(400);
  });

  test('round に数値でない値を渡されても 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/test', { ...SEND_BODY, round: 'first' });
    expect(res.status).toBe(400);
  });

  test('差し込み変数に文字列以外が混ざっていたら 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/test', {
      ...SEND_BODY,
      variables: { deadline: { at: '8/26' } },
    });
    expect(res.status).toBe(400);
  });

  test('expectedRev に文字列以外を渡されても 400 にすべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/applications/app-1/alt-contact', {
      type: 'accepted',
      expectedRev: 123,
    });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/juku/notifications/send — サーバー側ゲート', () => {
  test('テスト未実施なら 409 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{ code: string; data: { mismatch: string[] } }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('test_required');
    expect(body.data.mismatch).toEqual(['untested']);
  });

  test('テストの後で対象が変わったら 409 でやり直させるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    await send('/api/juku/notifications/test', SEND_BODY);

    // 配席が変われば targets_hash が変わる (テスト済みと異なる文面・宛先を送らない)
    state.rows = [row({ id: 'app-1', class_code: 'C2' })];
    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{ code: string; data: { mismatch: string[] } }>();

    expect(res.status).toBe(409);
    expect(body.data.mismatch).toEqual(['targets']);
  });

  test('テストの後で差し込み変数を変えたら 409 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    await send('/api/juku/notifications/test', SEND_BODY);

    const res = await send('/api/juku/notifications/send', {
      ...SEND_BODY,
      variables: { deadline: '2026年9月1日' },
    });
    const body = await res.json<{ data: { mismatch: string[] } }>();
    expect(res.status).toBe(409);
    expect(body.data.mismatch).toEqual(['variables']);
  });

  test('当選系は期内に定員超過があれば 409 で送信をブロックすべき', async () => {
    state.rows = [
      row({ id: 'app-1' }),
      ...['a', 'b', 'c', 'd', 'e'].map((s) =>
        row({ id: `over-${s}`, class_code: 'C2', status: 'confirmed' }),
      ),
    ];
    await send('/api/juku/notifications/test', SEND_BODY);

    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{ code: string; data: { overCapacityClasses: string[] } }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('capacity_over');
    expect(body.data.overCapacityClasses).toEqual(['C2']);
  });

  test('未解消の run があれば 409 で未確定宛先の導線を返すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    await send('/api/juku/notifications/test', SEND_BODY);

    state.claimRunOk = false;
    state.activeRuns = [
      {
        id: 'run-old',
        cohort: '202610',
        round: 1,
        type: 'accepted',
        status: 'running',
        expected_targets: JSON.stringify([{ applicationId: 'app-1' }]),
        started_at: '2026-07-29T09:00:00.000+09:00',
        actor_name: '高木',
      },
    ];
    state.runNotifications = [
      notification({ id: 'n-old', application_id: 'app-1', result: 'unknown', run_id: 'run-old' }),
    ];

    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{ code: string; data: { unresolved: Array<{ notificationId: string }> } }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('run_running');
    expect(body.data.unresolved.map((u) => u.notificationId)).toEqual(['n-old']);
  });

  test('ゲートを通れば送信できる宛先だけに送り run を確定させるべき', async () => {
    state.rows = [
      row({ id: 'app-1' }),
      row({ id: 'app-2', friend_is_following: 0 }),
      row({ id: 'app-3', status: 'rejected' }),
    ];
    await send('/api/juku/notifications/test', SEND_BODY);

    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{
      data: { runId: string; runStatus: string; counts: Record<string, number>; outcomes: Array<{ applicationId: string }> };
    }>();

    expect(res.status).toBe(200);
    expect(body.data.outcomes.map((o) => o.applicationId)).toEqual(['app-1']);
    expect(body.data.counts.success).toBe(1);
    expect(body.data.runStatus).toBe('done');
  });

  test('送信中に定員超過を検知したら打ち切って run を failed 確定すべき', async () => {
    state.rows = [row({ id: 'app-1' }), row({ id: 'app-2' })];
    await send('/api/juku/notifications/test', SEND_BODY);
    // 送信開始後に別タブで配席が超過した状況 (ループが push ごとに引き直す)
    state.overCapacityClasses = ['C2'];

    const res = await send('/api/juku/notifications/send', SEND_BODY);
    const body = await res.json<{
      data: { runStatus: string; abortedByCapacity: string[]; outcomes: unknown[] };
    }>();

    expect(res.status).toBe(200);
    expect(body.data.abortedByCapacity).toEqual(['C2']);
    expect(body.data.outcomes).toEqual([]);
    expect(body.data.runStatus).toBe('failed');
    expect(state.finalized).toContainEqual({ runId: 'run-1', status: 'failed' });
  });
});

describe('POST /api/juku/notifications/:id/resolve', () => {
  test("result は 'success' / 'failed' 以外を拒否すべき", async () => {
    const res = await send('/api/juku/notifications/notif-1/resolve', { result: 'unknown' });
    expect(res.status).toBe(400);
  });

  test('結果が確定済みの通知は 409 になるべき', async () => {
    state.notifications = [notification({ id: 'notif-1', result: 'success' })];
    const res = await send('/api/juku/notifications/notif-1/resolve', { result: 'failed' });
    const body = await res.json<{ code: string }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('already_resolved');
  });

  test('成功として記録するときは送信時のスナップショットで messages_log を復元すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.notifications = [
      notification({
        id: 'notif-1',
        application_id: 'app-1',
        result: 'unknown',
        sent_friend_id: 'friend-app-1',
        rendered_content: '応募者 app-1 様',
        rendered_message_type: 'text',
      }),
    ];

    const res = await send('/api/juku/notifications/notif-1/resolve', { result: 'success' });
    expect(res.status).toBe(200);
    expect(state.manualResolveCalls[0]).toMatchObject({
      result: 'success',
      messagesLog: {
        friendId: 'friend-app-1',
        lineAccountId: 'acc-1',
        messageType: 'text',
        content: '応募者 app-1 様',
      },
    });
  });

  test('失敗として記録するときは messages_log を書かないべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.notifications = [
      notification({
        id: 'notif-1',
        application_id: 'app-1',
        result: 'unknown',
        sent_friend_id: 'friend-app-1',
        rendered_content: '応募者 app-1 様',
      }),
    ];

    await send('/api/juku/notifications/notif-1/resolve', { result: 'failed' });
    expect(state.manualResolveCalls[0].messagesLog).toBeNull();
  });
});

describe('POST /api/juku/applications/:id/alt-contact', () => {
  test('通知種別が不正なら 400 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/applications/app-1/alt-contact', {
      type: 'unknown',
      expectedRev: 'rev-app-1',
    });
    expect(res.status).toBe(400);
  });

  test('expectedRev が無ければ 400 になるべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await send('/api/juku/applications/app-1/alt-contact', { type: 'accepted' });
    expect(res.status).toBe(400);
  });

  test('繰り上げ当選の記録では 48h 期限を渡すべき (spec §7.4.1 T8)', async () => {
    state.rows = [row({ id: 'app-1', status: 'promoted' })];
    const res = await send('/api/juku/applications/app-1/alt-contact', {
      type: 'promoted',
      expectedRev: 'rev-app-1',
    });

    expect(res.status).toBe(200);
    expect(state.altContactCalls[0].promotionDeadline).not.toBeNull();
  });

  test('当選以外の種別では期限を開始しないべき', async () => {
    state.rows = [row({ id: 'app-1', status: 'rejected' })];
    await send('/api/juku/applications/app-1/alt-contact', {
      type: 'rejected',
      expectedRev: 'rev-app-1',
    });
    expect(state.altContactCalls[0].promotionDeadline).toBeNull();
  });

  test('種別の対象状態でない応募への記録は 400 で拒否すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.altContactResult = { ok: false, reason: 'status_mismatch', currentStatus: 'accepted' };

    const res = await send('/api/juku/applications/app-1/alt-contact', {
      type: 'rejected',
      expectedRev: 'rev-app-1',
    });
    const body = await res.json<{ code: string; data: { currentStatus: string } }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('status_mismatch');
    expect(body.data.currentStatus).toBe('accepted');
    // 種別に対応する対象状態をサーバーが決める (呼び出し側の申告を信じない)
    expect(state.altContactCalls[0].requiredStatus).toBe('rejected');
  });

  test('既に送信済みなら 409 で記録を拒否すべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    state.altContactResult = {
      ok: false,
      reason: 'already_recorded',
      current: { id: 'notif-1', result: 'success' },
    };

    const res = await send('/api/juku/applications/app-1/alt-contact', {
      type: 'accepted',
      expectedRev: 'rev-app-1',
    });
    const body = await res.json<{ code: string }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('already_recorded');
  });
});

describe('POST /api/juku/notifications/runs/:id/close', () => {
  test('未確定の宛先が残っていれば 409 で解消導線を返すべき', async () => {
    state.activeRuns = [{ id: 'run-1', status: 'running' }];
    state.closeResult = {
      ok: false,
      reason: 'unresolved_targets',
      unresolved: [{ id: 'n-1', application_id: 'app-1', result: 'sending' }],
    };

    const res = await send('/api/juku/notifications/runs/run-1/close', {});
    const body = await res.json<{ code: string; data: { unresolved: Array<{ notificationId: string }> } }>();

    expect(res.status).toBe(409);
    expect(body.code).toBe('unresolved_targets');
    expect(body.data.unresolved[0].notificationId).toBe('n-1');
  });

  test('未確定が無ければクローズできるべき', async () => {
    state.activeRuns = [{ id: 'run-1', status: 'running' }];
    const res = await send('/api/juku/notifications/runs/run-1/close', {});
    expect(res.status).toBe(200);
  });
});

describe('POST /api/juku/notifications/send — 決済リンクの送付 (§7)', () => {
  const PAYMENT_TEMPLATE = {
    ...TEMPLATE,
    message_content: '{{name}} 様 お支払いはこちら {{payment_url}}',
  };

  const PAYMENT_BODY = {
    cohort: '202610',
    round: 1,
    type: 'accepted',
    templateId: 'tpl-1',
    variables: {},
    paymentDueAt: '2026-08-26',
  };

  /** 3 hash ゲートを開けてから本送信する (テスト → 送信の連続を再現する) */
  async function testThenSend(body: Record<string, unknown>) {
    await send('/api/juku/notifications/test', body);
    return send('/api/juku/notifications/send', body);
  }

  test('落選の文面で payment_url を使ったら 400 で落とすべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1', status: 'rejected' })];

    const res = await send('/api/juku/notifications/send', {
      ...PAYMENT_BODY,
      type: 'rejected',
    });
    const body = await res.json<{ code: string; data: { restricted: string[] } }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('restricted_variable');
    expect(body.data.restricted).toEqual(['payment_url']);
  });

  test('決済リンクを含む当選通知は入金期限が無ければ 400 になるべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await send('/api/juku/notifications/send', {
      ...PAYMENT_BODY,
      paymentDueAt: undefined,
    });
    const body = await res.json<{ code: string }>();

    expect(res.status).toBe(400);
    expect(body.code).toBe('payment_due_at_required');
    expect(state.issuedPayments).toEqual([]);
  });

  test('入金期限の形式が不正なら 400 になるべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await send('/api/juku/notifications/send', {
      ...PAYMENT_BODY,
      paymentDueAt: '八月二十六日',
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ code: string }>()).code).toBe('payment_due_at_invalid');
  });

  test('入金期限が過去日ならルート冒頭で 400・宛先ごとの failure にしないべき (P2)', async () => {
    // 年の打ち間違えで期の全当選者に「発行した瞬間に失効するリンク」を配る事故を、
    // 送信を始める前に止める (宛先ループに入って全件 failed にしない)
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await send('/api/juku/notifications/send', {
      ...PAYMENT_BODY,
      paymentDueAt: '2020-01-01',
    });
    expect(res.status).toBe(400);
    expect((await res.json<{ code: string }>()).code).toBe('payment_due_at_past');
    expect(state.issuedPayments).toEqual([]);
  });

  test('決済リンクを使わない文面なら入金期限は要らないべき', async () => {
    state.rows = [row({ id: 'app-1' })];
    const res = await testThenSend(SEND_BODY);

    expect(res.status).toBe(200);
    expect(state.issuedPayments).toEqual([]);
  });

  test('宛先ごとに発行し、実 URL 入りの本文を保存して送るべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await testThenSend(PAYMENT_BODY);
    const body = await res.json<{ data: { counts: Record<string, number> } }>();

    expect(res.status).toBe(200);
    expect(body.data.counts.success).toBe(1);
    // 暦日の入金期限は当日 23:59:59 JST まで開けておく (§6-1)
    expect(state.issuedPayments).toEqual([
      { targetId: 'app-1', dueAt: '2026-08-26T23:59:59.000+09:00' },
    ]);
    expect(state.runNotifications[0].rendered_content).toBe(
      '応募者 app-1 様 お支払いはこちら http://localhost/pay/tok-app-1',
    );
    expect(state.canceledPayments).toEqual([]);
  });

  test('手入力変数で payment_url を上書きできないべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await testThenSend({
      ...PAYMENT_BODY,
      variables: { payment_url: 'https://evil.example/pay' },
    });

    expect(res.status).toBe(200);
    expect(state.runNotifications[0].rendered_content).toContain('/pay/tok-app-1');
    expect(state.runNotifications[0].rendered_content).not.toContain('evil.example');
  });

  test('繰り上げは期限指定なしで発行し、送信後に実期限へ寄せるべき', async () => {
    state.template = { ...PAYMENT_TEMPLATE, message_content: '{{name}} 様 {{payment_url}}' };
    state.rows = [row({ id: 'app-1', status: 'promoted' })];

    const res = await testThenSend({
      cohort: '202610',
      round: 1,
      type: 'promoted',
      templateId: 'tpl-1',
      variables: {},
    });

    expect(res.status).toBe(200);
    // 発行時は入金期限の指定なしで +48h の暫定値が入り、送信成功後に寄せ直す。
    // 「通知行に刻んだ期限と同一文字列であること」は juku-notifier の単体側で見る
    expect(state.issuedPayments.length).toBe(1);
    expect(state.dueAtUpdates).toEqual([
      { paymentId: 'pay-app-1', dueAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\+09:00$/) },
    ]);
  });

  test('無効化されたリンクの宛先には送らず failed で確定すべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];
    state.paymentLinks.set('app-1', {
      token: 'tok-app-1',
      purpose: 'juku_tuition',
      target_id: 'app-1',
      revoked: 1,
    });

    const res = await testThenSend(PAYMENT_BODY);
    const body = await res.json<{ data: { counts: Record<string, number> } }>();

    expect(res.status).toBe(200);
    expect(body.data.counts.failed).toBe(1);
    expect(state.issuedPayments).toEqual([]);
    // run は閉じられる — 通知行を作らないと expected_targets が埋まらず running が残る
    expect(state.runNotifications.length).toBe(1);
    expect(state.runNotifications[0].result).toBe('failed');
  });

  test('決済商品マスタが未設定なら発行せず failed で確定すべき', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];
    state.paymentPurpose = null;

    const res = await testThenSend(PAYMENT_BODY);
    const body = await res.json<{ data: { counts: Record<string, number> } }>();

    expect(res.status).toBe(200);
    expect(body.data.counts.failed).toBe(1);
    expect(state.issuedPayments).toEqual([]);
  });

  test('テスト送信では決済を発行しないべき (判断 #9)', async () => {
    state.template = PAYMENT_TEMPLATE;
    state.rows = [row({ id: 'app-1' })];

    const res = await send('/api/juku/notifications/test', PAYMENT_BODY);

    expect(res.status).toBe(200);
    expect(state.issuedPayments).toEqual([]);
    expect(state.paymentLinks.size).toBe(0);
  });
});
