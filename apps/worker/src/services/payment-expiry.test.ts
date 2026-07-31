import { describe, expect, test, beforeEach, vi } from 'vitest';

// ── 期限切れ・自動辞退が叩く DB 関数の fake ──────────────────────────────────
// 選択条件 (live 行の有無・猶予窓・応募状態) は packages/db 側で実 SQLite に対して
// 検証済み。ここでは「2 段に分かれていること」「遷移できない対象を人へ渡すこと」
// という §9 の制御だけを見る。

interface PaymentModel {
  id: string;
  target_id: string;
  due_at: string;
  expired_at: string | null;
}

interface ApplicationModel {
  id: string;
  cohort: string;
  status: string;
  rev: string;
  friend_id: string | null;
  waitlist_rank: number | null;
}

const state = {
  toExpire: [] as PaymentModel[],
  expireFails: new Set<string>(),
  autoWithdrawTargets: [] as PaymentModel[],
  autoWithdrawQuery: null as Record<string, unknown> | null,
  applications: new Map<string, ApplicationModel>(),
  transitionApplied: true,
  transitions: [] as Array<Record<string, unknown>>,
  completedTags: 0,
  integrityNotes: [] as Array<{ paymentId: string; note: string }>,
  // ── リマインド (§9-3) ──
  reminderTargets: [] as Array<PaymentModel & { friend_id: string | null; line_account_id: string }>,
  reminderWindow: null as Record<string, unknown> | null,
  /** claim が通らない決済 (事前抽出後に paid / canceled になったもの) */
  reminderClaimBlocked: new Set<string>(),
  /** claim 後・push 直前に pending でなくなる決済 */
  notPendingAtPush: new Set<string>(),
  pushes: [] as Array<{ to: string; text: string }>,
  pushFails: new Set<string>(),
  notificationResolves: [] as Array<Record<string, unknown>>,
};

vi.mock('@line-crm/db', () => ({
  jstNow: () => '2026-08-20T10:00:00.000+09:00',
  // 実装と同じく JST 壁時計へ直してから書式化する (+09:00 を後付けするだけだと
  // 9 時間ずれた閾値が SQL の辞書順比較に渡る)
  jstOffsetFrom: (base: string, minutes: number) =>
    new Date(new Date(base).getTime() + minutes * 60_000 + 9 * 60 * 60_000)
      .toISOString()
      .slice(0, -1) + '+09:00',
  listPaymentsToExpire: vi.fn(async (_db: unknown, _now: string, limit: number) =>
    state.toExpire.slice(0, limit),
  ),
  expirePayment: vi.fn(async (_db: unknown, id: string) => !state.expireFails.has(id)),
  listPaymentsForAutoWithdraw: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.autoWithdrawQuery = input;
    return state.autoWithdrawTargets.slice(0, input.limit as number);
  }),
  getJukuApplicationById: vi.fn(async (_db: unknown, id: string) => state.applications.get(id) ?? null),
  applyJukuTransition: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.transitions.push(input);
    if (!state.transitionApplied) return { applied: false, tagPendingClaimed: false };
    return { applied: true, tagPendingClaimed: true };
  }),
  recordPaymentIntegrityError: vi.fn(async (_db: unknown, paymentId: string, note: string) => {
    state.integrityNotes.push({ paymentId, note });
  }),
  listPaymentsForReminder: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.reminderWindow = input;
    return state.reminderTargets.slice(0, input.limit as number);
  }),
  getFriendById: vi.fn(async (_db: unknown, id: string) =>
    id ? { id, line_user_id: `U-${id}` } : null,
  ),
  claimPaymentReminderNotification: vi.fn(async (_db: unknown, input: Record<string, unknown>) =>
    state.reminderClaimBlocked.has(input.paymentId as string)
      ? null
      : { id: `notif-${input.paymentId}` },
  ),
  isPaymentStillPending: vi.fn(
    async (_db: unknown, id: string) => !state.notPendingAtPush.has(id),
  ),
  resolvePaymentNotification: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.notificationResolves.push(input);
    return true;
  }),
}));

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    async pushMessage(to: string, messages: Array<{ text: string }>) {
      if (state.pushFails.has(to)) throw new Error('LINE 500');
      state.pushes.push({ to, text: messages[0].text });
    }
  },
}));

vi.mock('./step-delivery.js', () => ({
  buildMessage: (_type: string, text: string) => ({ text }),
}));

vi.mock('./payment-webhook.js', () => ({
  PAYMENT_JOB_COST: {
    apply: 6,
    effects: 20,
    expiry: 1,
    autoWithdraw: 6,
    reconcile: 3,
    reminder: 5,
  },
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
}));

vi.mock('./juku-transition-tags.js', () => ({
  resolveTransitionTagEffect: vi.fn(async () => ({
    effect: { friendId: 'friend-1', tagId: 'tag:withdrawn' },
    warnings: [],
  })),
  completeTransitionTag: vi.fn(async () => {
    state.completedTags += 1;
    return [];
  }),
}));

import {
  PAYMENT_AUTO_WITHDRAW_GRACE_MINUTES,
  PAYMENT_REMINDER_WINDOW_HOURS,
  runPaymentAutoWithdraw,
  runPaymentExpiry,
  runPaymentReminder,
} from './payment-expiry.js';
import { RECONCILE_INTERVAL_MINUTES } from './payment-reconcile.js';

const dbStub = {} as D1Database;
const deps = { push: { defaultAccessToken: 'token', workerUrl: 'https://worker.example' } };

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

function payment(overrides: Partial<PaymentModel> & { id: string }): PaymentModel {
  return {
    target_id: `app-${overrides.id}`,
    due_at: '2026-08-19T23:59:59.000+09:00',
    expired_at: '2026-08-20T09:00:00.000+09:00',
    ...overrides,
  };
}

function application(overrides: Partial<ApplicationModel> & { id: string }): ApplicationModel {
  return {
    cohort: '202610',
    status: 'accepted',
    rev: `rev-${overrides.id}`,
    friend_id: `friend-${overrides.id}`,
    waitlist_rank: null,
    ...overrides,
  };
}

beforeEach(() => {
  state.toExpire = [];
  state.expireFails = new Set();
  state.autoWithdrawTargets = [];
  state.autoWithdrawQuery = null;
  state.applications = new Map();
  state.transitionApplied = true;
  state.transitions = [];
  state.completedTags = 0;
  state.integrityNotes = [];
  state.reminderTargets = [];
  state.reminderWindow = null;
  state.reminderClaimBlocked = new Set();
  state.notPendingAtPush = new Set();
  state.pushes = [];
  state.pushFails = new Set();
  state.notificationResolves = [];
});

describe('猶予窓の下限 (判断 #23)', () => {
  test('猶予窓は層 1 の巡回周期 + 5 分を下回らないべき', () => {
    // 下回ると webhook 欠落時の救済照会が窓内に間に合わず、入金済みの応募者を
    // 自動辞退させてしまう
    expect(PAYMENT_AUTO_WITHDRAW_GRACE_MINUTES).toBeGreaterThanOrEqual(
      RECONCILE_INTERVAL_MINUTES + 5,
    );
  });
});

describe('期限切れ化 (§9-1)', () => {
  test('期限を過ぎた pending を expired へ落とすべき', async () => {
    state.toExpire = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' })];

    const result = await runPaymentExpiry(dbStub);
    expect(result).toEqual({ expired: 2, capped: false, deferred: 0 });
  });

  test('CAS に負けた行は数えないべき (並行 tick との競合)', async () => {
    state.toExpire = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' })];
    state.expireFails = new Set(['pay-2']);

    expect(await runPaymentExpiry(dbStub)).toEqual({ expired: 1, capped: false, deferred: 0 });
  });

  test('上限に当たったら次 tick へ持ち越すべき', async () => {
    state.toExpire = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' })];

    const result = await runPaymentExpiry(dbStub, { limit: 2 });
    expect(result).toEqual({ expired: 2, capped: true, deferred: 0 });
  });

  test('予算が尽きたら残りを次 tick へ持ち越すべき (§9 の縮退)', async () => {
    state.toExpire = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' }), payment({ id: 'pay-3' })];

    const result = await runPaymentExpiry(dbStub, { budget: budgetOf(2) });
    expect(result).toMatchObject({ expired: 2, deferred: 1 });
  });

  test('期限切れ化は応募に触れないべき (辞退は別段)', async () => {
    state.toExpire = [payment({ id: 'pay-1' })];
    await runPaymentExpiry(dbStub);

    expect(state.transitions).toEqual([]);
  });
});

describe('自動辞退 (§9-2)', () => {
  test('猶予窓を差し引いた境界で対象を問い合わせるべき', async () => {
    await runPaymentAutoWithdraw(dbStub, deps);

    expect(state.autoWithdrawQuery).toMatchObject({ purpose: 'juku_tuition' });
    // now (10:00) − 20 分 = 09:40 より前に expired 化した行だけが対象
    expect(state.autoWithdrawQuery!.graceBefore).toBe('2026-08-20T09:40:00.000+09:00');
  });

  test('対象を辞退させ、辞退タグを同じ遷移で完遂すべき', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' })];
    state.applications.set('app-pay-1', application({ id: 'app-pay-1' }));

    const result = await runPaymentAutoWithdraw(dbStub, deps);

    expect(result).toMatchObject({ withdrawn: 1, deferred: 0 });
    expect(state.transitions[0]).toMatchObject({
      id: 'app-pay-1',
      toStatus: 'withdrawn',
      expectedRev: 'rev-app-pay-1',
      actorName: 'system',
    });
    // `塾<期>_辞退` を 6 時間後の自己修復まで遅らせない
    expect(state.completedTags).toBe(1);
  });

  test('遷移の根拠を detail に残すべき', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' })];
    state.applications.set('app-pay-1', application({ id: 'app-pay-1' }));

    await runPaymentAutoWithdraw(dbStub, deps);

    expect(JSON.parse(state.transitions[0].detail as string)).toMatchObject({
      from: 'accepted',
      to: 'withdrawn',
      source: 'payment_expiry',
      paymentId: 'pay-1',
    });
  });

  test('遷移表に載らない応募には触れず次 tick へ回すべき', async () => {
    // 選択条件と実行の間に応募が動いた場合
    state.autoWithdrawTargets = [payment({ id: 'pay-1' })];
    state.applications.set('app-pay-1', application({ id: 'app-pay-1', status: 'withdrawn' }));

    const result = await runPaymentAutoWithdraw(dbStub, deps);

    expect(result).toMatchObject({ withdrawn: 0, deferred: 1 });
    expect(state.transitions).toEqual([]);
  });

  test('楽観競合は失敗として数え、タグを完遂しないべき', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' })];
    state.applications.set('app-pay-1', application({ id: 'app-pay-1' }));
    state.transitionApplied = false;

    const result = await runPaymentAutoWithdraw(dbStub, deps);

    expect(result).toMatchObject({ withdrawn: 0, deferred: 1 });
    expect(state.completedTags).toBe(0);
  });

  test('応募が見つからない対象は integrity に残すべき', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' })];

    const result = await runPaymentAutoWithdraw(dbStub, deps);

    expect(result).toMatchObject({ withdrawn: 0, deferred: 1 });
    expect(state.integrityNotes[0]).toMatchObject({ paymentId: 'pay-1' });
  });

  test('予算が尽きたら辞退を止めて次 tick へ持ち越すべき (§9 の縮退)', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' })];
    state.applications.set('app-pay-1', application({ id: 'app-pay-1' }));
    state.applications.set('app-pay-2', application({ id: 'app-pay-2' }));

    const result = await runPaymentAutoWithdraw(dbStub, deps, { budget: budgetOf(6) });

    expect(result).toMatchObject({ withdrawn: 1, budgetDeferred: 1 });
    expect(state.transitions.length).toBe(1);
  });

  test('1 件の失敗が残りの辞退を止めないべき', async () => {
    state.autoWithdrawTargets = [payment({ id: 'pay-1' }), payment({ id: 'pay-2' })];
    state.applications.set('app-pay-2', application({ id: 'app-pay-2', status: 'promoted' }));

    const result = await runPaymentAutoWithdraw(dbStub, deps);

    expect(result).toMatchObject({ withdrawn: 1, deferred: 1 });
    expect(state.transitions[0]).toMatchObject({ id: 'app-pay-2' });
  });
});

describe('入金リマインド (§9-3)', () => {
  const reminderDeps = { accessTokenFor: async () => 'token' };

  function reminderTarget(id: string) {
    return {
      ...payment({ id, due_at: '2026-08-21T09:00:00.000+09:00' }),
      friend_id: `friend-${id}`,
      line_account_id: 'acc-1',
    };
  }

  test('窓内の未入金へ 1 通送り、期限を本文に含めるべき', async () => {
    state.reminderTargets = [reminderTarget('p1')];

    const result = await runPaymentReminder(dbStub, reminderDeps);

    expect(result).toMatchObject({ sent: 1, failed: 0, skipped: 0 });
    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0].to).toBe('U-friend-p1');
    expect(state.pushes[0].text).toContain('2026年8月21日 09:00');
    expect(state.notificationResolves[0]).toMatchObject({ result: 'success' });
  });

  test('抽出窓は now から 24 時間先までであるべき', async () => {
    await runPaymentReminder(dbStub, reminderDeps);

    expect(PAYMENT_REMINDER_WINDOW_HOURS).toBe(24);
    expect(state.reminderWindow).toMatchObject({
      now: '2026-08-20T10:00:00.000+09:00',
      windowEnd: '2026-08-21T10:00:00.000+09:00',
    });
  });

  test('claim が通らなければ送らないべき (事前抽出後の入金・取消)', async () => {
    state.reminderTargets = [reminderTarget('p1')];
    state.reminderClaimBlocked.add('p1');

    const result = await runPaymentReminder(dbStub, reminderDeps);

    expect(result).toMatchObject({ sent: 0, skipped: 1 });
    expect(state.pushes).toEqual([]);
  });

  test('push 直前に pending でなくなったら中止して failed で残すべき', async () => {
    // claim から push までの数百 ms に入金が入り得る。「未入金です」を送らない
    state.reminderTargets = [reminderTarget('p1')];
    state.notPendingAtPush.add('p1');

    const result = await runPaymentReminder(dbStub, reminderDeps);

    expect(result).toMatchObject({ sent: 0, skipped: 1 });
    expect(state.pushes).toEqual([]);
    expect(state.notificationResolves[0]).toMatchObject({ result: 'failed' });
  });

  test('push 失敗は failed で確定させ、自動再送はしないべき', async () => {
    state.reminderTargets = [reminderTarget('p1')];
    state.pushFails.add('U-friend-p1');

    const result = await runPaymentReminder(dbStub, reminderDeps);

    expect(result).toMatchObject({ sent: 0, failed: 1 });
    expect(state.notificationResolves[0]).toMatchObject({ result: 'failed' });
  });

  test('友だち未紐づけは送らずに数えるべき', async () => {
    state.reminderTargets = [{ ...reminderTarget('p1'), friend_id: null }];

    const result = await runPaymentReminder(dbStub, reminderDeps);

    expect(result).toMatchObject({ sent: 0, skipped: 1 });
    expect(state.pushes).toEqual([]);
  });

  test('予算が尽きたら残りを次 tick へ回すべき', async () => {
    state.reminderTargets = [reminderTarget('p1'), reminderTarget('p2'), reminderTarget('p3')];

    // 件数上限ではなく**予算**での打ち切りを見るテストなので、limit は明示して
    // PAYMENT_JOB_LIMIT.reminder の値から切り離す (予算 5 は 1 件 (cost 5) で尽きる)
    const result = await runPaymentReminder(dbStub, reminderDeps, { budget: budgetOf(5), limit: 3 });

    expect(result.sent).toBe(1);
    expect(result.budgetDeferred).toBe(2);
  });
});
