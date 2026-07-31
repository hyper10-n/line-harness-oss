import { describe, expect, test, beforeEach, vi } from 'vitest';

// =============================================================================
// 発行 API (§6-1) と /api/pay/session (§6-3) の HTTP 層の検証。
//
// Session 発行 (§6-2) の状態機械そのものは services/payment-session.test.ts が
// 見ているので、ここで見るのは HTTP 層の判断だけ:
//   - ⓪本人性検証 → ①リンク解決 → ④一致検証 → ②③開示 → ⑤期限切れ → ⑤'friend 整合
//     → ⑥Session 委譲、の順序と「状態を開示する前に必ず本人確認を通す」規律
//   - 発行 API のガード (status / duplicate / 未紐づけ)
// =============================================================================

const NOW = '2026-08-20T10:00:00.000+09:00';

interface ApplicationStub {
  id: string;
  line_account_id: string;
  friend_id: string | null;
  status: string;
  duplicate_kind: string | null;
  duplicate_cleared: number;
}

interface LinkStub {
  token: string;
  purpose: string;
  target_id: string;
  revoked: number;
}

interface LivePaymentStub {
  id: string;
  purpose: string;
  target_id: string;
  friend_id: string | null;
  status: 'pending' | 'paid';
  due_at: string;
}

const state = {
  applications: new Map<string, ApplicationStub>(),
  friends: new Map<string, { id: string; line_user_id: string }>(),
  links: new Map<string, LinkStub>(),
  livePayments: new Map<string, LivePaymentStub>(), // key: `${purpose}:${targetId}`
  purposes: new Map<string, { code: string; name: string; default_amount: number; currency: string }>([
    ['juku_tuition', { code: 'juku_tuition', name: '志望校選び塾 受講料', default_amount: 98000, currency: 'jpy' }],
  ]),

  callerLineUserId: null as string | null,
  callerVerifyThrows: false,
  callerVerifyUnavailable: false,
  sessionOutcome: { kind: 'redirect', url: 'https://checkout.stripe.com/cs_1' } as
    | { kind: 'redirect'; url: string }
    | { kind: 'message'; code: string },

  openCalls: [] as string[],
  expireCalls: [] as string[],
  integrityCalls: [] as Array<{ paymentId: string; message: string }>,
  issueCalls: [] as Array<Record<string, unknown>>,
};

/** 既存 live 行を PaymentRow 形に膨らませるための既定値 */
function basePaymentRow(input: Record<string, unknown>) {
  return {
    line_account_id: input.lineAccountId,
    amount: input.amount,
    currency: input.currency,
    stripe_session_id: null,
    stripe_session_url: null,
    session_expires_at: null,
    session_seq: 0,
    session_claimed_at: null,
    session_request: null,
    session_request_seq: null,
    stripe_payment_intent: null,
    stripe_charge_id: null,
    livemode: null,
    paid_at: null,
    refunded_at: null,
    refunded_amount: null,
    session_checked_at: null,
    expired_at: null,
    canceled_at: null,
    effects_status: 'pending',
    effects_claimed_at: null,
    effects_attempts: 0,
    effects_error: null,
    integrity_error: null,
    cv_fired_at: null,
    rev: 'rev-1',
    created_at: NOW,
    updated_at: NOW,
  };
}

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    jstNow: () => NOW,
    getJukuApplicationById: vi.fn(async (_db: unknown, id: string) => state.applications.get(id) ?? null),
    getFriendById: vi.fn(async (_db: unknown, id: string) => state.friends.get(id) ?? null),
    getPaymentLinkByToken: vi.fn(async (_db: unknown, token: string) => state.links.get(token) ?? null),
    getLivePaymentByTarget: vi.fn(async (_db: unknown, purpose: string, targetId: string) => {
      return state.livePayments.get(`${purpose}:${targetId}`) ?? null;
    }),
    getPaymentPurpose: vi.fn(async (_db: unknown, code: string) => state.purposes.get(code) ?? null),
    recordPaymentLinkOpen: vi.fn(async (_db: unknown, token: string) => {
      state.openCalls.push(token);
    }),
    expirePayment: vi.fn(async (_db: unknown, paymentId: string) => {
      state.expireCalls.push(paymentId);
      return true;
    }),
    recordPaymentIntegrityError: vi.fn(async (_db: unknown, paymentId: string, message: string) => {
      state.integrityCalls.push({ paymentId, message });
    }),
    issuePayment: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.issueCalls.push(input);
      // **既存 live 行があればそれをそのまま返す** (部分 UNIQUE による二重発行防止)。
      // 実装の契約どおりに振る舞わせないと、「明示指定の期限が黙って捨てられる」
      // 経路 (P1-RT3) がテストから見えなくなる
      const existing = state.livePayments.get(`${input.purpose}:${input.targetId}`);
      if (existing) {
        return {
          payment: { ...basePaymentRow(input), ...existing },
          created: false,
        };
      }
      return {
        payment: {
          id: 'pay-new',
          purpose: input.purpose,
          target_id: input.targetId,
          line_account_id: input.lineAccountId,
          friend_id: input.friendId,
          amount: input.amount,
          currency: input.currency,
          status: 'pending',
          due_at: input.dueAt,
          stripe_session_id: null,
          stripe_session_url: null,
          session_expires_at: null,
          session_seq: 0,
          session_claimed_at: null,
          session_request: null,
          session_request_seq: null,
          stripe_payment_intent: null,
          stripe_charge_id: null,
          livemode: null,
          paid_at: null,
          refunded_at: null,
          refunded_amount: null,
          session_checked_at: null,
          expired_at: null,
          canceled_at: null,
          effects_status: 'pending',
          effects_claimed_at: null,
          effects_attempts: 0,
          effects_error: null,
          integrity_error: null,
          rev: 'rev-1',
          created_at: NOW,
          updated_at: NOW,
        },
        created: true,
      };
    }),
    ensurePaymentLink: vi.fn(async (_db: unknown, purpose: string, targetId: string) => ({
      token: 'tok-new',
      purpose,
      target_id: targetId,
      revoked: 0,
      open_count: 0,
      last_open_at: null,
      created_at: NOW,
    })),
  };
});

vi.mock('../services/liff-auth.js', () => ({
  verifyCallerLineUserIdDetailed: vi.fn(async () => {
    if (state.callerVerifyThrows) throw new Error('LINE API down');
    if (state.callerVerifyUnavailable) return { status: 'unavailable' };
    return state.callerLineUserId
      ? { status: 'verified', lineUserId: state.callerLineUserId }
      : { status: 'unverified' };
  }),
}));

vi.mock('../services/stripe-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/stripe-client.js')>();
  return { ...actual, resolveStripeClient: vi.fn(() => ({}) as never) };
});

vi.mock('../services/payment-session.js', () => ({
  issuePaymentSession: vi.fn(async (_db: unknown, _client: unknown, input: Record<string, unknown>) => {
    state.issueCalls.push(input);
    return state.sessionOutcome;
  }),
}));

const { payments } = await import('./payments.js');
const { normalizeDueAt } = await import('../services/payment-issue.js');

function baseEnv(overrides: Record<string, unknown> = {}) {
  return {
    DB: {} as D1Database,
    WORKER_URL: 'https://worker.example',
    PAY_LIFF_ID: 'liff-pay-1',
    STRIPE_SECRET_KEY: 'sk_test_1',
    ...overrides,
  };
}

beforeEach(() => {
  state.applications.clear();
  state.friends.clear();
  state.links.clear();
  state.livePayments.clear();
  state.callerLineUserId = 'U_owner';
  state.callerVerifyThrows = false;
  state.callerVerifyUnavailable = false;
  state.sessionOutcome = { kind: 'redirect', url: 'https://checkout.stripe.com/cs_1' };
  state.openCalls = [];
  state.expireCalls = [];
  state.integrityCalls = [];
  state.issueCalls = [];
});

function seedScenario(overrides: {
  application?: Partial<ApplicationStub>;
  friend?: { id: string; line_user_id: string };
  link?: Partial<LinkStub>;
  live?: Partial<LivePaymentStub> | null;
} = {}) {
  const friend = overrides.friend ?? { id: 'friend-1', line_user_id: 'U_owner' };
  state.friends.set(friend.id, friend);

  const application: ApplicationStub = {
    id: 'app-1',
    line_account_id: 'line-account-1',
    friend_id: friend.id,
    status: 'accepted',
    duplicate_kind: null,
    duplicate_cleared: 0,
    ...overrides.application,
  };
  state.applications.set(application.id, application);

  const link: LinkStub = { token: 'tok-1', purpose: 'juku_tuition', target_id: application.id, revoked: 0, ...overrides.link };
  state.links.set(link.token, link);

  if (overrides.live !== null) {
    const live: LivePaymentStub = {
      id: 'pay-1',
      purpose: 'juku_tuition',
      target_id: application.id,
      friend_id: friend.id,
      status: 'pending',
      due_at: '2026-08-26T23:59:59.000+09:00',
      ...overrides.live,
    };
    state.livePayments.set(`${live.purpose}:${live.target_id}`, live);
  }

  return { application, friend, link };
}

async function postPaySession(token: string | undefined, env: Record<string, unknown> = baseEnv()) {
  return payments.request(
    '/api/pay/session',
    { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer id-token' }, body: JSON.stringify({ token }) },
    env,
  );
}

describe('POST /api/pay/session — ⓪ 本人性検証', () => {
  test('トークンが無効 (unverified) なら開き直しへ誘導すべき', async () => {
    // 同じトークンでの再試行は必ず失敗する。開き直せば LIFF が新しい ID トークンを
    // 発行して復帰できるので、「時間をおいて再試行」ではなく開き直しを案内する
    seedScenario();
    state.callerLineUserId = null;

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.message).toContain('セッションの有効期限');
    expect(body.data.message).not.toContain('確認中にエラー');
  });

  test('LINE API 障害 (unavailable) も検証一時エラーに写像すべき', async () => {
    seedScenario();
    state.callerVerifyUnavailable = true;

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.message).toContain('確認中にエラー');
  });

  test('検証が例外を投げても検証一時エラーに写像すべき (500 にしない)', async () => {
    seedScenario();
    state.callerVerifyThrows = true;

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.message).toContain('確認中にエラー');
  });

  test('検証を通らなかった要求は状態を開示せず open_count も進めないべき', async () => {
    // 支払済みの決済がある応募に、無効トークンでアクセスしても「支払済み」を
    // 漏らさない (⓪ を最初に置く意味)
    seedScenario({ live: { status: 'paid' } });
    state.callerLineUserId = null;

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('セッションの有効期限');
    expect(state.openCalls).toEqual([]);
  });
});

describe('POST /api/pay/session — ①④ リンク解決と一致検証', () => {
  test('存在しない token は状態を開示せず「利用不可」を返すべき', async () => {
    seedScenario();

    const res = await postPaySession('does-not-exist');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('現在ご利用いただけません');
    expect(state.openCalls).toEqual([]);
  });

  test('本人と応募の line_user_id が不一致なら「ご本人専用」を返し、open_count を進めないべき', async () => {
    seedScenario();
    state.callerLineUserId = 'U_someone_else';

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('ご本人専用');
    expect(state.openCalls).toEqual([]);
  });

  test('応募の friend が NULL (紐づけ解除済み) なら状態を開示せず「利用不可」を返すべき', async () => {
    seedScenario({ application: { friend_id: null } });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('現在ご利用いただけません');
  });

  test('一致すれば open_count を進めるべき', async () => {
    seedScenario();

    await postPaySession('tok-1');

    expect(state.openCalls).toEqual(['tok-1']);
  });
});

describe('POST /api/pay/session — ②③ 状態開示 (一致検証通過後)', () => {
  test('revoked なリンクは「無効化」を返すべき', async () => {
    seedScenario({ link: { revoked: 1 } });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('無効化');
  });

  test('live 行が無ければ「受付終了」を返すべき', async () => {
    seedScenario({ live: null });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('受付は終了');
  });

  test('live 行が paid なら「支払済み」を返すべき', async () => {
    seedScenario({ live: { status: 'paid' } });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('すでにお支払い');
  });
});

describe('POST /api/pay/session — ⑤⑤\' due_at と friend 整合', () => {
  test('due_at 超過は cron を待たず即時 expired 化して「期限切れ」を返すべき', async () => {
    seedScenario({ live: { due_at: '2026-08-01T00:00:00.000+09:00' } });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(state.expireCalls).toEqual(['pay-1']);
    expect(body.data.message).toContain('期限が過ぎ');
  });

  test('決済行の friend_id と応募の現在の friend_id が不一致なら integrity 記録して「利用不可」を返すべき', async () => {
    // 決済発行後に friend が別人へ付け替えられたケース: live.friend_id は旧 friend のまま
    seedScenario({ friend: { id: 'friend-new', line_user_id: 'U_owner' }, live: { friend_id: 'friend-old' } });

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(state.integrityCalls[0].message).toContain('friend_id');
    expect(body.data.message).toContain('現在ご利用いただけません');
  });
});

describe('POST /api/pay/session — ⑥ Session 委譲', () => {
  test('issuePaymentSession が redirect を返したらそのまま転送すべき', async () => {
    seedScenario();
    state.sessionOutcome = { kind: 'redirect', url: 'https://checkout.stripe.com/cs_1' };

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.redirect).toBe('https://checkout.stripe.com/cs_1');
  });

  test('issuePaymentSession が message を返したら対応する文言に写像すべき', async () => {
    seedScenario();
    state.sessionOutcome = { kind: 'message', code: 'busy' };

    const res = await postPaySession('tok-1');
    const body = (await res.json()) as any;

    expect(body.data.message).toContain('混み合って');
  });

  test('success_url / cancel_url に liffId と done/canceled パラメータを含めるべき', async () => {
    seedScenario();

    await postPaySession('tok-1');

    const call = state.issueCalls.at(-1) as { successUrl: string; cancelUrl: string };
    expect(call.successUrl).toContain('liffId=liff-pay-1');
    expect(call.successUrl).toContain('done=1');
    expect(call.cancelUrl).toContain('canceled=1');
  });

  test('PAY_LIFF_ID 未設定なら 503 を返すべき', async () => {
    seedScenario();

    const res = await postPaySession('tok-1', baseEnv({ PAY_LIFF_ID: undefined }));

    expect(res.status).toBe(503);
  });

  test('token 未指定は 400 を返すべき', async () => {
    const res = await postPaySession(undefined);
    expect(res.status).toBe(400);
  });
});

describe('POST /api/juku/payments — 発行ガード (§6-1)', () => {
  async function postIssue(body: Record<string, unknown>, staffRole: 'owner' | 'admin' | 'staff' = 'owner') {
    // requireRole は c.get('staff') を見る。authMiddleware 自体は別テストで担保済み
    // なので、ここでは juku-board-routes.test.ts と同じ型紙で staff を注入する
    const { Hono } = await import('hono');
    const app = new Hono<import('../index.js').Env>();
    app.use('*', async (c, next) => {
      c.set('staff', { id: 'staff-1', name: 'テスト職員', role: staffRole });
      await next();
    });
    app.route('/', payments);
    return app.request(
      '/api/juku/payments',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      baseEnv(),
    );
  }

  test('accepted/promoted/confirmed 以外の応募には発行しないべき', async () => {
    seedScenario({ application: { status: 'rejected' } });

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-26' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(409);
    expect(body.code).toBe('not_payable');
  });

  test('重複マークされた応募には発行しないべき', async () => {
    seedScenario({ application: { duplicate_kind: 'new', duplicate_cleared: 0 } });

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-26' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(409);
    expect(body.code).toBe('duplicate');
  });

  test('過去日の期限では発行しないべき (P1-RT3)', async () => {
    // 当選通知で年を打ち間違えると、期の全当選者へ「発行した瞬間に失効している
    // ¥98,000 のリンク」を push することになる
    seedScenario({});

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2020-01-01' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(400);
    expect(body.code).toBe('due_at_past');
  });

  test('既存の有効な決済と違う期限を指定したら黙って捨てず 409 を返すべき (P1-RT3)', async () => {
    // issuePayment は既存 live 行をそのまま返すので、明示指定の期限は黙って
    // 捨てられていた。運営は「延長したつもり」で画面が古い期限のままになる
    seedScenario({ live: { due_at: '2026-08-26T23:59:59.000+09:00' } });

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-28T12:00' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(409);
    expect(body.code).toBe('due_at_conflict');
  });

  test('同じ期限の再発行は既存行をそのまま返すべき (冪等)', async () => {
    seedScenario({ live: { due_at: '2026-08-26T23:59:59.000+09:00' } });

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-26T23:59:59' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.data.created).toBe(false);
  });

  test('friend 未紐づけの応募には発行しないべき', async () => {
    seedScenario({ application: { friend_id: null } });

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-26' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(409);
    expect(body.code).toBe('unlinked');
  });

  test('当選 (accepted) への dueAt 省略は 400 を返すべき (暦日の締切を自動計算する根拠が無いため)', async () => {
    seedScenario();

    const res = await postIssue({ applicationId: 'app-1' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(400);
    expect(body.code).toBe('due_at_required');
  });

  test('繰り上げ (promoted) への dueAt 省略は発行時刻 + 48h の暫定値で発行すべき', async () => {
    // §7 の 5 手① が要求する仕様値。⑤resolve で promotion_deadline と同値へ更新される
    seedScenario({ application: { status: 'promoted' } });

    const res = await postIssue({ applicationId: 'app-1' });

    expect(res.status).toBe(200);
    // NOW = 2026-08-20T10:00 JST → +48h
    expect(state.issueCalls[0].dueAt).toBe('2026-08-22T10:00:00.000+09:00');
  });

  test('手動 confirm 済み (confirmed) への後追い請求も dueAt 必須であるべき', async () => {
    seedScenario({ application: { status: 'confirmed' } });

    const res = await postIssue({ applicationId: 'app-1' });

    expect(res.status).toBe(400);
  });

  test('日付のみの dueAt は当日 23:59:59 JST に正規化して発行すべき', async () => {
    seedScenario();

    const res = await postIssue({ applicationId: 'app-1', dueAt: '2026-08-26' });
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(state.issueCalls[0].dueAt).toBe('2026-08-26T23:59:59.000+09:00');
    expect(body.data.paymentUrl).toContain('/pay/tok-new');
  });
});

describe('normalizeDueAt — 保存書式 (§6-1)', () => {
  test('オフセット付き入力は epoch を保ったまま JST 書式へ変換すべき', () => {
    // 2026-08-26T09:00:00Z = 同日 18:00 JST
    expect(normalizeDueAt('2026-08-26T09:00:00Z')).toBe('2026-08-26T18:00:00.000+09:00');
    expect(normalizeDueAt('2026-08-26T18:00:00+09:00')).toBe('2026-08-26T18:00:00.000+09:00');
  });

  test('オフセット無しの日時入力は JST として解釈すべき (UTC 解釈だと 9 時間ずれる)', () => {
    // datetime-local の既定形。UTC 解釈だと 2026-08-27T03:00 JST になり、締切が
    // 9 時間延びたまま自動辞退の判定に使われる
    expect(normalizeDueAt('2026-08-26T18:00')).toBe('2026-08-26T18:00:00.000+09:00');
    expect(normalizeDueAt('2026-08-26T18:00:00')).toBe('2026-08-26T18:00:00.000+09:00');
  });

  test('保存書式には +09:00 サフィックスが必ず付くべき', () => {
    for (const input of ['2026-08-26', '2026-08-26T18:00', '2026-08-26T09:00:00Z']) {
      expect(normalizeDueAt(input)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+09:00$/);
    }
  });

  test('解釈できない入力は null を返すべき', () => {
    expect(normalizeDueAt('')).toBeNull();
    expect(normalizeDueAt('来週まで')).toBeNull();
  });
});
