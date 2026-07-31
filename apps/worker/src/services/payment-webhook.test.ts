import { describe, expect, test, beforeEach, vi } from 'vitest';

// =============================================================================
// webhook パイプライン (§5) の検証。
//
// SQL の意味論 (CAS の 0 行・部分 UNIQUE・単調更新) は packages/db 側のテストが
// 実 SQLite で見ているので、ここで見るのは worker 側の判断だけ:
//   - 署名検証 (W1〜W4)
//   - イベント型 → ハンドラのディスパッチ (返金系を metadata の有無より先に判定する)
//   - 互換 handler の at-most-once と friend 実在検証 (W6) と payload 互換 (回帰境界)
//   - claim / resolve / バックオフの結線
// =============================================================================

interface PaymentStub {
  id: string;
  purpose: string;
  target_id: string;
  amount: number;
  currency: string;
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
  effects_status: string;
}

const state = {
  payments: new Map<string, PaymentStub>(),
  byIntent: new Map<string, string>(),
  byCharge: new Map<string, string>(),
  bySession: new Map<string, string>(),
  livePayment: null as PaymentStub | null,
  friends: new Set<string>(['friend-1']),
  tags: new Map<string, string>(),
  markPaidOutcome: 'paid' as 'paid' | 'held' | 'backfilled' | 'conflict',
  legacyClaimWins: true,
  claimResult: null as Record<string, unknown> | null,

  markPaidCalls: [] as Array<Record<string, unknown>>,
  refundCalls: [] as Array<Record<string, unknown>>,
  integrityCalls: [] as Array<{ paymentId: string; message: string }>,
  clearSessionCalls: [] as Array<{ paymentId: string; sessionId: string }>,
  createEventCalls: [] as Array<Record<string, unknown>>,
  resolveCalls: [] as Array<Record<string, unknown>>,
  scoringCalls: [] as Array<{ friendId: string; eventType: string }>,
  fireEventCalls: [] as Array<{ eventType: string; payload: Record<string, unknown> }>,
  tagInserts: [] as unknown[][],
};

const JST_NOW = '2026-08-20T10:00:00.000+09:00';

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    jstNow: () => JST_NOW,
    createStripeEvent: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.createEventCalls.push(input);
      return {
        row: { id: 'row-1', stripe_event_id: input.stripeEventId, event_type: input.eventType, process_status: input.processStatus, payload: input.payload, processed_at: JST_NOW },
        inserted: true,
      };
    }),
    getPaymentById: vi.fn(async (_db: unknown, id: string) => state.payments.get(id) ?? null),
    getPaymentByPaymentIntent: vi.fn(async (_db: unknown, pi: string) => {
      const id = state.byIntent.get(pi);
      return id ? (state.payments.get(id) ?? null) : null;
    }),
    getPaymentByChargeId: vi.fn(async (_db: unknown, charge: string) => {
      const id = state.byCharge.get(charge);
      return id ? (state.payments.get(id) ?? null) : null;
    }),
    getPaymentByStripeSessionId: vi.fn(async (_db: unknown, session: string) => {
      const id = state.bySession.get(session);
      return id ? (state.payments.get(id) ?? null) : null;
    }),
    getLivePaymentByTarget: vi.fn(async () => state.livePayment),
    markPaymentPaid: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.markPaidCalls.push(input);
      return state.markPaidOutcome;
    }),
    recordPaymentRefund: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.refundCalls.push(input);
      return { ...state.payments.get(String(input.paymentId)), refunded_amount: input.refundedAmount };
    }),
    recordPaymentIntegrityError: vi.fn(async (_db: unknown, paymentId: string, message: string) => {
      state.integrityCalls.push({ paymentId, message });
    }),
    clearPaymentSession: vi.fn(async (_db: unknown, paymentId: string, sessionId: string) => {
      state.clearSessionCalls.push({ paymentId, sessionId });
      return true;
    }),
    claimStripeEventProcessing: vi.fn(async () => state.claimResult),
    resolveStripeEvent: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.resolveCalls.push(input);
      return true;
    }),
    claimLegacyStripeEventApply: vi.fn(async () => state.legacyClaimWins),
    recoverStuckStripeEvents: vi.fn(async () => 0),
    listStripeEventsForProcessing: vi.fn(async () => []),
  };
});

const {
  applyStripeEvent,
  claimAndApplyStripeEvent,
  parseStripeSignatureHeader,
  recordStripeWebhookEvent,
  verifyStripeWebhookSignature,
  STRIPE_EVENT_MAX_PAYLOAD_BYTES,
  STRIPE_SIGNATURE_TOLERANCE_SECONDS,
} = await import('./payment-webhook.js');

/**
 * friends / tags を引く素の SQL だけを解釈する最小の DB。
 * `subscription_cancelled` の照会は bind を挟まず prepare().first() を直接呼ぶ
 * (既存実装からそのまま移設した形) ので、両方の呼び出し形を用意する。
 */
const db = {
  prepare: (sql: string) => {
    const statement = (params: unknown[]) => ({
      first: async () => {
        if (sql.includes('FROM friends')) {
          return state.friends.has(String(params[0])) ? { id: params[0] } : null;
        }
        if (sql.includes('FROM tags')) {
          const name = sql.includes("'subscription_cancelled'")
            ? 'subscription_cancelled'
            : String(params[0]);
          const id = state.tags.get(name);
          return id ? { id } : null;
        }
        return null;
      },
      all: async () => ({ results: [] }),
      run: async () => {
        if (sql.includes('friend_tags')) state.tagInserts.push(params);
        return { meta: { changes: 1 } };
      },
    });
    return { bind: (...params: unknown[]) => statement(params), ...statement([]) };
  },
} as unknown as D1Database;

const legacyDeps = {
  legacy: {
    applyScoring: async (_db: unknown, friendId: string, eventType: string) => {
      state.scoringCalls.push({ friendId, eventType });
      return 0;
    },
    fireEvent: async (_db: unknown, eventType: string, payload: Record<string, unknown>) => {
      state.fireEventCalls.push({ eventType, payload });
    },
  },
};

function eventRow(envelope: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    stripe_event_id: String(envelope.id),
    event_type: String(envelope.type),
    attempts: 1,
    payload: JSON.stringify(envelope),
    ...overrides,
  } as never;
}

function seedPayment(overrides: Partial<PaymentStub> = {}): PaymentStub {
  const payment: PaymentStub = {
    id: 'pay-1',
    purpose: 'juku_tuition',
    target_id: 'app-1',
    amount: 98000,
    currency: 'jpy',
    stripe_session_id: null,
    stripe_payment_intent: null,
    effects_status: 'pending',
    ...overrides,
  };
  state.payments.set(payment.id, payment);
  return payment;
}

async function sign(secret: string, timestamp: number, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`));
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

beforeEach(() => {
  state.payments.clear();
  state.byIntent.clear();
  state.byCharge.clear();
  state.bySession.clear();
  state.tags.clear();
  state.friends = new Set(['friend-1']);
  state.livePayment = null;
  state.markPaidOutcome = 'paid';
  state.legacyClaimWins = true;
  state.claimResult = null;
  state.markPaidCalls = [];
  state.refundCalls = [];
  state.integrityCalls = [];
  state.clearSessionCalls = [];
  state.createEventCalls = [];
  state.resolveCalls = [];
  state.scoringCalls = [];
  state.fireEventCalls = [];
  state.tagInserts = [];
});

describe('署名検証 (W1〜W4)', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"payment_intent.succeeded"}';
  const now = 1_755_600_000;

  test('正しい署名なら通るべき', async () => {
    const v1 = await sign(secret, now, body);
    const result = await verifyStripeWebhookSignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${now},v1=${v1}`,
      nowEpochSeconds: now,
    });
    expect(result.ok).toBe(true);
  });

  test('ボディが 1 文字でも変わったら落ちるべき', async () => {
    const v1 = await sign(secret, now, body);
    const result = await verifyStripeWebhookSignature({
      secret,
      rawBody: `${body} `,
      signatureHeader: `t=${now},v1=${v1}`,
      nowEpochSeconds: now,
    });
    expect(result).toEqual({ ok: false, reason: 'no_matching_signature' });
  });

  test('署名シークレットのローテーション中に v1 が 2 本載っても、片方が合えば通るべき', async () => {
    const valid = await sign(secret, now, body);
    const stale = await sign('whsec_old', now, body);
    const result = await verifyStripeWebhookSignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${now},v1=${stale},v1=${valid}`,
      nowEpochSeconds: now,
    });
    expect(result.ok).toBe(true);
  });

  test('複数 v1 のヘッダ解析で後勝ちに潰さないべき (Object.fromEntries を使わない根拠)', () => {
    const parsed = parseStripeSignatureHeader('t=1,v1=aa,v1=bb,v0=cc');
    expect(parsed.timestamp).toBe('1');
    expect(parsed.v1).toEqual(['aa', 'bb']);
  });

  test('timestamp の許容誤差はちょうど 300 秒までで、超えたら落ちるべき', async () => {
    const v1 = await sign(secret, now, body);
    const header = `t=${now},v1=${v1}`;

    const atBoundary = await verifyStripeWebhookSignature({
      secret,
      rawBody: body,
      signatureHeader: header,
      nowEpochSeconds: now + STRIPE_SIGNATURE_TOLERANCE_SECONDS,
    });
    expect(atBoundary.ok).toBe(true);

    const overBoundary = await verifyStripeWebhookSignature({
      secret,
      rawBody: body,
      signatureHeader: header,
      nowEpochSeconds: now + STRIPE_SIGNATURE_TOLERANCE_SECONDS + 1,
    });
    expect(overBoundary).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  test('JST を epoch 秒として渡すと期限切れになるべき (時刻 2 系統の取り違え検知)', async () => {
    const v1 = await sign(secret, now, body);
    // jstNow() 相当を秒に潰した値 = UTC epoch より 9 時間 (32400 秒) 進む
    const result = await verifyStripeWebhookSignature({
      secret,
      rawBody: body,
      signatureHeader: `t=${now},v1=${v1}`,
      nowEpochSeconds: now + 9 * 3600,
    });
    expect(result).toEqual({ ok: false, reason: 'timestamp_out_of_tolerance' });
  });

  test('ヘッダ欠落・v1 欠落・壊れた 16 進はそれぞれ理由付きで落ちるべき', async () => {
    expect(
      await verifyStripeWebhookSignature({ secret, rawBody: body, signatureHeader: null, nowEpochSeconds: now }),
    ).toEqual({ ok: false, reason: 'missing_header' });

    expect(
      await verifyStripeWebhookSignature({ secret, rawBody: body, signatureHeader: `t=${now}`, nowEpochSeconds: now }),
    ).toEqual({ ok: false, reason: 'malformed_header' });

    expect(
      await verifyStripeWebhookSignature({
        secret,
        rawBody: body,
        signatureHeader: `t=${now},v1=zzzz`,
        nowEpochSeconds: now,
      }),
    ).toEqual({ ok: false, reason: 'no_matching_signature' });
  });
});

describe('受信の記録 (§5-2)', () => {
  test('friend_id は書かず、metadata.payment_id を列に立てるべき (W6)', async () => {
    const envelope = {
      id: 'evt_1',
      type: 'checkout.session.completed',
      created: 1_755_600_000,
      api_version: '2026-06-30',
      livemode: false,
      data: { object: { id: 'cs_1', amount_total: 98000, currency: 'jpy', metadata: { payment_id: 'pay-1', line_friend_id: 'friend-9' } } },
    };
    await recordStripeWebhookEvent(db, envelope, JSON.stringify(envelope));

    const call = state.createEventCalls[0];
    expect(call.friendId).toBeUndefined();
    expect(call.paymentId).toBe('pay-1');
    expect(call.processStatus).toBe('pending');
    expect(call.stripeCreated).toBe(1_755_600_000);
    expect(call.livemode).toBe(0);
  });

  test('900KB を超える payload は保存せず自動リトライの対象外にすべき', async () => {
    const envelope = { id: 'evt_big', type: 'checkout.session.completed', data: { object: {} } };
    const oversized = 'x'.repeat(STRIPE_EVENT_MAX_PAYLOAD_BYTES + 1);
    await recordStripeWebhookEvent(db, envelope, oversized);

    const call = state.createEventCalls[0];
    expect(call.payload).toBeNull();
    expect(call.processStatus).toBe('failed');
    expect(call.attempts).toBe(10);
    expect(call.lastError).toBe('payload_too_large');
  });

  test('サイズ判定は UTF-16 の文字数でなく実バイト数で行うべき (日本語の過小評価防止)', async () => {
    // 1 文字 3 バイトの日本語で、文字数 (.length) では上限未満でも実バイト数では
    // 超過する長さを作る。.length ベースの判定だと誤って保存してしまう。
    const charCount = Math.floor(STRIPE_EVENT_MAX_PAYLOAD_BYTES / 3) + 10;
    const body = 'あ'.repeat(charCount);
    expect(body.length).toBeLessThan(STRIPE_EVENT_MAX_PAYLOAD_BYTES);

    const envelope = { id: 'evt_ja', type: 'checkout.session.completed', data: { object: {} } };
    await recordStripeWebhookEvent(db, envelope, body);

    const call = state.createEventCalls[0];
    expect(call.payload).toBeNull();
    expect(call.processStatus).toBe('failed');
    expect(call.lastError).toBe('payload_too_large');
  });
});

describe('ディスパッチ (イベント型を先に判定する)', () => {
  test('dispute は metadata を継承しないので PI から行を解決し、金額も status も動かさないべき', async () => {
    const payment = seedPayment();
    state.byIntent.set('pi_1', payment.id);

    const outcome = await applyStripeEvent(
      db,
      eventRow({ id: 'evt_1', type: 'charge.dispute.created', data: { object: { id: 'dp_1', payment_intent: 'pi_1' } } }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.refundCalls).toEqual([]);
    expect(state.markPaidCalls).toEqual([]);
    expect(state.integrityCalls[0].message).toContain('dispute');
    // 互換 handler に落ちていないこと
    expect(state.scoringCalls).toEqual([]);
  });

  test('返金の metadata が決済を指しているのに行が無ければ failed にすべき', async () => {
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'charge.refunded',
        data: { object: { id: 'ch_1', currency: 'jpy', amount_refunded: 98000, metadata: { payment_id: 'pay-missing' } } },
      }),
      legacyDeps,
    );

    expect(outcome.status).toBe('failed');
  });

  test('決済基盤と無関係な返金は ignored にして未処理一覧に滞留させないべき', async () => {
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'charge.refunded',
        data: { object: { id: 'ch_unknown', currency: 'jpy', amount_refunded: 500, payment_intent: 'pi_unknown' } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'ignored', reason: 'refund_unrelated_to_payments' });
  });

  test('返金系の行解決は metadata 欠落時、charge id でも決済へたどり着くべき (3 経路目)', async () => {
    const payment = seedPayment({ effects_status: 'done' });
    state.byCharge.set('ch_2', payment.id);

    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'charge.refunded',
        // metadata も payment_intent も無く、charge の id フィールドのみで解決する
        data: { object: { id: 'ch_2', currency: 'jpy', amount_refunded: 30000 } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.refundCalls[0].paymentId).toBe(payment.id);
    expect(state.integrityCalls[0].message).not.toContain('効果未実行');
  });

  test('効果未実行のまま返金されたら記録だけ残して人へ渡すべき', async () => {
    const payment = seedPayment({ effects_status: 'pending' });
    state.byCharge.set('ch_1', payment.id);

    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'charge.refunded',
        data: { object: { id: 'ch_1', currency: 'jpy', amount_refunded: 98000, metadata: { payment_id: 'pay-1' } } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.refundCalls[0].refundedAmount).toBe(98000);
    expect(state.integrityCalls[0].message).toContain('効果未実行');
  });
});

describe('paid 遷移 (§5-4)', () => {
  const completed = (overrides: Record<string, unknown> = {}) =>
    eventRow({
      id: 'evt_1',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_1',
          payment_status: 'paid',
          amount_total: 98000,
          currency: 'jpy',
          payment_intent: 'pi_1',
          metadata: { payment_id: 'pay-1', purpose: 'juku_tuition', target_id: 'app-1' },
          ...overrides,
        },
      },
    });

  test('前提検証を満たせば paid 遷移へ進むべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(db, completed(), legacyDeps);

    expect(outcome).toEqual({ status: 'done' });
    expect(state.markPaidCalls[0]).toMatchObject({
      paymentId: 'pay-1',
      stripeSessionId: 'cs_1',
      stripePaymentIntent: 'pi_1',
      livemode: 0,
    });
  });

  test('環境の livemode と一致すれば paid へ進むべき (RT-P2-1)', async () => {
    seedPayment();
    // completed() の envelope は livemode:false (=0)。test キー環境 (expectedLivemode=0) と一致
    const outcome = await applyStripeEvent(db, completed(), { ...legacyDeps, expectedLivemode: 0 });

    expect(outcome).toEqual({ status: 'done' });
    expect(state.markPaidCalls).toHaveLength(1);
  });

  test('環境の livemode と食い違うイベントは paid にせず integrity へ落とすべき (RT-P2-1)', async () => {
    seedPayment();
    // live キー環境 (expectedLivemode=1) に test イベント (livemode:false) が届いた = 取り違え
    const outcome = await applyStripeEvent(db, completed(), { ...legacyDeps, expectedLivemode: 1 });

    expect(outcome.status).toBe('failed');
    expect(state.markPaidCalls).toEqual([]);
    expect(state.integrityCalls[0].message).toContain('livemode');
  });

  test('未払いの完了 (非同期決済) は paid にせず見送るべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(db, completed({ payment_status: 'unpaid' }), legacyDeps);

    expect(outcome).toEqual({ status: 'ignored', reason: 'checkout_session_not_paid' });
    expect(state.markPaidCalls).toEqual([]);
  });

  test('金額が食い違ったら paid にせず integrity へ落とすべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(db, completed({ amount_total: 9800 }), legacyDeps);

    expect(outcome.status).toBe('failed');
    expect(state.markPaidCalls).toEqual([]);
    expect(state.integrityCalls[0].message).toContain('金額不一致');
  });

  test('記録済みの Session id と違う id のイベントは integrity へ落とすべき', async () => {
    seedPayment({ stripe_session_id: 'cs_other' });
    const outcome = await applyStripeEvent(db, completed(), legacyDeps);

    expect(outcome.status).toBe('failed');
    expect(state.integrityCalls[0].message).toContain('Session id 不一致');
  });

  test('target_id が食い違うイベントは integrity へ落とすべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      completed({ metadata: { payment_id: 'pay-1', purpose: 'juku_tuition', target_id: 'app-other' } }),
      legacyDeps,
    );

    expect(outcome.status).toBe('failed');
    expect(state.integrityCalls[0].message).toContain('target_id 不一致');
  });

  test('再発行済みの決済と競合したら両方の行に印を付けて人へ渡すべき', async () => {
    const stale = seedPayment();
    state.markPaidOutcome = 'conflict';
    state.livePayment = { ...stale, id: 'pay-2' };

    const outcome = await applyStripeEvent(db, completed(), legacyDeps);

    expect(outcome.status).toBe('failed');
    expect(state.integrityCalls.map((c) => c.paymentId)).toEqual(['pay-1', 'pay-2']);
    expect(state.integrityCalls[0].message).toContain('未反映');
  });

  test('未知の purpose を名乗るイベントは決済に触らせないべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      completed({ metadata: { payment_id: 'pay-1', purpose: 'evil', target_id: 'app-1' } }),
      legacyDeps,
    );

    expect(outcome.status).toBe('failed');
    expect(state.markPaidCalls).toEqual([]);
  });

  test('checkout.session.async_payment_succeeded も paid 遷移へ進むべき (非同期決済)', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'checkout.session.async_payment_succeeded',
        data: {
          object: {
            id: 'cs_1',
            amount_total: 98000,
            currency: 'jpy',
            payment_intent: 'pi_1',
            metadata: { payment_id: 'pay-1', purpose: 'juku_tuition', target_id: 'app-1' },
          },
        },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.markPaidCalls[0]).toMatchObject({ paymentId: 'pay-1', stripeSessionId: 'cs_1' });
  });

  test('payment_intent.succeeded に metadata.payment_id があれば決済パイプラインの写像 (amount/id) で paid 遷移すべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_1',
            amount: 98000,
            currency: 'jpy',
            metadata: { payment_id: 'pay-1', purpose: 'juku_tuition', target_id: 'app-1' },
          },
        },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    // payment_intent.succeeded の写像は sessionId を持たず、id フィールドが PaymentIntent
    expect(state.markPaidCalls[0]).toMatchObject({ paymentId: 'pay-1', stripeSessionId: null, stripePaymentIntent: 'pi_1' });
    // 互換 handler 側 (scoring/cv_fire) には落ちないこと — 決済パイプラインで完結する
    expect(state.scoringCalls).toEqual([]);
    expect(state.fireEventCalls).toEqual([]);
  });

  test('checkout.session.expired は Session 欄をクリアするだけで status を動かさないべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'checkout.session.expired',
        data: { object: { id: 'cs_1', metadata: { payment_id: 'pay-1' } } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.clearSessionCalls).toEqual([{ paymentId: 'pay-1', sessionId: 'cs_1' }]);
    expect(state.markPaidCalls).toEqual([]);
  });

  test('checkout.session.async_payment_failed も id 一致なら Session 欄をクリアすべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'checkout.session.async_payment_failed',
        data: { object: { id: 'cs_1', metadata: { payment_id: 'pay-1' } } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.clearSessionCalls).toEqual([{ paymentId: 'pay-1', sessionId: 'cs_1' }]);
  });

  test('payment_intent.payment_failed は記録のみで pending を維持すべき', async () => {
    seedPayment();
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_1',
        type: 'payment_intent.payment_failed',
        data: { object: { id: 'pi_1', metadata: { payment_id: 'pay-1' } } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.markPaidCalls).toEqual([]);
  });
});

describe('互換 handler (既存挙動の移設・回帰境界)', () => {
  const legacyEvent = (overrides: Record<string, unknown> = {}) =>
    eventRow({
      id: 'evt_legacy',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_9',
          amount: 1000,
          currency: 'jpy',
          metadata: { line_friend_id: 'friend-1', product_id: 'course-a' },
          ...overrides,
        },
      },
    });

  test('cv_fire の payload に既存キーが残るべき (automation / 広告 CV 連携を沈黙させない)', async () => {
    state.tags.set('purchased_course-a', 'tag-1');
    const outcome = await applyStripeEvent(db, legacyEvent(), legacyDeps);

    expect(outcome).toEqual({ status: 'done' });
    expect(state.scoringCalls).toEqual([{ friendId: 'friend-1', eventType: 'purchase' }]);
    expect(state.fireEventCalls[0].eventType).toBe('cv_fire');
    expect(state.fireEventCalls[0].payload).toEqual({
      friendId: 'friend-1',
      eventData: { type: 'purchase', amount: 1000, stripeEventId: 'evt_legacy' },
    });
    expect(state.tagInserts).toHaveLength(1);
  });

  test('実在しない friend を名乗るイベントは何も起こさないべき (W6)', async () => {
    const outcome = await applyStripeEvent(
      db,
      legacyEvent({ metadata: { line_friend_id: 'friend-forged' } }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'ignored', reason: 'friend_not_found' });
    expect(state.scoringCalls).toEqual([]);
    expect(state.fireEventCalls).toEqual([]);
  });

  test('マーカーを取れなければ作用を実行しないべき (リトライでの二重発火防止)', async () => {
    state.legacyClaimWins = false;
    const outcome = await applyStripeEvent(db, legacyEvent(), legacyDeps);

    expect(outcome).toEqual({ status: 'ignored', reason: 'legacy_already_applied' });
    expect(state.scoringCalls).toEqual([]);
    expect(state.fireEventCalls).toEqual([]);
  });

  test('customer.subscription.deleted はタグ付与だけを行うべき', async () => {
    state.tags.set('subscription_cancelled', 'tag-2');
    const outcome = await applyStripeEvent(
      db,
      eventRow({
        id: 'evt_sub',
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_1', metadata: { line_friend_id: 'friend-1' } } },
      }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'done' });
    expect(state.tagInserts).toHaveLength(1);
    expect(state.fireEventCalls).toEqual([]);
  });

  test('friend metadata の無いイベントは無視すべき', async () => {
    const outcome = await applyStripeEvent(
      db,
      eventRow({ id: 'evt_x', type: 'payment_intent.succeeded', data: { object: { id: 'pi_x' } } }),
      legacyDeps,
    );

    expect(outcome).toEqual({ status: 'ignored', reason: 'no_friend_metadata' });
  });
});

describe('claim と確定の結線', () => {
  test('claim を取れなければ何もしないべき', async () => {
    state.claimResult = null;
    expect(await claimAndApplyStripeEvent(db, 'row-1', legacyDeps, JST_NOW)).toBeNull();
    expect(state.resolveCalls).toEqual([]);
  });

  test('失敗はバックオフ付きで failed に確定すべき', async () => {
    state.claimResult = eventRow({
      id: 'evt_1',
      type: 'charge.refunded',
      data: { object: { id: 'ch_1', currency: 'jpy', amount_refunded: 1, metadata: { payment_id: 'pay-missing' } } },
    });

    const outcome = await claimAndApplyStripeEvent(db, 'row-1', legacyDeps, JST_NOW);

    expect(outcome?.status).toBe('failed');
    expect(state.resolveCalls[0].status).toBe('failed');
    expect(state.resolveCalls[0].nextAttemptAt).toBe('2026-08-20T10:02:00.000+09:00');
  });

  test('payload が読めない行は再処理を試みず failed で止めるべき', async () => {
    state.claimResult = { id: 'row-1', attempts: 1, payload: 'not json' } as never;

    const outcome = await claimAndApplyStripeEvent(db, 'row-1', legacyDeps, JST_NOW);

    expect(outcome).toEqual({ status: 'failed', error: 'payload_unparsable' });
  });

  test('ハンドラが例外を投げても failed に確定して tick を止めないべき', async () => {
    state.claimResult = eventRow({
      id: 'evt_1',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', payment_status: 'paid', metadata: { payment_id: 'pay-1' } } },
    });
    seedPayment();
    state.markPaidCalls = [];
    const boom = { ...legacyDeps };
    const { markPaymentPaid } = await import('@line-crm/db');
    vi.mocked(markPaymentPaid).mockRejectedValueOnce(new Error('D1 down'));

    const outcome = await claimAndApplyStripeEvent(db, 'row-1', boom, JST_NOW);

    expect(outcome).toEqual({ status: 'failed', error: 'D1 down' });
    expect(state.resolveCalls[0].status).toBe('failed');
  });
});
