/**
 * 期限切れ化と自動辞退 (実装要件定義書 §9)。
 *
 * **2 段に分かれているのが要点**。期限切れ化 (§9-1) と自動辞退 (§9-2) は「配席を
 * 永久に解放しない事態を防ぐ」1 つの業務単位だが、tick 内では別段で走らせ、間に
 * リコンシリエーション層 1 の救済照会を挟む (判断 #19 の実行順)。順序をマージン
 * 頼みにすると、締切直後の混雑時に「入金未反映のまま辞退だけ進む」方向へ倒れる。
 *
 * リマインド (§9-3・M-B1) も同じ tick に載る。期限「前」の未入金が対象なので
 * 期限切れ化・自動辞退とは対象が重ならず、実行順は結果に影響しない。
 */

import {
  applyJukuTransition,
  claimPaymentReminderNotification,
  expirePayment,
  getFriendById,
  getJukuApplicationById,
  isPaymentStillPending,
  jstNow,
  jstOffsetFrom,
  listPaymentsForAutoWithdraw,
  listPaymentsForReminder,
  listPaymentsToExpire,
  recordPaymentIntegrityError,
  resolvePaymentNotification,
} from '@line-crm/db';
import { canTransition, effectsFor } from './juku-state.js';
import { RECONCILE_INTERVAL_MINUTES } from './payment-reconcile.js';
import { PAYMENT_JOB_COST, PAYMENT_JOB_LIMIT, type PaymentBudget } from './payment-webhook.js';
import { completeTransitionTag, resolveTransitionTagEffect } from './juku-transition-tags.js';
import type { ImmediatePushContext } from './immediate-first-step.js';

export const JUKU_TUITION_PURPOSE = 'juku_tuition';

/**
 * 自動辞退の猶予窓 (判断 #23)。expired 化から この分数 が経つまで辞退させない。
 *
 * 3-D セキュア等で締切直前に開始された支払いの `checkout.session.completed` 到着を
 * 待つためで、**層 1 の巡回周期 (RECONCILE_INTERVAL_MINUTES) より長くなければ
 * ならない** — 窓が周期より短いと、webhook 欠落時の救済照会が窓内に間に合わず、
 * 入金済みの応募者を辞退させてしまう。下限の assert はテストが持つ。
 */
export const PAYMENT_AUTO_WITHDRAW_GRACE_MINUTES = 20;

// 1 tick の件数上限は PAYMENT_JOB_LIMIT (RT-P2-2 の再導出・唯一の正) から引く。
// Σ(limit×cost) ≤ 300 を満たすので、取りこぼしは次 tick へ持ち越すだけ (毎分 tick)
export const PAYMENT_EXPIRY_LIMIT = PAYMENT_JOB_LIMIT.expiry;
export const PAYMENT_AUTO_WITHDRAW_LIMIT = PAYMENT_JOB_LIMIT.autoWithdraw;

export interface PaymentExpiryResult {
  /** expired へ落とした件数 */
  expired: number;
  /** 上限に当たって次 tick へ持ち越した可能性がある */
  capped: boolean;
  /** 予算切れで次 tick へ回した件数 (§9 の縮退) */
  deferred: number;
}

/**
 * §9-1。期限を過ぎた pending を expired へ落とす。
 *
 * `expired_at` は状態遷移と同じ文で刻む (db 側)。`updated_at` を猶予窓の起点に
 * 流用すると、Session 欄クリア・integrity 書き込み・層 1 の照会でも動いてしまい、
 * 窓が再スタートし続けて自動辞退が恒久停止する。
 */
export async function runPaymentExpiry(
  db: D1Database,
  options: { now?: string; limit?: number; budget?: PaymentBudget } = {},
): Promise<PaymentExpiryResult> {
  const now = options.now ?? jstNow();
  const limit = options.limit ?? PAYMENT_EXPIRY_LIMIT;
  const budget = options.budget;

  const targets = await listPaymentsToExpire(db, now, limit);
  let expired = 0;
  let deferred = 0;
  for (const [index, target] of targets.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.expiry) {
      deferred = targets.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.expiry);
    if (await expirePayment(db, target.id, now)) expired += 1;
  }
  if (targets.length >= limit) {
    console.warn(`[payment-expiry] hit per-tick limit (${limit}); remainder deferred to next tick`);
  }
  return { expired, capped: targets.length >= limit, deferred };
}

// ─── §9-3 入金リマインド (M-B1) ──────────────────────────────────────────────

/** 期限の何時間前から送るか (§9-3 の「now 〜 now+24h」) */
export const PAYMENT_REMINDER_WINDOW_HOURS = 24;

/** 1 tick の件数上限は PAYMENT_JOB_LIMIT (RT-P2-2 の再導出・唯一の正) から引く */
export const PAYMENT_REMINDER_LIMIT = PAYMENT_JOB_LIMIT.reminder;

/** 文面は固定 (判断 #10)。テンプレート化は将来 */
const REMINDER_TEXT = (dueAt: string) =>
  `受講料のお支払い期限が近づいています。\n期限: ${formatJstForHuman(dueAt)}\n\n` +
  `期限までにお支払いが確認できない場合、お席の確保ができなくなります。\n` +
  `お手元の決済リンクからお手続きをお願いします。`;

/** 保存書式 (`+09:00` 付き) を人が読む形へ。時刻は JST のまま扱う */
function formatJstForHuman(jst: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(jst);
  if (!match) return jst;
  const [, y, mo, d, h, mi] = match;
  return `${y}年${Number(mo)}月${Number(d)}日 ${h}:${mi}`;
}

export interface PaymentReminderResult {
  sent: number;
  failed: number;
  /** claim できなかった (先に入金・取消された等) */
  skipped: number;
  budgetDeferred: number;
}

export interface PaymentReminderDeps {
  accessTokenFor(lineAccountId: string): Promise<string>;
}

/**
 * §9-3。期限 24 時間前の未入金にリマインドを 1 通だけ送る。
 *
 * 1 決済 1 通は `UNIQUE(payment_id,'reminder')` と候補抽出の NOT EXISTS の二重で
 * 固定される。**claim も push 直前も `pending` を確かめる** — 事前抽出のあとに
 * 入金・取消された決済へ「未入金です」を送らないため。
 */
export async function runPaymentReminder(
  db: D1Database,
  deps: PaymentReminderDeps,
  options: { now?: string; limit?: number; budget?: PaymentBudget } = {},
): Promise<PaymentReminderResult> {
  const now = options.now ?? jstNow();
  const limit = options.limit ?? PAYMENT_REMINDER_LIMIT;
  const budget = options.budget;
  const windowEnd = jstOffsetFrom(now, PAYMENT_REMINDER_WINDOW_HOURS * 60);

  const targets = await listPaymentsForReminder(db, { now, windowEnd, limit });
  const result: PaymentReminderResult = { sent: 0, failed: 0, skipped: 0, budgetDeferred: 0 };

  for (const [index, payment] of targets.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.reminder) {
      result.budgetDeferred = targets.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.reminder);

    if (!payment.friend_id) {
      result.skipped += 1;
      continue;
    }
    const friend = await getFriendById(db, payment.friend_id);
    if (!friend?.line_user_id) {
      result.skipped += 1;
      continue;
    }

    const content = REMINDER_TEXT(payment.due_at);
    const claimed = await claimPaymentReminderNotification(db, {
      paymentId: payment.id,
      kind: 'reminder',
      sentFriendId: friend.id,
      sentLineUserId: friend.line_user_id,
      renderedContent: content,
      now,
      windowEnd,
    });
    if (!claimed) {
      result.skipped += 1;
      continue;
    }

    // claim から push までの数百 ms に入金が入り得る
    if (!(await isPaymentStillPending(db, payment.id))) {
      await resolvePaymentNotification(db, {
        notificationId: claimed.id,
        result: 'failed',
        failureReason: '送信直前に決済の状態が変わったため中止しました',
      });
      result.skipped += 1;
      continue;
    }

    let pushed = false;
    let failure: string | null = null;
    try {
      const { LineClient } = await import('@line-crm/line-sdk');
      const { buildMessage } = await import('./step-delivery.js');
      const accessToken = await deps.accessTokenFor(payment.line_account_id);
      await new LineClient(accessToken).pushMessage(friend.line_user_id, [
        buildMessage('text', content),
      ]);
      pushed = true;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      console.error('payment-reminder push failed:', err);
    }

    await resolvePaymentNotification(db, {
      notificationId: claimed.id,
      result: pushed ? 'success' : 'failed',
      failureReason: failure,
    });
    if (pushed) result.sent += 1;
    else result.failed += 1;
  }

  if (targets.length >= limit) {
    console.warn(`[payment-reminder] hit per-tick limit (${limit}); remainder deferred`);
  }
  return result;
}

export interface PaymentAutoWithdrawResult {
  withdrawn: number;
  /** 遷移できずに次 tick へ回した件数 */
  deferred: number;
  capped: boolean;
  /** 予算切れで次 tick へ回した件数 (§9 の縮退) */
  budgetDeferred: number;
}

export interface PaymentAutoWithdrawDeps {
  push: ImmediatePushContext;
}

/**
 * §9-2。期限切れのまま猶予窓を過ぎた応募を辞退させる。
 *
 * 対象の絞り込み (live 行が無い / 猶予窓経過 / 応募が accepted・promoted のまま) は
 * すべて DB 側の 1 文に畳み込んである — 再発行済みの応募を旧 expired 行を根拠に
 * 辞退させないため。
 *
 * **この関数は層 1 の救済照会より後に呼ぶこと**。猶予中に `expired → paid` の救済が
 * 効けば live 行条件で対象から自然に外れる。
 */
export async function runPaymentAutoWithdraw(
  db: D1Database,
  deps: PaymentAutoWithdrawDeps,
  options: { now?: string; limit?: number; budget?: PaymentBudget } = {},
): Promise<PaymentAutoWithdrawResult> {
  const now = options.now ?? jstNow();
  const limit = options.limit ?? PAYMENT_AUTO_WITHDRAW_LIMIT;
  const budget = options.budget;
  const graceBefore = jstOffsetFrom(now, -PAYMENT_AUTO_WITHDRAW_GRACE_MINUTES);

  const targets = await listPaymentsForAutoWithdraw(db, {
    purpose: JUKU_TUITION_PURPOSE,
    graceBefore,
    limit,
  });

  const result: PaymentAutoWithdrawResult = {
    withdrawn: 0,
    deferred: 0,
    capped: targets.length >= limit,
    budgetDeferred: 0,
  };

  for (const [index, payment] of targets.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.autoWithdraw) {
      result.budgetDeferred = targets.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.autoWithdraw);
    const application = await getJukuApplicationById(db, payment.target_id);
    if (!application) {
      result.deferred += 1;
      await recordPaymentIntegrityError(db, payment.id, '自動辞退の対象応募が見つかりません');
      continue;
    }
    if (!canTransition(application.status, 'withdraw')) {
      // 選択条件と実行の間に応募が動いた。次 tick で選択条件から外れる
      result.deferred += 1;
      continue;
    }

    // 遷移経路の共通規則どおりタグ副作用を同梱する — `塾<期>_辞退` を 6 時間後の
    // 自己修復まで遅らせない
    const tagEffect = await resolveTransitionTagEffect(db, application, 'withdrawn');
    const { applied, tagPendingClaimed } = await applyJukuTransition(db, {
      id: application.id,
      expectedRev: application.rev,
      toStatus: 'withdrawn',
      effects: effectsFor(application.status, 'withdrawn', {}),
      cohort: application.cohort,
      currentWaitlistRank: application.waitlist_rank,
      classCode: null,
      rejectionReason: null,
      reason: '入金期限までにお支払いが確認できなかったため自動辞退',
      actorStaffId: null,
      actorName: 'system',
      detail: JSON.stringify({
        from: application.status,
        to: 'withdrawn',
        source: 'payment_expiry',
        paymentId: payment.id,
        dueAt: payment.due_at,
        expiredAt: payment.expired_at,
      }),
      tagEffect: tagEffect.effect,
    });

    if (!applied) {
      // 楽観競合。次 tick が拾い直す (完遂は毎分の再検出が保証する)
      result.deferred += 1;
      continue;
    }
    await completeTransitionTag(db, tagEffect.effect, tagPendingClaimed, deps.push);
    result.withdrawn += 1;
  }

  if (result.capped) {
    console.warn(
      `[payment-auto-withdraw] hit per-tick limit (${limit}); remainder deferred to next tick`,
    );
  }
  return result;
}
