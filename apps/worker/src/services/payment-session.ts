import {
  claimPaymentSession,
  clearPaymentSession,
  discardPaymentSessionRequest,
  finalizePaymentSession,
  getPaymentById,
  getPaymentPurpose,
  getStripeCustomer,
  jstNow,
  recordPaymentIntegrityError,
  releasePaymentSessionClaim,
  saveStripeCustomer,
  savePaymentSessionRequest,
  toJstString,
  type PaymentRow,
} from '@line-crm/db';
import { StripeApiError, type StripeClient, type StripeCheckoutSession, type StripeFormObject } from './stripe-client.js';

// =============================================================================
// Session 発行の直列化 (実装要件定義書 §6-2) + Stripe Customer 解決 (§6-4)。
//
// db 層 (packages/db/src/payments.ts) が claim → snapshot → 確定の CAS を持つ
// ので、ここで持つのは「いつ Stripe を呼ぶか・呼んだ結果をどう解釈するか」の
// 判断だけ。5 段の適用順は仕様どおりに固定する:
//   1. claim CAS (db)
//   2. 旧世代の回収 (snapshot 再送) + 行の記録済み Session の生存確認
//   3. snapshot 保存 (db)
//   4. 作成 (旧 Session が残っていれば expire してから)
//   5. 確定 CAS (db)
// =============================================================================

/** Session の生存確認に持たせる余裕 (分)。仕様は数値を明記していないため実装時に固定する */
const SESSION_ALIVE_MARGIN_MINUTES = 2;

/** Stripe Checkout Session の下限。残り時間がこれ未満なら新規発行しない */
const SESSION_MIN_REMAINING_MS = 30 * 60_000;

/** expires_at に持たせる上限との余裕 (Stripe の 24h ちょうどは経過・時計ずれで拒否され得る) */
const SESSION_MAX_LIFETIME_MS = 23 * 60 * 60_000 + 55 * 60_000;

export type PaymentSessionOutcome =
  | { kind: 'redirect'; url: string }
  | { kind: 'message'; code: PaymentSessionMessageCode };

/**
 * 判断 #6 の全数列挙のうち、このモジュール (§6-2) が担当する分。本人不一致・
 * 期限切れ (due_at 超過)・支払済み・無効化・受付終了・利用不可は呼び出し側
 * (§6-3 の手順 ⓪〜⑤') が判定してから、ここには渡さない。
 */
export type PaymentSessionMessageCode =
  | 'confirming' // 支払確認中 (Session complete・webhook 未着)
  | 'busy' // 混み合っています (claim 敗者)
  | 'stripe_error' // Stripe 障害・検証一時エラー (時間をおいて再度お試しください)
  | 'expiring_soon'; // 発行しても Stripe 下限 (30 分) を割るため期限切れ表示

export interface IssuePaymentSessionInput {
  payment: PaymentRow;
  now?: string;
  successUrl: string;
  cancelUrl: string;
}

/**
 * (friend_id, livemode) で Customer を get-or-create する (§6-4)。
 * Idempotency-Key は `customer:{friend_id}:{livemode}` — 同時作成・タイムアウト
 * 再送でも Stripe 側は同一 Customer を返すので、DB 側は INSERT OR IGNORE + 再読
 * で並行を収束させるだけで足りる。
 */
export async function resolveStripeCustomerId(
  db: D1Database,
  stripeClient: StripeClient,
  friendId: string,
  livemode: number,
): Promise<string> {
  const existing = await getStripeCustomer(db, friendId, livemode);
  if (existing) return existing.stripe_customer_id;

  const customer = await stripeClient.createCustomer({}, `customer:${friendId}:${livemode}`);
  const saved = await saveStripeCustomer(db, {
    friendId,
    livemode,
    stripeCustomerId: customer.id,
  });
  return saved.stripe_customer_id;
}

function isAliveSession(sessionExpiresAt: string | null, now: string): boolean {
  if (!sessionExpiresAt) return false;
  const marginMs = SESSION_ALIVE_MARGIN_MINUTES * 60_000;
  return new Date(sessionExpiresAt).getTime() > new Date(now).getTime() + marginMs;
}

/**
 * 行の記録済み Session の生存確認 (§6-2 手順 2 後段・手順 4 の 4xx 分岐にも同じ規則を適用)。
 * 呼び出し側は open→redirect / complete→confirming / expired→欄クリアして続行 /
 * 照会失敗→claim 解放 (snapshot 温存) して終了、の 4 分岐で処理する。
 */
type ExistingSessionCheck =
  | { status: 'open'; session: StripeCheckoutSession }
  | { status: 'complete' }
  | { status: 'expired' }
  | { status: 'query_failed' };

async function checkExistingSession(
  stripeClient: StripeClient,
  sessionId: string,
): Promise<ExistingSessionCheck> {
  try {
    const session = await stripeClient.getCheckoutSession(sessionId);
    if (session.status === 'open') return { status: 'open', session };
    if (session.status === 'complete') return { status: 'complete' };
    return { status: 'expired' };
  } catch {
    // 429/5xx・ネットワーク断はすべて「照会自体の失敗」として同じ扱いにする
    return { status: 'query_failed' };
  }
}

function buildCheckoutSessionParams(input: {
  payment: PaymentRow;
  purposeName: string;
  customerId: string;
  expiresAtEpochSeconds: number;
  successUrl: string;
  cancelUrl: string;
}): StripeFormObject {
  const { payment } = input;
  const metadata = {
    payment_id: payment.id,
    purpose: payment.purpose,
    target_id: payment.target_id,
  };
  return {
    mode: 'payment',
    customer: input.customerId,
    'line_items[0][price_data][currency]': payment.currency,
    'line_items[0][price_data][product_data][name]': input.purposeName,
    'line_items[0][price_data][unit_amount]': payment.amount,
    'line_items[0][quantity]': 1,
    expires_at: input.expiresAtEpochSeconds,
    'payment_method_types[0]': 'card',
    payment_intent_data: {
      setup_future_usage: 'on_session',
      metadata,
    },
    saved_payment_method_options: { payment_method_save: 'enabled' },
    metadata: { ...metadata, line_friend_id: payment.friend_id },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  };
}

/**
 * 手順 2 前段: session_request (旧世代の snapshot) が残っていれば同キー同パラメータで
 * 再送し、Stripe 側の結果を取り戻す。discard すべきかどうかの判断は §6-2 の規則どおり:
 *   - 成功 (生きていれば expire) → 無条件で discard
 *   - 4xx かつ (snapshot の expires_at が過去 OR idempotency ミスマッチでない)
 *       → 「キャッシュ未ヒットの新規拒否」の証明 → discard
 *   - 4xx かつ idempotency ミスマッチ (snapshot 未経過) → パラメータ不一致バグの兆候 →
 *       discard せず integrity_error へ、claim は解放して終了
 *   - retryable (429/5xx/ネットワーク断) → claim 解放 (snapshot 温存) して終了
 */
async function recoverStaleSessionRequest(
  db: D1Database,
  stripeClient: StripeClient,
  payment: PaymentRow,
  seq: number,
  now: string,
): Promise<{ outcome: PaymentSessionOutcome } | { outcome: null }> {
  if (!payment.session_request || payment.session_request_seq === null) return { outcome: null };

  const snapshotSeq = payment.session_request_seq;
  const snapshot = JSON.parse(payment.session_request) as StripeFormObject & { expires_at?: number };
  const idempotencyKey = `payment_session:${payment.id}:${snapshotSeq}`;

  try {
    const recovered = await stripeClient.createCheckoutSession(snapshot, idempotencyKey);
    if (recovered.status === 'open') {
      try {
        await stripeClient.expireCheckoutSession(recovered.id);
      } catch (err) {
        console.error(`[payment-session] failed to expire recovered session ${recovered.id}:`, err);
      }
    }
    await discardPaymentSessionRequest(db, payment.id, seq);
    return { outcome: null };
  } catch (error) {
    if (!(error instanceof StripeApiError) || error.retryable) {
      // 429/5xx/ネットワーク断: 一時障害。claim を解放し、snapshot は温存する
      // (次の claim の手順 2 が再試行する)
      await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
      return { outcome: { kind: 'message', code: 'stripe_error' } };
    }

    const snapshotExpiresAt = typeof snapshot.expires_at === 'number' ? snapshot.expires_at * 1000 : null;
    const snapshotPastExpiry = snapshotExpiresAt !== null && snapshotExpiresAt < new Date(now).getTime();

    if (snapshotPastExpiry || !error.isIdempotencyMismatch) {
      // 新規リクエストとしてのパラメータ拒否 = 当該キーの Session は取得不能の証明
      await discardPaymentSessionRequest(db, payment.id, seq);
      return { outcome: null };
    }

    // idempotency 再生でのエラー (パラメータ不一致バグの兆候) は破棄せず人へ渡す
    await recordPaymentIntegrityError(
      db,
      payment.id,
      `Session 再送で Idempotency-Key の再生に失敗 (パラメータ不一致の疑い): ${error.message}`,
    );
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
    return { outcome: { kind: 'message', code: 'stripe_error' } };
  }
}

/**
 * 手順 2 後段: 行に記録済みの Session が生存していれば状態を照会し、
 * open→誘導 / complete→確認中 / expired→欄クリアして続行 / 照会失敗→時間をおいて再試行。
 */
async function reuseExistingSessionIfAlive(
  db: D1Database,
  stripeClient: StripeClient,
  payment: PaymentRow,
  seq: number,
  now: string,
): Promise<{ outcome: PaymentSessionOutcome } | { outcome: null }> {
  if (!payment.stripe_session_id || !isAliveSession(payment.session_expires_at, now)) {
    return { outcome: null };
  }

  const check = await checkExistingSession(stripeClient, payment.stripe_session_id);
  if (check.status === 'open') {
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { outcome: { kind: 'redirect', url: check.session.url! } };
  }
  if (check.status === 'complete') {
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { outcome: { kind: 'message', code: 'confirming' } };
  }
  if (check.status === 'expired') {
    await clearPaymentSession(db, payment.id, payment.stripe_session_id);
    // 呼び出し元がこの直後の手順 4 で `payment.stripe_session_id` を見て expire を
    // 試みないよう、ここでミュータブルに反映しておく (DB は既にクリア済み・
    // Stripe 側も expired と確認済みの session を手順 4 で再度 expire しにいくと
    // 4xx → resolveExpireConflict → getCheckoutSession という無駄な往復が起きる)
    payment.stripe_session_id = null;
    payment.stripe_session_url = null;
    payment.session_expires_at = null;
    return { outcome: null };
  }
  // query_failed: claim 解放 (snapshot は温存 — この時点でまだ何も新規に保存していない)
  await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
  return { outcome: { kind: 'message', code: 'stripe_error' } };
}

/**
 * 手順 4 の expire 失敗の 4xx 分岐で使う「open ではないと言われた」旧 Session の
 * 状態確認。手順 2 後段と同じ 4 分岐だが、呼び出し元 (手順 4) の文脈で解釈する:
 * complete→確認中 / expired→欄クリアして作成続行 / open (稀な矛盾)→誘導 /
 * 照会失敗→claim 解放 (snapshot は温存 — 既に手順 3 で保存済みのため)。
 */
async function resolveExpireConflict(
  db: D1Database,
  stripeClient: StripeClient,
  payment: PaymentRow,
  seq: number,
): Promise<{ outcome: PaymentSessionOutcome } | { outcome: null }> {
  const check = await checkExistingSession(stripeClient, payment.stripe_session_id!);
  if (check.status === 'open') {
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { outcome: { kind: 'redirect', url: check.session.url! } };
  }
  if (check.status === 'complete') {
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { outcome: { kind: 'message', code: 'confirming' } };
  }
  if (check.status === 'expired') {
    await clearPaymentSession(db, payment.id, payment.stripe_session_id!);
    return { outcome: null };
  }
  // 照会失敗: snapshot は手順 3 で保存済みなので温存する (次回 claim の手順 2 が拾う)
  await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
  return { outcome: { kind: 'message', code: 'stripe_error' } };
}

/**
 * Session 発行の 5 段オーケストレーション。呼び出し側 (§6-3) は本人確認・状態開示・
 * friend 整合の各検証を終えた `pending` 行だけをここに渡す。
 */
export async function issuePaymentSession(
  db: D1Database,
  stripeClient: StripeClient,
  input: IssuePaymentSessionInput,
): Promise<PaymentSessionOutcome> {
  const now = input.now ?? jstNow();

  // 手順 1: claim CAS
  const claimed = await claimPaymentSession(db, input.payment.id, now);
  if (!claimed.payment || claimed.seq === null) {
    // 敗者。記録済み Session があればそれへ誘導し、無ければ「混み合っています」。
    // 誘導先は **claim 失敗後に読み直した行**から採る — 渡された行は claim 前の
    // スナップショットで、勝者が手順 4 で expire する寸前の URL を掴んでいることがある
    const current = await getPaymentById(db, input.payment.id);
    if (current?.status === 'pending' && current.stripe_session_url && isAliveSession(current.session_expires_at, now)) {
      return { kind: 'redirect', url: current.stripe_session_url };
    }
    return { kind: 'message', code: 'busy' };
  }
  const payment = claimed.payment;
  const seq = claimed.seq;

  // 手順 2 前段: 旧世代の回収
  const recovered = await recoverStaleSessionRequest(db, stripeClient, payment, seq, now);
  if (recovered.outcome) return recovered.outcome;

  // 手順 2 後段: 行の記録済み Session の生存確認
  const reused = await reuseExistingSessionIfAlive(db, stripeClient, payment, seq, now);
  if (reused.outcome) return reused.outcome;

  // Stripe の 24h 上限に 5 分の余裕を持たせ、下限 (残り 30 分未満) は発行しない
  const dueAtMs = new Date(payment.due_at).getTime();
  const expiresAtMs = Math.min(new Date(now).getTime() + SESSION_MAX_LIFETIME_MS, dueAtMs);
  if (expiresAtMs - new Date(now).getTime() < SESSION_MIN_REMAINING_MS) {
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { kind: 'message', code: 'expiring_soon' };
  }

  const purpose = await getPaymentPurpose(db, payment.purpose);
  const customerId = payment.friend_id
    ? await resolveStripeCustomerId(db, stripeClient, payment.friend_id, stripeClient.livemode)
    : null;
  if (!customerId || !purpose) {
    // friend 未紐づけ・purpose 不明はこの手前 (§6-3 手順 ⑤') で弾かれている前提だが、
    // 万一到達したら Stripe を呼ばず安全側に倒す
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
    return { kind: 'message', code: 'stripe_error' };
  }

  const params = buildCheckoutSessionParams({
    payment,
    purposeName: purpose.name,
    customerId,
    expiresAtEpochSeconds: Math.floor(expiresAtMs / 1000),
    successUrl: input.successUrl,
    cancelUrl: input.cancelUrl,
  });

  // 手順 3: snapshot 保存
  await savePaymentSessionRequest(db, payment.id, seq, JSON.stringify(params));

  // 手順 4: 旧 Session が残っていれば expire してから作成
  if (payment.stripe_session_id) {
    try {
      await stripeClient.expireCheckoutSession(payment.stripe_session_id);
    } catch (error) {
      if (!(error instanceof StripeApiError) || error.retryable) {
        // 429/5xx: 一時障害。作成に進むと「支払える URL が 2 本」になるため進まない
        await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: true });
        return { kind: 'message', code: 'stripe_error' };
      }
      // 4xx (「open な Session ではない」): 状態を確認して分岐
      const conflict = await resolveExpireConflict(db, stripeClient, payment, seq);
      if (conflict.outcome) return conflict.outcome;
      // expired だった → 欄クリア済み。作成を続行する
    }
  }

  const idempotencyKey = `payment_session:${payment.id}:${seq}`;
  let created: StripeCheckoutSession;
  try {
    created = await stripeClient.createCheckoutSession(params, idempotencyKey);
  } catch (error) {
    if (!(error instanceof StripeApiError) || error.retryable) {
      // 429/5xx/ネットワーク断: snapshot は温存 (次回 claim の手順 2 が再送で回収する)
      await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
      return { kind: 'message', code: 'stripe_error' };
    }
    // 4xx はこの時点では起票直後のパラメータ拒否 = 我々の構築側の不整合の兆候。
    // snapshot は温存して人が原因を追えるようにする (仕様に明記の無い分岐 — 実装時判断)
    await recordPaymentIntegrityError(
      db,
      payment.id,
      `Session 作成が拒否されました: ${error.message}`,
    );
    await releasePaymentSessionClaim(db, payment.id, seq, { discardSnapshot: false });
    return { kind: 'message', code: 'stripe_error' };
  }

  // 手順 5: 確定 CAS
  const finalized = await finalizePaymentSession(db, {
    paymentId: payment.id,
    seq,
    sessionId: created.id,
    sessionUrl: created.url!,
    sessionExpiresAt: toJstString(new Date(created.expires_at * 1000)),
  });
  if (!finalized) {
    // 作成中に取消・無効化・期限切れ・別 claim が割り込んだ。作成済み Session を
    // 即 expire する補償を行い、URL は返さない
    try {
      await stripeClient.expireCheckoutSession(created.id);
    } catch (err) {
      console.error(`[payment-session] compensating expire failed for ${created.id}:`, err);
    }
    return { kind: 'message', code: 'stripe_error' };
  }

  return { kind: 'redirect', url: created.url! };
}
