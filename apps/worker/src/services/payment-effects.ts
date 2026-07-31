/**
 * 入金後の後続作用 (実装要件定義書 §8)。
 *
 * paid になった決済 1 件につき「受講確定 → 入金済みタグ → 完了通知 → cv_fire」を
 * at-least-once で完遂する。起動は paid 遷移直後の waitUntil と毎分 cron の 2 経路で、
 * 同じ claim を奪い合う — 完遂保証は cron 側が持ち、waitUntil は体感速度のための
 * 先回りでしかない。
 *
 * 各ステップは個別に冪等。再走で遷移・タグ・通知が増えないことが前提で、cv_fire だけ
 * stuck 回収の再走で二重発火し得る (at-least-once — 受け手が payment_id で dedup する)。
 */

import {
  PAYMENT_EFFECTS_MAX_ATTEMPTS,
  applyJukuTransition,
  claimPaymentCvFire,
  claimPaymentNotification,
  claimPaymentEffects,
  ensureTagByName,
  getJukuApplicationById,
  getPaymentById,
  listPaymentsForEffects,
  recordPaymentIntegrityError,
  recoverStuckPaymentEffects,
  resolvePaymentEffects,
  resolvePaymentNotification,
  type PaymentRow,
} from '@line-crm/db';
import { canTransition, effectsFor } from './juku-state.js';
import { attachFunnelTag, jukuTagName } from './juku-funnel-tags.js';
import { completeTransitionTag, resolveTransitionTagEffect } from './juku-transition-tags.js';
import { PAYMENT_JOB_COST, type PaymentBudget } from './payment-webhook.js';
import type { ImmediatePushContext } from './immediate-first-step.js';

/** 決済完了通知の文面 (判断 #10。テンプレート化は将来) */
const PAID_NOTIFICATION_TEXT =
  'ご入金を確認しました。受講が確定しましたので、当日までお待ちください。';

const PAID_NOTIFICATION_TEXT_WITH_RESULT = (resultUrl: string) =>
  `${PAID_NOTIFICATION_TEXT}\n\n診断結果の完全版はこちらからご覧いただけます。\n${resultUrl}`;

export interface PaymentEffectsDeps {
  push: ImmediatePushContext;
  /** 完了通知の push に使う。OA 個別トークンは呼び出し側が解決して渡す */
  accessTokenFor(lineAccountId: string): Promise<string>;
  /** event-bus の fireEvent をそのまま渡せる形 (互換 handler と同じ呼び出し規約) */
  fireEvent(
    db: D1Database,
    eventType: string,
    payload: { friendId: string; eventData: Record<string, unknown> },
    lineAccessToken?: string,
    lineAccountId?: string | null,
  ): Promise<void>;
  /**
   * §11-5 のオンデマンド個別照会。**M-A7 が供給する** — 未配線の間は「取り込み済みの
   * 結果があれば同梱、無ければ同梱なし」に縮退する (§8-2 (c) の「取り込みを待って
   * 通知を遅らせない」の範囲内)。C6a の inline push は発火させないこと。
   */
  fetchDiagnosisResultUrl?(db: D1Database, applicationId: string): Promise<string | null>;
}

/** handler の帰結。恒久条件は failed にせず done で終端させる (§8-1 の終端規則) */
interface EffectsOutcome {
  /** 記録すべき整合エラー。空でなければ integrity_error に書く */
  integrityNotes: string[];
  /** 一時失敗。true なら failed + 自動リトライへ */
  retryable: boolean;
}

export type PaymentEffectsHandler = (
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentEffectsDeps,
) => Promise<EffectsOutcome>;

/** purpose 別 handler の登録は 1 か所 (§5-3 末尾。追加 = エントリ 1 行) */
export const PAYMENT_EFFECTS_HANDLERS: Record<string, PaymentEffectsHandler> = {
  juku_tuition: runJukuTuitionEffects,
};

/**
 * 返金の割り込み検知 (§5-4)。claim 直後と各外部作用の直前に呼ぶ。
 * `paid` でなくなっていたら残ステップを中断する — 受講確定・タグ・完了通知を
 * 返金後に自動実行しない。
 */
async function stillPaid(db: D1Database, paymentId: string): Promise<boolean> {
  const row = await getPaymentById(db, paymentId);
  return row?.status === 'paid';
}

const REFUND_INTERRUPT_NOTE = '後続作用の実行中に返金が割り込んだため残りを中断しました';

// ─── juku_tuition handler (§8-2) ────────────────────────────────────────────

async function runJukuTuitionEffects(
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentEffectsDeps,
): Promise<EffectsOutcome> {
  const integrityNotes: string[] = [];

  const application = await getJukuApplicationById(db, payment.target_id);
  if (!application) {
    // 応募が消えている = リトライで状況が変わらない恒久条件
    return { integrityNotes: ['入金に対応する応募が見つかりません'], retryable: false };
  }

  // (a) accepted / promoted → confirmed。遷移不能なら (c) を抑止して残りを続ける
  const confirmed = await confirmApplication(db, payment, deps);
  integrityNotes.push(...confirmed.integrityNotes);
  // 返金割り込みで中断しても、確定前に積んだ事由 (調査起点) を落とさない (P2-C8)
  if (confirmed.interrupted) {
    return { integrityNotes: [...integrityNotes, REFUND_INTERRUPT_NOTE], retryable: false };
  }
  // rev 競合の残余は一時失敗。受講確定を飛ばしたまま先へ進めない
  if (confirmed.retryable) return { integrityNotes, retryable: true };

  // (b) 塾<期>_入金済みタグ
  if (!(await stillPaid(db, payment.id))) {
    return { integrityNotes: [...integrityNotes, REFUND_INTERRUPT_NOTE], retryable: false };
  }
  const tagged = await attachPaidTag(db, payment, application.cohort, deps);
  if (!tagged.ok) return { integrityNotes, retryable: true };

  // (c) 決済完了通知。(a) が遷移できなかった場合は自動送信しない
  if (confirmed.notifiable) {
    if (!(await stillPaid(db, payment.id))) {
      return { integrityNotes: [...integrityNotes, REFUND_INTERRUPT_NOTE], retryable: false };
    }
    const notified = await sendPaidNotification(db, payment, deps);
    integrityNotes.push(...notified.integrityNotes);
    if (!notified.ok) return { integrityNotes, retryable: true };
  }

  // (d) cv_fire
  if (!(await stillPaid(db, payment.id))) {
    return { integrityNotes: [...integrityNotes, REFUND_INTERRUPT_NOTE], retryable: false };
  }
  // 発火は at-most-once (RT-P2-3・4)。失敗しても retryable にしない — 再走で
  // 再発火させない代わりに、失敗は integrity note で人に渡す (併合は P2-C3)
  const fireNote = await fireConversion(db, payment, deps);
  if (fireNote) integrityNotes.push(fireNote);

  return { integrityNotes, retryable: false };
}

/**
 * (a) 受講確定。rev は読み直して最大 3 回まで競合リトライする。
 *
 * 既に confirmed なら成功扱い。withdrawn 等で遷移表に載らない場合は恒久条件なので
 * integrity に記録して先へ進み、**完了通知だけは抑止する** — 辞退済みの応募者に
 * 「受講が確定しました」を送らないため。
 */
async function confirmApplication(
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentEffectsDeps,
): Promise<{
  integrityNotes: string[];
  notifiable: boolean;
  interrupted: boolean;
  retryable: boolean;
}> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const application = await getJukuApplicationById(db, payment.target_id);
    if (!application) {
      return {
        integrityNotes: ['入金に対応する応募が見つかりません'],
        notifiable: false,
        interrupted: false,
        retryable: false,
      };
    }
    if (application.status === 'confirmed') {
      return { integrityNotes: [], notifiable: true, interrupted: false, retryable: false };
    }
    if (!canTransition(application.status, 'confirm')) {
      return {
        integrityNotes: [
          `入金済みですが応募が ${application.status} のため受講確定に遷移できません`,
        ],
        notifiable: false,
        interrupted: false,
        retryable: false,
      };
    }
    if (!(await stillPaid(db, payment.id))) {
      return { integrityNotes: [], notifiable: false, interrupted: true, retryable: false };
    }

    const tagEffect = await resolveTransitionTagEffect(db, application, 'confirmed');
    const { applied, tagPendingClaimed } = await applyJukuTransition(db, {
      id: application.id,
      expectedRev: application.rev,
      toStatus: 'confirmed',
      effects: effectsFor(application.status, 'confirmed', {}),
      cohort: application.cohort,
      currentWaitlistRank: application.waitlist_rank,
      classCode: null,
      rejectionReason: null,
      reason: null,
      actorStaffId: null,
      actorName: 'system',
      detail: JSON.stringify({
        from: application.status,
        to: 'confirmed',
        source: 'payment',
        paymentId: payment.id,
      }),
      tagEffect: tagEffect.effect,
    });

    if (applied) {
      await completeTransitionTag(db, tagEffect.effect, tagPendingClaimed, deps.push);
      return { integrityNotes: [], notifiable: true, interrupted: false, retryable: false };
    }
  }

  // 3 回とも rev 競合。一時失敗として次回の claim で拾い直す
  return {
    integrityNotes: ['受講確定の更新が競合し続けたため確定できませんでした'],
    notifiable: false,
    interrupted: false,
    retryable: true,
  };
}

/** (b) 入金済みタグ。契約 1〜3 (冪等・pending・自己修復) は基盤が担保する */
async function attachPaidTag(
  db: D1Database,
  payment: PaymentRow,
  cohort: string,
  deps: PaymentEffectsDeps,
): Promise<{ ok: boolean }> {
  if (!payment.friend_id) return { ok: true };
  try {
    const tagId = await ensureTagByName(db, jukuTagName(cohort, 'paid'));
    await attachFunnelTag(db, payment.friend_id, tagId, { push: deps.push });
    return { ok: true };
  } catch (err) {
    console.error('payment effects: paid tag attach failed:', err);
    return { ok: false };
  }
}

/**
 * (c) 決済完了通知。`payment_notifications` の UNIQUE(payment_id,'paid') で 1 回性を
 * 担保し、M3 の一括通知基盤 (renderForTargets・3 hash・run claim) には載せない。
 *
 * 診断結果の URL は「CRM が取り込み済みかつ本人一致」を確かめてからだけ同梱する。
 * 未取り込みならオンデマンド個別照会を 1 回だけ試し、取れなければ同梱せずに送る
 * (取り込みを待って通知を遅らせない)。
 */
async function sendPaidNotification(
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentEffectsDeps,
): Promise<{ ok: boolean; integrityNotes: string[] }> {
  if (!payment.friend_id) return { ok: true, integrityNotes: [] };

  const friend = await db
    .prepare(`SELECT id, line_user_id FROM friends WHERE id = ?`)
    .bind(payment.friend_id)
    .first<{ id: string; line_user_id: string | null }>();
  if (!friend?.line_user_id) {
    return { ok: true, integrityNotes: ['完了通知の宛先が未紐づけのため送信していません'] };
  }

  const resultUrl = await resolveDiagnosisResultUrl(db, payment, friend.line_user_id, deps);
  const content = resultUrl
    ? PAID_NOTIFICATION_TEXT_WITH_RESULT(resultUrl)
    : PAID_NOTIFICATION_TEXT;

  const claimed = await claimPaymentNotification(db, {
    paymentId: payment.id,
    kind: 'paid',
    sentFriendId: friend.id,
    sentLineUserId: friend.line_user_id,
    renderedContent: content,
  });
  // sending / unknown / success の既存行 = 送信済みか結果不明。push は取消不能なので
  // 自動再送しない (人の確認へ — §12-2)
  if (!claimed) return { ok: true, integrityNotes: [] };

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
    console.error('payment effects: paid notification push failed:', err);
  }

  await resolvePaymentNotification(db, {
    notificationId: claimed.id,
    result: pushed ? 'success' : 'failed',
    failureReason: failure,
    // 同梱送信の成功と result_url_send_state の 'sent' 化を同一バッチで確定する。
    // 別文にして間で停止すると「通知 success + state NULL」が併存し、C6a runner が
    // URL 単独 push を飛ばして二重送信になる (§8-2 (c))
    markResultUrlSent: pushed && resultUrl ? { applicationId: payment.target_id } : null,
  });

  return { ok: pushed, integrityNotes: [] };
}

/**
 * 同梱してよい結果 URL を返す。**本人一致の再確認込み** — 結果の line_user_id と
 * 応募の現在の line_user_id と push 先が全て一致しないと同梱しない (紐づけ訂正後の
 * 結果 URL 誤送を防ぐ)。
 */
async function resolveDiagnosisResultUrl(
  db: D1Database,
  payment: PaymentRow,
  pushLineUserId: string,
  deps: PaymentEffectsDeps,
): Promise<string | null> {
  const readGated = async (): Promise<string | null> => {
    const row = await db
      .prepare(
        `SELECT d.result_url, d.line_user_id, f.line_user_id AS app_line_user_id
           FROM juku_diagnosis_results d
           JOIN juku_applications a ON a.id = d.application_id
           LEFT JOIN friends f ON f.id = a.friend_id
          WHERE d.application_id = ? AND d.superseded = 0 AND d.archived = 0
          ORDER BY d.taken_at DESC
          LIMIT 1`,
      )
      .bind(payment.target_id)
      .first<{
        result_url: string | null;
        line_user_id: string | null;
        app_line_user_id: string | null;
      }>();
    if (!row?.result_url) return null;
    // §8-2 の三者一致。結果の line_user_id == 応募の現在 line_user_id == push 先。
    // **判定主語を C6a と揃える** (P2-C2): C6a (juku-diagnosis-sync.ts) は
    // 「応募の現在 line_user_id == 診断行 line_user_id」で送信可否を決める。(c) が
    // push 先 (決済 friend の lu) だけで判定すると、決済 friend と応募 friend が
    // 食い違う間 (§12-2 ③) に C6a が拒否する行を (c) が送って 'sent' に固定し恒久
    // 除外してしまう。app_line_user_id も一致条件に足して (c) を C6a の部分集合にする
    return row.line_user_id === pushLineUserId && row.line_user_id === row.app_line_user_id
      ? row.result_url
      : null;
  };

  const ingested = await readGated();
  if (ingested) return ingested;
  if (!deps.fetchDiagnosisResultUrl) return null;

  try {
    // オンデマンド照会は「取り込ませる」ためだけに呼び、URL は戻り値をそのまま
    // 使わず**同じゲートで読み直す** — 照会側は push 先を知らないので、戻り値を
    // 信じると三者一致のうち push 先との一致だけが抜ける
    if (!(await deps.fetchDiagnosisResultUrl(db, payment.target_id))) return null;
    return await readGated();
  } catch (err) {
    // 取り込みを待って通知を遅らせない。同梱なしで送り、C6a が後から届ける
    console.error('payment effects: on-demand diagnosis lookup failed:', err);
    return null;
  }
}

/**
 * (d) cv_fire。**payload は既存キー互換を維持する** — `eventData.type` で分岐する
 * automation ルール・outgoing webhook・広告 CV 連携を塾決済で沈黙させない (§17)。
 *
 * **発火だけ at-most-once** (RT-P2-3・4): claim (effects) は at-least-once なので stuck
 * 回収・返金ガードの再走で handler が複数回走り得るが、`cv_fired_at` を CAS で claim して
 * 勝った 1 実行だけが fireEvent する。event-bus に payment_id での受け手 dedup が無く、
 * automation 経由 LINE が入金者へ重複するのを避ける方を優先する。戻り値は integrity note
 * (成功・既発火は null)。失敗しても**再発火はしない** — 記録して人の確認に回す。
 */
async function fireConversion(
  db: D1Database,
  payment: PaymentRow,
  deps: PaymentEffectsDeps,
): Promise<string | null> {
  if (!payment.friend_id) return null;
  // 既に発火済み (負け) なら何もしない。at-least-once の claim に発火の 1 回性を足す
  if (!(await claimPaymentCvFire(db, payment.id))) return null;
  try {
    await deps.fireEvent(
      db,
      'cv_fire',
      {
        friendId: payment.friend_id,
        eventData: {
          type: 'purchase',
          amount: payment.amount,
          stripeEventId: payment.stripe_payment_intent,
          payment_id: payment.id,
          purpose: payment.purpose,
          target_id: payment.target_id,
        },
      },
      await deps.accessTokenFor(payment.line_account_id),
      payment.line_account_id,
    );
    return null;
  } catch (err) {
    console.error('payment effects: cv_fire failed:', err);
    return 'cv_fire に失敗しました (再発火はしません — 手動で確認してください)';
  }
}

// ─── claim の枠組み (§8-1。purpose 非依存) ──────────────────────────────────

export interface PaymentEffectsRunResult {
  claimed: number;
  done: number;
  failed: number;
  recovered: number;
  /** 予算切れで次 tick へ回した件数 (§9 の縮退) */
  deferred: number;
}

/**
 * 1 件分の実行。claim が取れなければ何もしない (別経路が処理中 = 正常)。
 * 戻り値は「この呼び出しが claim を取って走らせたか」。
 */
export async function runPaymentEffectsFor(
  db: D1Database,
  paymentId: string,
  deps: PaymentEffectsDeps,
): Promise<'skipped' | 'done' | 'failed'> {
  const claimed = await claimPaymentEffects(db, paymentId);
  if (!claimed) return 'skipped';

  const handler = PAYMENT_EFFECTS_HANDLERS[claimed.purpose];
  if (!handler) {
    // 未知 purpose はリトライしても解決しない。人が見るために記録して終端させる
    await recordPaymentIntegrityError(db, claimed.id, `未対応の purpose です: ${claimed.purpose}`);
    await resolvePaymentEffects(db, claimed.id, 'done', 'unknown_purpose');
    return 'done';
  }

  // claim 直後の再確認。claim と返金の間に割り込まれた場合をここで落とす
  if (!(await stillPaid(db, claimed.id))) {
    await recordPaymentIntegrityError(db, claimed.id, REFUND_INTERRUPT_NOTE);
    await resolvePaymentEffects(db, claimed.id, 'done', 'refund_interrupted');
    return 'done';
  }

  let outcome: EffectsOutcome;
  try {
    outcome = await handler(db, claimed, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('payment effects: handler threw:', err);
    await resolvePaymentEffects(db, claimed.id, 'failed', message.slice(0, 500));
    return 'failed';
  }

  for (const note of outcome.integrityNotes) {
    await recordPaymentIntegrityError(db, claimed.id, note);
  }
  if (outcome.retryable) {
    await resolvePaymentEffects(db, claimed.id, 'failed', outcome.integrityNotes[0] ?? 'retry');
    return 'failed';
  }
  await resolvePaymentEffects(db, claimed.id, 'done', null);
  return 'done';
}

/**
 * 毎分 cron の一巡。**stuck 回収を先に走らせる** — running のまま 10 分超えた
 * claim を failed に戻さないと、落ちた invocation の分が永久に取得対象から外れる。
 */
export async function runPaymentEffects(
  db: D1Database,
  deps: PaymentEffectsDeps,
  options: { limit: number; budget?: PaymentBudget },
): Promise<PaymentEffectsRunResult> {
  const recovered = await recoverStuckPaymentEffects(db);
  const targets = await listPaymentsForEffects(db, options.limit);
  const budget = options.budget;

  const result: PaymentEffectsRunResult = {
    claimed: 0,
    done: 0,
    failed: 0,
    recovered,
    deferred: 0,
  };
  for (const [index, target] of targets.entries()) {
    // 1 件が (a)〜(d) の外部作用込みで最も高い。予算を使い切ったら次 tick へ回す
    if (budget && budget.remaining < PAYMENT_JOB_COST.effects) {
      result.deferred = targets.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.effects);
    const outcome = await runPaymentEffectsFor(db, target.id, deps);
    if (outcome === 'skipped') continue;
    result.claimed += 1;
    if (outcome === 'done') result.done += 1;
    else result.failed += 1;
  }
  return result;
}

export { PAYMENT_EFFECTS_MAX_ATTEMPTS };

// ─── 依存の組み立て (cron / waitUntil の両経路で同じものを使う) ──────────────

export interface PaymentEffectsEnv {
  DB: D1Database;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  WORKER_URL?: string;
  /** §11-1 の結果提供 API。未設定なら オンデマンド照会は no-op に縮退する */
  DIAGNOSIS_RESULTS_URL?: string;
  DIAGNOSIS_RESULTS_TOKEN?: string;
}

/** (c) のオンデマンド照会の待ち時間 (§8-2 — 取り込みを待って通知を遅らせない) */
const ON_DEMAND_LOOKUP_TIMEOUT_MS = 2000;

/**
 * (c) 用のオンデマンド個別照会 (§11-5)。**1 回のみ・timeout 2 秒**。
 *
 * **C6a の inline push は発火させない** (§8-2 (c) の suppress): `onMatched` を
 * 渡さないことがその抑止で、発火させると (c) の同梱送信より先に URL 単独 push が
 * 着いて二重送信になる。(c) の送信が成功したら `resolvePaymentNotification` の
 * `markResultUrlSent` が同一バッチで state を 'sent' にし、C6a runner の対象条件
 * (`state IS NULL`) から恒久的に外す。
 */
async function fetchDiagnosisResultUrlOnDemand(
  env: PaymentEffectsEnv,
  db: D1Database,
  applicationId: string,
): Promise<string | null> {
  const application = await db
    .prepare(
      `SELECT f.line_user_id AS line_user_id
         FROM juku_applications a
         LEFT JOIN friends f ON f.id = a.friend_id
        WHERE a.id = ?`,
    )
    .bind(applicationId)
    .first<{ line_user_id: string | null }>();
  if (!application?.line_user_id) return null;

  const { syncJukuDiagnosisForLineUser } = await import('./juku-diagnosis-sync.js');
  const lookup = syncJukuDiagnosisForLineUser(db, env, application.line_user_id);
  const timeout = new Promise<null>((resolve) =>
    setTimeout(() => resolve(null), ON_DEMAND_LOOKUP_TIMEOUT_MS),
  );
  // timeout 側が先に返っても取り込み自体は走り切る (無害 — 次の通知や C6a が拾う)
  const done = await Promise.race([lookup.then(() => 'done' as const), timeout]);
  if (done !== 'done') return null;

  const row = await db
    .prepare(
      // readGated と同じ行を選ぶよう ORDER BY taken_at DESC LIMIT 1 で揃える (P2-C7)。
      // 複数の非 superseded 行が異常で並んだとき、ここと readGated が別行を選ぶと
      // 「照会側は一致・ゲート側は不一致」で同梱可否が食い違う
      `SELECT result_url, line_user_id
         FROM juku_diagnosis_results
        WHERE application_id = ? AND superseded = 0 AND archived = 0
        ORDER BY taken_at DESC
        LIMIT 1`,
    )
    .bind(applicationId)
    .first<{ result_url: string | null; line_user_id: string | null }>();
  // 呼び出し元 (resolveDiagnosisResultUrl) が push 先との一致を再確認するが、
  // 取り込み直後の行についてもここで応募の現在値との一致を通しておく
  if (!row?.result_url || row.line_user_id !== application.line_user_id) return null;
  return row.result_url;
}

/**
 * env から依存を組む。OA 個別トークンは line_accounts から引き、未設定なら
 * 環境の既定トークンへ落とす (既存の通知経路と同じ解決順)。
 */
export async function buildPaymentEffectsDeps(
  env: PaymentEffectsEnv,
): Promise<PaymentEffectsDeps> {
  const [{ getLineAccountById }, { fireEvent }] = await Promise.all([
    import('@line-crm/db'),
    import('./event-bus.js'),
  ]);
  return {
    push: { defaultAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN, workerUrl: env.WORKER_URL },
    accessTokenFor: async (lineAccountId) =>
      (await getLineAccountById(env.DB, lineAccountId))?.channel_access_token ??
      env.LINE_CHANNEL_ACCESS_TOKEN,
    fireEvent,
    fetchDiagnosisResultUrl: (db, applicationId) =>
      fetchDiagnosisResultUrlOnDemand(env, db, applicationId),
  };
}
