/**
 * リコンシリエーション層 1 (実装要件定義書 §12-5 / §6-6)。
 *
 * webhook のエンドポイント誤設定・購読漏れ・反映失敗で入金が届かないケースを、
 * Stripe 側の Checkout Session を直接照会して 15 分以内に補正する。毎分 tick で
 * 回すのは、6h では上流要件の「15 分以内」を満たせないため。
 *
 * **自動辞退 (§9-2) より先に走らせること** — 未反映入金の救済が後回しになると
 * 「入金は済んでいるのに辞退だけ進む」方向へ倒れる (判断 #19 の実行順)。
 */

import {
  clearPaymentSession,
  jstNow,
  jstOffsetFrom,
  listPaymentsForPriorityReconciliation,
  listPaymentsForReconciliation,
  touchPaymentSessionChecked,
  type PaymentRow,
} from '@line-crm/db';
import {
  PAYMENT_JOB_COST,
  PAYMENT_JOB_LIMIT,
  applyReconciledSession,
  type ApplyStripeEventDeps,
  type PaymentBudget,
} from './payment-webhook.js';
import type { StripeClient } from './stripe-client.js';

export const JUKU_TUITION_PURPOSE = 'juku_tuition';

/** 照会の再選択を許す間隔 (§12-5)。自動辞退の猶予窓の下限を決める */
export const RECONCILE_INTERVAL_MINUTES = 15;

/** expired / canceled を遡って拾う境界。これより古い決着済みは対象外 */
export const RECONCILE_SETTLED_DAYS = 7;

/** 通常枠の 1 tick 上限 (PAYMENT_JOB_LIMIT が唯一の正 — 層 1 は据え置き最優先) */
export const RECONCILE_LIMIT = PAYMENT_JOB_LIMIT.reconcile;

/**
 * 優先枠の上限 (判断 #15)。自動辞退候補は通常上限の外で全件照会する — 順番待ちで
 * 実効一巡が「周期 + 待ち」に伸びると猶予窓を踏み越えるため。超過は警告に出し、
 * 窓の実効延長として §12-2 ③ で可視化する
 */
export const RECONCILE_PRIORITY_LIMIT = PAYMENT_JOB_LIMIT.reconcilePriority;

export interface PaymentReconcileResult {
  /** 照会した件数 (優先枠 + 通常枠) */
  checked: number;
  /** 未反映だった入金を paid にした件数 */
  recovered: number;
  /** Stripe 側で失効していて Session 欄をクリアした件数 */
  cleared: number;
  /** 照会に失敗した件数 (次 tick が拾い直す) */
  failed: number;
  /** 優先枠が上限に当たった (猶予窓が実効的に延びる) */
  priorityCapped: boolean;
  /** 予算切れで次 tick へ回した件数 (§9 の縮退) */
  deferred: number;
}

export interface PaymentReconcileDeps extends ApplyStripeEventDeps {
  stripe: StripeClient;
}

/**
 * 1 行分の照会と補正。**照会したら結果を問わず `session_checked_at` を刻む** —
 * 刻まないと同じ行が毎分再選択され、上限 10 件の枠を占有して他の行が飢える。
 */
async function reconcileOne(
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentReconcileDeps,
  result: PaymentReconcileResult,
  now: string,
): Promise<void> {
  const sessionId = payment.stripe_session_id;
  if (!sessionId) return;

  let session: Record<string, unknown>;
  try {
    session = (await deps.stripe.getCheckoutSession(sessionId)) as unknown as Record<
      string,
      unknown
    >;
  } catch (err) {
    // 429 / 5xx / ネットワーク断。次 tick が拾い直す。checked_at は刻まない —
    // 刻むと障害中の行が 15 分後まで再照会されなくなる
    console.error(`[payment-reconcile] session lookup failed (${payment.id}):`, err);
    result.failed += 1;
    return;
  }

  result.checked += 1;
  await touchPaymentSessionChecked(db, payment.id, now);

  if (session.payment_status === 'paid') {
    // webhook 受信と同じ §5-4 の経路へ流す (検証・2 段 CAS・競合処理を共有する)
    const outcome = await applyReconciledSession(db, payment, session, deps);
    if (outcome.status === 'done') result.recovered += 1;
    else console.warn(`[payment-reconcile] paid apply not completed (${payment.id}):`, outcome);
    return;
  }

  if (session.status === 'expired') {
    // 照会した session id と行の記録が一致する場合だけ消す — 照会中に新しい
    // Session が確定した行の欄を、古い応答で消さない (§5-4 の id 一致規則と同じ)
    if (await clearPaymentSession(db, payment.id, sessionId)) result.cleared += 1;
  }
}

/**
 * 毎分 tick の一巡。優先枠 → 通常枠の順に消費する (判断 #19)。
 *
 * 優先枠は「expired かつ応募が accepted/promoted」= 猶予窓が進行中の自動辞退候補で、
 * 通常上限の外で全件照会する。通常枠は `session_checked_at` 昇順なので、上限が
 * あっても全行が 15 分周期で巡回する。
 */
export async function runPaymentReconcile(
  db: D1Database,
  deps: PaymentReconcileDeps,
  options: { now?: string; limit?: number; priorityLimit?: number; budget?: PaymentBudget } = {},
): Promise<PaymentReconcileResult> {
  const now = options.now ?? jstNow();
  const limit = options.limit ?? RECONCILE_LIMIT;
  const priorityLimit = options.priorityLimit ?? RECONCILE_PRIORITY_LIMIT;
  const budget = options.budget;
  const checkedBefore = jstOffsetFrom(now, -RECONCILE_INTERVAL_MINUTES);
  const settledSince = jstOffsetFrom(now, -RECONCILE_SETTLED_DAYS * 24 * 60);

  const result: PaymentReconcileResult = {
    checked: 0,
    recovered: 0,
    cleared: 0,
    failed: 0,
    priorityCapped: false,
    deferred: 0,
  };

  const priority = await listPaymentsForPriorityReconciliation(db, {
    purpose: JUKU_TUITION_PURPOSE,
    checkedBefore,
    limit: priorityLimit,
  });
  result.priorityCapped = priority.length >= priorityLimit;
  if (result.priorityCapped) {
    console.warn(
      `[payment-reconcile] priority queue hit ${priorityLimit}; auto-withdraw grace effectively extended`,
    );
  }
  for (const [index, payment] of priority.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.reconcile) {
      result.deferred += priority.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.reconcile);
    await reconcileOne(db, payment, deps, result, now);
  }

  // 通常枠。優先枠で照会済みの行は checked_at が今刻まれたので自然に外れる
  const regular = await listPaymentsForReconciliation(db, {
    now,
    checkedBefore,
    settledSince,
    limit,
  });
  for (const [index, payment] of regular.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.reconcile) {
      result.deferred += regular.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.reconcile);
    await reconcileOne(db, payment, deps, result, now);
  }

  return result;
}
