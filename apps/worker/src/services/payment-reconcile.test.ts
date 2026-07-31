import { describe, expect, test, beforeEach, vi } from 'vitest';

// ── 層 1 が叩く DB / Stripe の fake ──────────────────────────────────────────
// 候補の選択条件 (session_checked_at 昇順・7 日遡り・優先枠) は packages/db 側で
// 実 SQLite に対して検証済み。ここでは「照会したら必ず刻む」「paid を §5-4 の
// 経路へ流す」「失効は id 一致でだけ消す」という §12-5 の制御を見る。

interface PaymentModel {
  id: string;
  stripe_session_id: string | null;
  status: string;
}

const state = {
  priority: [] as PaymentModel[],
  regular: [] as PaymentModel[],
  priorityQuery: null as Record<string, unknown> | null,
  regularQuery: null as Record<string, unknown> | null,
  touched: [] as string[],
  cleared: [] as Array<{ paymentId: string; expectedSessionId: string }>,
  clearApplied: true,
  sessions: new Map<string, Record<string, unknown>>(),
  lookupFailures: new Set<string>(),
  applied: [] as Array<{ paymentId: string; sessionId: string }>,
  applyOutcome: { status: 'done' } as Record<string, unknown>,
};

vi.mock('@line-crm/db', () => ({
  jstNow: () => '2026-08-20T10:00:00.000+09:00',
  jstOffsetFrom: (base: string, minutes: number) =>
    new Date(new Date(base).getTime() + minutes * 60_000 + 9 * 60 * 60_000)
      .toISOString()
      .slice(0, -1) + '+09:00',
  listPaymentsForPriorityReconciliation: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.priorityQuery = input;
    return state.priority.slice(0, input.limit as number);
  }),
  listPaymentsForReconciliation: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.regularQuery = input;
    return state.regular.slice(0, input.limit as number);
  }),
  touchPaymentSessionChecked: vi.fn(async (_db: unknown, paymentId: string) => {
    state.touched.push(paymentId);
  }),
  clearPaymentSession: vi.fn(
    async (_db: unknown, paymentId: string, expectedSessionId: string) => {
      state.cleared.push({ paymentId, expectedSessionId });
      return state.clearApplied;
    },
  ),
}));

vi.mock('./payment-webhook.js', () => ({
  PAYMENT_JOB_COST: { apply: 6, effects: 20, expiry: 1, autoWithdraw: 6, reconcile: 3 },
  PAYMENT_JOB_LIMIT: {
    apply: 10,
    effects: 2,
    expiry: 20,
    rescueEffects: 1,
    autoWithdraw: 2,
    reminder: 2,
    resultUrl: 5,
    reconcile: 10,
    reconcilePriority: 30,
  },
  applyReconciledSession: vi.fn(
    async (_db: unknown, payment: PaymentModel, session: Record<string, unknown>) => {
      state.applied.push({ paymentId: payment.id, sessionId: session.id as string });
      return state.applyOutcome;
    },
  ),
}));

import { RECONCILE_PRIORITY_LIMIT, runPaymentReconcile } from './payment-reconcile.js';

const dbStub = {} as D1Database;

const stripe = {
  getCheckoutSession: async (sessionId: string) => {
    if (state.lookupFailures.has(sessionId)) throw new Error('Stripe 5xx');
    return state.sessions.get(sessionId) ?? { id: sessionId, status: 'open', payment_status: 'unpaid' };
  },
} as never;

const deps = { stripe };

/** 予算の fake。残量を任意に固定して縮退の分岐だけを見る */
function budgetOf(remaining: number) {
  let left = remaining;
  return {
    get remaining() {
      return left;
    },
    consume(n: number) {
      left = Math.max(0, left - n);
    },
  };
}

function payment(id: string, sessionId: string | null = `cs_${id}`): PaymentModel {
  return { id, stripe_session_id: sessionId, status: 'pending' };
}

beforeEach(() => {
  state.priority = [];
  state.regular = [];
  state.priorityQuery = null;
  state.regularQuery = null;
  state.touched = [];
  state.cleared = [];
  state.clearApplied = true;
  state.sessions = new Map();
  state.lookupFailures = new Set();
  state.applied = [];
  state.applyOutcome = { status: 'done' };
});

describe('候補の選択 (§12-5)', () => {
  test('15 分より前に照会した行だけを対象にすべき', async () => {
    await runPaymentReconcile(dbStub, deps);

    expect(state.regularQuery!.checkedBefore).toBe('2026-08-20T09:45:00.000+09:00');
    expect(state.priorityQuery!.checkedBefore).toBe('2026-08-20T09:45:00.000+09:00');
  });

  test('決着済みは直近 7 日まで遡って拾うべき', async () => {
    await runPaymentReconcile(dbStub, deps);

    expect(state.regularQuery!.settledSince).toBe('2026-08-13T10:00:00.000+09:00');
  });

  test('優先枠を通常枠より先に照会すべき (猶予窓を踏み越えさせない)', async () => {
    state.priority = [payment('pri-1')];
    state.regular = [payment('reg-1')];

    await runPaymentReconcile(dbStub, deps);

    expect(state.touched).toEqual(['pri-1', 'reg-1']);
  });

  test('優先枠が上限に当たったら警告を残すべき', async () => {
    state.priority = Array.from({ length: RECONCILE_PRIORITY_LIMIT + 1 }, (_, i) =>
      payment(`pri-${i}`),
    );

    const result = await runPaymentReconcile(dbStub, deps);
    expect(result.priorityCapped).toBe(true);
  });
});

describe('照会の結果 (§12-5)', () => {
  test('未反映の入金を §5-4 の経路へ流すべき', async () => {
    state.regular = [payment('pay-1')];
    state.sessions.set('cs_pay-1', {
      id: 'cs_pay-1',
      status: 'complete',
      payment_status: 'paid',
    });

    const result = await runPaymentReconcile(dbStub, deps);

    expect(state.applied).toEqual([{ paymentId: 'pay-1', sessionId: 'cs_pay-1' }]);
    expect(result.recovered).toBe(1);
  });

  test('未決済でも照会したら刻むべき (同じ行の毎分再選択を防ぐ)', async () => {
    state.regular = [payment('pay-1')];

    const result = await runPaymentReconcile(dbStub, deps);

    expect(state.touched).toEqual(['pay-1']);
    expect(state.applied).toEqual([]);
    expect(result).toMatchObject({ checked: 1, recovered: 0, cleared: 0 });
  });

  test('Stripe 側で失効していたら Session 欄を id 一致でクリアすべき', async () => {
    state.regular = [payment('pay-1')];
    state.sessions.set('cs_pay-1', {
      id: 'cs_pay-1',
      status: 'expired',
      payment_status: 'unpaid',
    });

    const result = await runPaymentReconcile(dbStub, deps);

    // 照会中に新 Session が確定した行の欄を旧応答で消さない
    expect(state.cleared).toEqual([{ paymentId: 'pay-1', expectedSessionId: 'cs_pay-1' }]);
    expect(result.cleared).toBe(1);
  });

  test('欄クリアが id 不一致で 0 行なら件数に数えないべき', async () => {
    state.regular = [payment('pay-1')];
    state.sessions.set('cs_pay-1', { id: 'cs_pay-1', status: 'expired', payment_status: 'unpaid' });
    state.clearApplied = false;

    const result = await runPaymentReconcile(dbStub, deps);
    expect(result.cleared).toBe(0);
  });

  test('照会が失敗した行は刻まず次 tick へ回すべき', async () => {
    // 刻むと障害中の行が 15 分後まで再照会されなくなる
    state.regular = [payment('pay-1'), payment('pay-2')];
    state.lookupFailures = new Set(['cs_pay-1']);

    const result = await runPaymentReconcile(dbStub, deps);

    expect(state.touched).toEqual(['pay-2']);
    expect(result).toMatchObject({ checked: 1, failed: 1 });
  });

  test('paid の反映が完了しなかったら recovered に数えないべき', async () => {
    state.regular = [payment('pay-1')];
    state.sessions.set('cs_pay-1', { id: 'cs_pay-1', status: 'complete', payment_status: 'paid' });
    state.applyOutcome = { status: 'failed', error: '金額が一致しません' };

    const result = await runPaymentReconcile(dbStub, deps);
    expect(result.recovered).toBe(0);
  });

  test('予算が尽きたら照会を止めて次 tick へ持ち越すべき (§9 の縮退)', async () => {
    state.regular = [payment('pay-1'), payment('pay-2'), payment('pay-3')];

    const result = await runPaymentReconcile(dbStub, deps, { budget: budgetOf(6) });

    expect(state.touched).toEqual(['pay-1', 'pay-2']);
    expect(result.deferred).toBe(1);
  });

  test('Session 未発行の行は照会しないべき', async () => {
    state.regular = [payment('pay-1', null)];

    const result = await runPaymentReconcile(dbStub, deps);

    expect(state.touched).toEqual([]);
    expect(result.checked).toBe(0);
  });
});
