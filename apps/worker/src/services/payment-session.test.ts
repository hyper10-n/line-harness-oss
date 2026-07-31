import { describe, expect, test, beforeEach, vi } from 'vitest';
import type { PaymentRow } from '@line-crm/db';

// =============================================================================
// Session 発行の直列化 (§6-2) の検証。
//
// db 層の CAS の意味論 (claim/snapshot/確定の 0 行判定) は packages/db 側の実
// SQLite テストが見ているので、ここで見るのはオーケストレーションの判断だけ:
//   - 5 段の適用順・各分岐での claim 解放/snapshot 破棄・温存の使い分け
//   - 旧世代回収の discard 規則 (4xx か retryable か・snapshot 期限切れか)
//   - 行の記録済み Session の生存確認 (手順 2 後段・手順 4 の 4xx 分岐で共有)
// =============================================================================

type PaymentStub = Pick<
  PaymentRow,
  | 'id'
  | 'purpose'
  | 'target_id'
  | 'friend_id'
  | 'amount'
  | 'currency'
  | 'due_at'
  | 'stripe_session_id'
  | 'stripe_session_url'
  | 'session_expires_at'
  | 'session_seq'
  | 'session_request'
  | 'session_request_seq'
  | 'livemode'
>;

const NOW = '2026-08-20T10:00:00.000+09:00';

const state = {
  payments: new Map<string, PaymentRow>(),
  customers: new Map<string, string>(), // `${friendId}:${livemode}` -> stripeCustomerId
  purposes: new Map<string, { name: string }>([['juku_tuition', { name: '志望校選び塾 受講料' }]]),

  claimSeq: 1 as number | null, // null = claim 敗者
  integrityCalls: [] as Array<{ paymentId: string; message: string }>,
  releaseCalls: [] as Array<{ paymentId: string; seq: number; discardSnapshot: boolean }>,
  discardCalls: [] as Array<{ paymentId: string; seq: number }>,
  saveSnapshotCalls: [] as Array<{ paymentId: string; seq: number; request: string }>,
  clearSessionCalls: [] as Array<{ paymentId: string; sessionId: string }>,
  finalizeCalls: [] as Array<Record<string, unknown>>,
  finalizeResult: true,
  createCustomerCalls: [] as Array<{ idempotencyKey: string }>,
};

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    jstNow: () => NOW,
    getPaymentById: vi.fn(async (_db: unknown, id: string) => state.payments.get(id) ?? null),
    getPaymentPurpose: vi.fn(async (_db: unknown, code: string) => state.purposes.get(code) ?? null),
    getStripeCustomer: vi.fn(async (_db: unknown, friendId: string, livemode: number) => {
      const id = state.customers.get(`${friendId}:${livemode}`);
      return id ? { friend_id: friendId, livemode, stripe_customer_id: id, created_at: NOW } : null;
    }),
    saveStripeCustomer: vi.fn(
      async (_db: unknown, input: { friendId: string; livemode: number; stripeCustomerId: string }) => {
        state.customers.set(`${input.friendId}:${input.livemode}`, input.stripeCustomerId);
        return {
          friend_id: input.friendId,
          livemode: input.livemode,
          stripe_customer_id: input.stripeCustomerId,
          created_at: NOW,
        };
      },
    ),
    claimPaymentSession: vi.fn(async (_db: unknown, paymentId: string) => {
      if (state.claimSeq === null) return { payment: null, seq: null };
      const payment = state.payments.get(paymentId)!;
      return { payment: { ...payment, session_seq: state.claimSeq }, seq: state.claimSeq };
    }),
    savePaymentSessionRequest: vi.fn(async (_db: unknown, paymentId: string, seq: number, request: string) => {
      state.saveSnapshotCalls.push({ paymentId, seq, request });
      return true;
    }),
    releasePaymentSessionClaim: vi.fn(
      async (_db: unknown, paymentId: string, seq: number, opts: { discardSnapshot: boolean }) => {
        state.releaseCalls.push({ paymentId, seq, discardSnapshot: opts.discardSnapshot });
        return true;
      },
    ),
    discardPaymentSessionRequest: vi.fn(async (_db: unknown, paymentId: string, seq: number) => {
      state.discardCalls.push({ paymentId, seq });
      return true;
    }),
    clearPaymentSession: vi.fn(async (_db: unknown, paymentId: string, sessionId: string) => {
      state.clearSessionCalls.push({ paymentId, sessionId });
      return true;
    }),
    finalizePaymentSession: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.finalizeCalls.push(input);
      return state.finalizeResult;
    }),
    recordPaymentIntegrityError: vi.fn(async (_db: unknown, paymentId: string, message: string) => {
      state.integrityCalls.push({ paymentId, message });
    }),
  };
});

const { issuePaymentSession, resolveStripeCustomerId } = await import('./payment-session.js');
const { StripeApiError } = await import('./stripe-client.js');

const db = {} as D1Database;

function seedPayment(overrides: Partial<PaymentStub> = {}): PaymentRow {
  const stub: PaymentStub = {
    id: 'pay-1',
    purpose: 'juku_tuition',
    target_id: 'app-1',
    friend_id: 'friend-1',
    amount: 98000,
    currency: 'jpy',
    due_at: '2026-08-26T23:59:59.000+09:00',
    stripe_session_id: null,
    stripe_session_url: null,
    session_expires_at: null,
    session_seq: 0,
    session_request: null,
    session_request_seq: null,
    livemode: 0,
    ...overrides,
  };
  // このモジュールが読まないフィールドはテストに無関係な既定値で埋める
  const payment: PaymentRow = {
    ...stub,
    line_account_id: 'line-account-1',
    status: 'pending',
    session_claimed_at: null,
    stripe_payment_intent: null,
    stripe_charge_id: null,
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
  state.payments.set(payment.id, payment);
  return payment;
}

function fakeSession(overrides: Partial<{ id: string; url: string; status: string; expires_at: number }> = {}) {
  return {
    id: overrides.id ?? 'cs_new',
    object: 'checkout.session',
    url: overrides.url ?? 'https://checkout.stripe.com/cs_new',
    status: (overrides.status ?? 'open') as never,
    payment_status: 'unpaid',
    expires_at: overrides.expires_at ?? Math.floor(new Date(NOW).getTime() / 1000) + 3600,
    amount_total: 98000,
    currency: 'jpy',
    customer: 'cus_1',
    payment_intent: null,
    livemode: false,
    metadata: null,
  };
}

function apiError(status: number, opts: { type?: string; code?: string } = {}) {
  return new StripeApiError({
    message: 'stripe error',
    status,
    type: opts.type ?? null,
    code: opts.code ?? null,
    retryable: status >= 500 || status === 429,
  });
}

beforeEach(() => {
  state.payments.clear();
  state.customers.clear();
  state.claimSeq = 1;
  state.integrityCalls = [];
  state.releaseCalls = [];
  state.discardCalls = [];
  state.saveSnapshotCalls = [];
  state.clearSessionCalls = [];
  state.finalizeCalls = [];
  state.finalizeResult = true;
  state.createCustomerCalls = [];
});

function makeStripeClient(overrides: {
  createCheckoutSession?: (params: unknown, key: string) => Promise<unknown>;
  getCheckoutSession?: (id: string) => Promise<unknown>;
  expireCheckoutSession?: (id: string) => Promise<unknown>;
  createCustomer?: (params: unknown, key: string) => Promise<unknown>;
  livemode?: number;
} = {}) {
  return {
    livemode: overrides.livemode ?? 0,
    createCheckoutSession: overrides.createCheckoutSession ?? (async () => fakeSession()),
    getCheckoutSession: overrides.getCheckoutSession ?? (async () => fakeSession({ status: 'expired' })),
    expireCheckoutSession: overrides.expireCheckoutSession ?? (async () => fakeSession({ status: 'expired' })),
    createCustomer: overrides.createCustomer ?? (async () => ({ id: 'cus_new', object: 'customer', livemode: false })),
  } as never;
}

const successUrl = 'https://worker.example/?page=pay&token=tok&liffId=liff-1&done=1';
const cancelUrl = 'https://worker.example/?page=pay&token=tok&liffId=liff-1&canceled=1';

describe('手順 1: claim CAS', () => {
  test('claim 敗者は記録済み Session があればそれへ誘導すべき', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_old',
      stripe_session_url: 'https://checkout.stripe.com/cs_old',
      session_expires_at: '2026-08-20T18:00:00.000+09:00',
    });
    state.claimSeq = null;

    const outcome = await issuePaymentSession(db, makeStripeClient(), { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/cs_old' });
  });

  test('claim 敗者は記録済み Session が無ければ「混み合っています」を返すべき', async () => {
    const payment = seedPayment();
    state.claimSeq = null;

    const outcome = await issuePaymentSession(db, makeStripeClient(), { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'message', code: 'busy' });
  });

  test('claim 敗者の誘導先は claim 前の引数ではなく読み直した行から採るべき', async () => {
    // 勝者が手前で expire 済み: 引数の行にはまだ古い URL が載っているが、
    // 読み直した行では欄がクリアされている
    const payment = seedPayment({
      stripe_session_id: 'cs_old',
      stripe_session_url: 'https://checkout.stripe.com/cs_old',
      session_expires_at: '2026-08-20T18:00:00.000+09:00',
    });
    state.payments.set(payment.id, {
      ...payment,
      stripe_session_id: null,
      stripe_session_url: null,
      session_expires_at: null,
    });
    state.claimSeq = null;

    const outcome = await issuePaymentSession(db, makeStripeClient(), { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'message', code: 'busy' });
  });
});

describe('手順 2 前段: 旧世代の回収', () => {
  test('回収に成功し open なら expire してから discard し、新規作成へ進むべき', async () => {
    const payment = seedPayment({ session_request: JSON.stringify({ expires_at: 1 }), session_request_seq: 3 });
    const expireCalls: string[] = [];
    const client = makeStripeClient({
      createCheckoutSession: async (_params, key) => {
        if (key === 'payment_session:pay-1:3') return fakeSession({ id: 'cs_recovered', status: 'open' });
        return fakeSession({ id: 'cs_new' });
      },
      expireCheckoutSession: async (id) => {
        expireCalls.push(id);
        return fakeSession({ status: 'expired' });
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(expireCalls).toContain('cs_recovered');
    expect(state.discardCalls).toEqual([{ paymentId: 'pay-1', seq: 1 }]);
    expect(outcome).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/cs_new' });
  });

  test('4xx かつ idempotency ミスマッチでなければ discard して新規作成へ進むべき (キャッシュ未ヒットの証明)', async () => {
    const payment = seedPayment({
      session_request: JSON.stringify({ expires_at: Math.floor(new Date(NOW).getTime() / 1000) + 7200 }),
      session_request_seq: 3,
    });
    const client = makeStripeClient({
      createCheckoutSession: async (_params, key) => {
        if (key === 'payment_session:pay-1:3') throw apiError(400, { type: 'invalid_request_error' });
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.discardCalls).toEqual([{ paymentId: 'pay-1', seq: 1 }]);
    expect(outcome.kind).toBe('redirect');
  });

  test('4xx かつ idempotency ミスマッチかつ snapshot 未経過なら discard せず integrity へ渡すべき', async () => {
    const payment = seedPayment({
      session_request: JSON.stringify({ expires_at: Math.floor(new Date(NOW).getTime() / 1000) + 7200 }),
      session_request_seq: 3,
    });
    const client = makeStripeClient({
      createCheckoutSession: async (_params, key) => {
        if (key === 'payment_session:pay-1:3') throw apiError(400, { type: 'idempotency_error' });
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.discardCalls).toEqual([]);
    expect(state.integrityCalls[0].message).toContain('Idempotency-Key');
    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });

  test('idempotency ミスマッチでも snapshot の expires_at が過去なら無条件で discard すべき', async () => {
    const payment = seedPayment({
      session_request: JSON.stringify({ expires_at: 1 }), // 1970 年 = 確実に過去
      session_request_seq: 3,
    });
    const client = makeStripeClient({
      createCheckoutSession: async (_params, key) => {
        if (key === 'payment_session:pay-1:3') throw apiError(400, { type: 'idempotency_error' });
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.discardCalls).toEqual([{ paymentId: 'pay-1', seq: 1 }]);
    expect(state.integrityCalls).toEqual([]);
    expect(outcome.kind).toBe('redirect');
  });

  test('retryable (429/5xx) なら claim を解放し snapshot を温存して終了すべき', async () => {
    const payment = seedPayment({ session_request: JSON.stringify({ expires_at: 1 }), session_request_seq: 3 });
    const client = makeStripeClient({
      createCheckoutSession: async (_params, key) => {
        if (key === 'payment_session:pay-1:3') throw apiError(503);
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(state.discardCalls).toEqual([]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });
});

describe('手順 2 後段: 行の記録済み Session の生存確認', () => {
  test('生存中の Session が open なら誘導し、claim を解放すべき (新規作成しない)', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_alive',
      stripe_session_url: 'https://checkout.stripe.com/cs_alive',
      session_expires_at: '2026-08-20T20:00:00.000+09:00',
    });
    const createCalls: string[] = [];
    const client = makeStripeClient({
      getCheckoutSession: async () => fakeSession({ status: 'open', url: 'https://checkout.stripe.com/cs_alive' }),
      createCheckoutSession: async () => {
        createCalls.push('called');
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/cs_alive' });
    expect(createCalls).toEqual([]);
    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: true }]);
  });

  test('生存中の Session が complete なら「支払確認中」を返すべき', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_alive',
      session_expires_at: '2026-08-20T20:00:00.000+09:00',
    });
    const client = makeStripeClient({ getCheckoutSession: async () => fakeSession({ status: 'complete' }) });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'message', code: 'confirming' });
  });

  test('生存中の Session が expired なら欄をクリアして新規作成へ進むべき', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_alive',
      session_expires_at: '2026-08-20T20:00:00.000+09:00',
    });
    const expireCalls: string[] = [];
    const client = makeStripeClient({
      getCheckoutSession: async () => fakeSession({ status: 'expired' }),
      expireCheckoutSession: async (id) => {
        expireCalls.push(id);
        return fakeSession({ status: 'expired' });
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.clearSessionCalls).toEqual([{ paymentId: 'pay-1', sessionId: 'cs_alive' }]);
    // 手順 2 後段で expired と確認済みの旧 session を、手順 4 で二重に expire しにいかないこと
    // (ローカルの payment.stripe_session_id もクリアしておく必要がある — 実装時に見つけた不具合)
    expect(expireCalls).toEqual([]);
    expect(outcome.kind).toBe('redirect');
  });

  test('生存中の Session の照会が失敗したら claim を解放し snapshot を温存して終了すべき', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_alive',
      session_expires_at: '2026-08-20T20:00:00.000+09:00',
    });
    const client = makeStripeClient({
      getCheckoutSession: async () => {
        throw apiError(503);
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });

  test('session_expires_at が余裕未満 (まもなく失効) なら生存確認を経ずに新規作成すべき', async () => {
    const payment = seedPayment({
      stripe_session_id: 'cs_almost_dead',
      session_expires_at: '2026-08-20T10:01:00.000+09:00', // 余裕 2 分未満
    });
    const queryCalls: string[] = [];
    const client = makeStripeClient({
      getCheckoutSession: async (id) => {
        queryCalls.push(id);
        return fakeSession({ status: 'open' });
      },
      expireCheckoutSession: async () => fakeSession({ status: 'expired' }),
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(queryCalls).toEqual([]); // 生存確認 (手順 2 後段) は発生しない
    expect(outcome.kind).toBe('redirect');
  });
});

describe('Stripe 上限・下限のクランプ', () => {
  test('残り時間が 30 分未満なら発行せず期限切れ表示にすべき', async () => {
    const payment = seedPayment({ due_at: '2026-08-20T10:20:00.000+09:00' }); // 残り 20 分

    const outcome = await issuePaymentSession(db, makeStripeClient(), { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'message', code: 'expiring_soon' });
    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: true }]);
    expect(state.saveSnapshotCalls).toEqual([]);
  });

  test('expires_at は 23 時間 55 分と due_at の早い方にクランプされるべき', async () => {
    const payment = seedPayment({ due_at: '2026-08-21T00:00:00.000+09:00' }); // 23h55m より手前
    let capturedParams: Record<string, unknown> | undefined;
    const client = makeStripeClient({
      createCheckoutSession: async (params) => {
        capturedParams = params as Record<string, unknown>;
        return fakeSession();
      },
    });

    await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    const dueAtEpoch = Math.floor(new Date(payment.due_at).getTime() / 1000);
    expect(capturedParams?.expires_at).toBe(dueAtEpoch);
  });
});

describe('Session パラメータ契約 (§6-2)', () => {
  async function captureParams(overrides: Partial<PaymentStub> = {}) {
    const payment = seedPayment(overrides);
    let captured: Record<string, unknown> | undefined;
    const client = makeStripeClient({
      createCheckoutSession: async (params) => {
        captured = params as Record<string, unknown>;
        return fakeSession();
      },
    });
    await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });
    return captured!;
  }

  test('金額は行の値をそのまま 98000 で送るべき (zero-decimal の 100 倍事故を固定する)', async () => {
    const params = await captureParams();

    // ¥98,000 は JPY = zero-decimal。100 倍すると ¥9,800,000 になる (§17)
    expect(params['line_items[0][price_data][unit_amount]']).toBe(98000);
    expect(params['line_items[0][price_data][currency]']).toBe('jpy');
    expect(params['line_items[0][quantity]']).toBe(1);
  });

  test('metadata は Session と payment_intent_data の両方に複写すべき', async () => {
    const params = await captureParams();

    // PI 側の複写は返金系イベント (charge.refunded / dispute) の行解決に必須 —
    // Dispute は Session の metadata を継承しない (§5-4)
    expect(params.metadata).toEqual({
      payment_id: 'pay-1',
      purpose: 'juku_tuition',
      target_id: 'app-1',
      line_friend_id: 'friend-1',
    });
    expect((params.payment_intent_data as Record<string, unknown>).metadata).toEqual({
      payment_id: 'pay-1',
      purpose: 'juku_tuition',
      target_id: 'app-1',
    });
  });

  test('保存カードの再表示に必要なパラメータ組を送るべき (判断 #4)', async () => {
    const params = await captureParams();

    expect(params.mode).toBe('payment');
    expect(params.customer).toBe('cus_new'); // Customer 必須 (§6-4)
    expect(params['payment_method_types[0]']).toBe('card');
    expect((params.payment_intent_data as Record<string, unknown>).setup_future_usage).toBe('on_session');
    expect(params.saved_payment_method_options).toEqual({ payment_method_save: 'enabled' });
  });

  test('success_url / cancel_url は呼び出し側の値をそのまま渡すべき', async () => {
    const params = await captureParams();

    expect(params.success_url).toBe(successUrl);
    expect(params.cancel_url).toBe(cancelUrl);
  });
});

describe('Customer 解決 (§6-4)', () => {
  test('既存 Customer があれば createCustomer を呼ばないべき', async () => {
    state.customers.set('friend-1:0', 'cus_existing');
    const createCalls: string[] = [];
    const result = await resolveStripeCustomerId(
      db,
      makeStripeClient({
        createCustomer: async (_params, key) => {
          createCalls.push(key as string);
          return { id: 'cus_new', object: 'customer', livemode: false };
        },
      }),
      'friend-1',
      0,
    );

    expect(result).toBe('cus_existing');
    expect(createCalls).toEqual([]);
  });

  test('無ければ Idempotency-Key 付きで作成し保存すべき', async () => {
    const createCalls: string[] = [];
    const result = await resolveStripeCustomerId(
      db,
      makeStripeClient({
        createCustomer: async (_params, key) => {
          createCalls.push(key as string);
          return { id: 'cus_new', object: 'customer', livemode: false };
        },
      }),
      'friend-2',
      1,
    );

    expect(createCalls).toEqual(['customer:friend-2:1']);
    expect(result).toBe('cus_new');
    expect(state.customers.get('friend-2:1')).toBe('cus_new');
  });

  test('Customer の解決キーは行の livemode ではなく現在キーの livemode であるべき', async () => {
    // 行の livemode は webhook 由来 (pending では NULL/0)。live キーで発行するときに
    // これを使うと test の Customer を live の Checkout へ渡す事故になる
    state.customers.set('friend-1:0', 'cus_test_mode');
    const payment = seedPayment({ livemode: 0 });
    const createCalls: string[] = [];

    await issuePaymentSession(
      db,
      makeStripeClient({
        livemode: 1,
        createCustomer: async (_params, key) => {
          createCalls.push(key as string);
          return { id: 'cus_live_mode', object: 'customer', livemode: true };
        },
      }),
      { payment, successUrl, cancelUrl },
    );

    expect(createCalls).toEqual(['customer:friend-1:1']);
    expect(state.customers.get('friend-1:1')).toBe('cus_live_mode');
    // test 側の対応は上書きされず共存する
    expect(state.customers.get('friend-1:0')).toBe('cus_test_mode');
  });
});

describe('StripeClient.livemode', () => {
  test('キーの prefix から live/test を判定すべき', async () => {
    const { StripeClient } = await import('./stripe-client.js');
    expect(new StripeClient({ secretKey: 'sk_test_abc' }).livemode).toBe(0);
    expect(new StripeClient({ secretKey: 'sk_live_abc' }).livemode).toBe(1);
    expect(new StripeClient({ secretKey: 'rk_live_abc' }).livemode).toBe(1);
  });
});

describe('手順 4: 作成前の旧 Session expire', () => {
  test('expire が成功したら新規作成へ進むべき', async () => {
    const payment = seedPayment({ stripe_session_id: 'cs_old' }); // session_expires_at 無し (生存確認の対象外)
    const expireCalls: string[] = [];
    const client = makeStripeClient({
      expireCheckoutSession: async (id) => {
        expireCalls.push(id);
        return fakeSession({ status: 'expired' });
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(expireCalls).toEqual(['cs_old']);
    expect(outcome.kind).toBe('redirect');
  });

  test('expire が retryable で失敗したら claim を解放 (snapshot は破棄) し作成に進まないべき', async () => {
    const payment = seedPayment({ stripe_session_id: 'cs_old' });
    const createCalls: string[] = [];
    const client = makeStripeClient({
      expireCheckoutSession: async () => {
        throw apiError(503);
      },
      createCheckoutSession: async () => {
        createCalls.push('called');
        return fakeSession();
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(createCalls).toEqual([]);
    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: true }]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });

  test('expire が 4xx で失敗し状態照会が complete なら「支払確認中」を返すべき', async () => {
    const payment = seedPayment({ stripe_session_id: 'cs_old' });
    const client = makeStripeClient({
      expireCheckoutSession: async () => {
        throw apiError(400);
      },
      getCheckoutSession: async () => fakeSession({ status: 'complete' }),
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'message', code: 'confirming' });
  });

  test('expire が 4xx で失敗し状態照会が expired なら欄をクリアして作成を続行すべき', async () => {
    const payment = seedPayment({ stripe_session_id: 'cs_old' });
    const client = makeStripeClient({
      expireCheckoutSession: async () => {
        throw apiError(400);
      },
      getCheckoutSession: async () => fakeSession({ status: 'expired' }),
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.clearSessionCalls).toEqual([{ paymentId: 'pay-1', sessionId: 'cs_old' }]);
    expect(outcome.kind).toBe('redirect');
  });

  test('expire が 4xx で失敗し状態照会自体が失敗したら snapshot を温存して終了すべき (手順 3 で既に保存済み)', async () => {
    const payment = seedPayment({ stripe_session_id: 'cs_old' });
    const client = makeStripeClient({
      expireCheckoutSession: async () => {
        throw apiError(400);
      },
      getCheckoutSession: async () => {
        throw apiError(503);
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(state.saveSnapshotCalls).toHaveLength(1); // 手順 3 で保存されたものが残る
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });
});

describe('作成呼び出しの失敗', () => {
  test('retryable な失敗は snapshot を温存し、次回の回収に委ねるべき', async () => {
    const payment = seedPayment();
    const client = makeStripeClient({
      createCheckoutSession: async () => {
        throw apiError(503);
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });

  test('4xx の失敗は integrity へ記録し snapshot は温存すべき', async () => {
    const payment = seedPayment();
    const client = makeStripeClient({
      createCheckoutSession: async () => {
        throw apiError(400);
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(state.integrityCalls[0].message).toContain('Session 作成が拒否');
    expect(state.releaseCalls).toEqual([{ paymentId: 'pay-1', seq: 1, discardSnapshot: false }]);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });
});

describe('手順 5: 確定 CAS', () => {
  test('確定が成立したら URL を返すべき', async () => {
    const payment = seedPayment();

    const outcome = await issuePaymentSession(db, makeStripeClient(), { payment, successUrl, cancelUrl });

    expect(outcome).toEqual({ kind: 'redirect', url: 'https://checkout.stripe.com/cs_new' });
    expect(state.finalizeCalls[0]).toMatchObject({ paymentId: 'pay-1', seq: 1, sessionId: 'cs_new' });
  });

  test('0 行 (割り込みで確定できない) なら作成済み Session を expire し URL を返さないべき', async () => {
    const payment = seedPayment();
    state.finalizeResult = false;
    const expireCalls: string[] = [];
    const client = makeStripeClient({
      createCheckoutSession: async () => fakeSession({ id: 'cs_new' }),
      expireCheckoutSession: async (id) => {
        expireCalls.push(id);
        return fakeSession({ status: 'expired' });
      },
    });

    const outcome = await issuePaymentSession(db, client, { payment, successUrl, cancelUrl });

    expect(expireCalls).toEqual(['cs_new']);
    expect(outcome).toEqual({ kind: 'message', code: 'stripe_error' });
  });
});
