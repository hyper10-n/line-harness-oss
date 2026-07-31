import {
  claimLegacyStripeEventApply,
  claimStripeEventProcessing,
  clearPaymentSession,
  createStripeEvent,
  getLivePaymentByTarget,
  getPaymentByChargeId,
  getPaymentById,
  getPaymentByPaymentIntent,
  getPaymentByStripeSessionId,
  jstNow,
  markPaymentPaid,
  recordPaymentIntegrityError,
  recordPaymentRefund,
  recoverStuckStripeEvents,
  resolveStripeEvent,
  stripeEventBackoffAt,
  listStripeEventsForProcessing,
  type PaymentRow,
  type StripeEventRow,
} from '@line-crm/db';

// =============================================================================
// Stripe webhook — 署名検証と「記録 / 反映」の分離 (実装要件定義書 §5)
//
// 受信は「署名検証 → 生 payload ごと記録 → 200 ack」までで終える。業務処理を ack の
// 後にインラインで実行していた旧構造では、処理中に落ちると Stripe の再送が
// 「重複」として捨てられ、作用が黙って欠落した。反映は claim 付きの独立フェーズに
// 移し、毎分 cron と waitUntil の両方から at-least-once で回す。
//
// 時刻は 2 系統ある: 署名の t と event.created は **UTC epoch 秒**、DB の TEXT 時刻は
// JST。jstNow() を署名検証に混ぜると 9 時間ずれてすべての署名が期限切れになる。
// =============================================================================

/**
 * 決済ブロックの共有文数予算 (§9)。
 *
 * 毎分 tick の決済ジョブ群 (反映・effects・期限切れ/自動辞退・層 1) が **1 つの
 * カウンタ**を順に消費する。ジョブごとに別の予算を持つと、合算で Workers の
 * subrequest 上限 (1000) を超える — 同じ invocation には既存の毎分 cron 群が
 * 同居しているので、決済ブロックは 300 に収め 700 を残す。
 *
 * カウンタは **invocation ごとに作る**（warm isolate 間で残余を持ち越さない）。
 * 判断 #19 の件数上限は、この予算内に収まることを保証する安全弁として併置する。
 */
export const PAYMENT_BLOCK_STATEMENT_BUDGET = 300;

export interface PaymentBudget {
  readonly remaining: number;
  consume(statements: number): void;
}

export function createPaymentBudget(
  total: number = PAYMENT_BLOCK_STATEMENT_BUDGET,
): PaymentBudget {
  let used = 0;
  return {
    get remaining() {
      return Math.max(0, total - used);
    },
    consume(statements: number) {
      used += Math.max(0, statements);
    },
  };
}

/**
 * 1 件あたりの概算コスト。実測ではなく「この件数なら予算内」を判定するための
 * 保守的な見積もりで、effects が突出して高いのは (a) 遷移バッチ・(b) タグ付与・
 * (c) push・(d) fireEvent の外部作用と返金ガードの再読を含むため。
 */
export const PAYMENT_JOB_COST = {
  apply: 6,
  effects: 20,
  expiry: 1,
  autoWithdraw: 6,
  reconcile: 3,
  /** claim + push + resolve + 前後の確認 (§9-3) */
  reminder: 5,
  /** C6a の結果 URL 送信 (claim + push + resolve — §11-6) */
  resultUrl: 3,
} as const;

/**
 * 各ジョブの 1 tick あたり件数上限 (判断 #19 の再導出 — RT-P2-2)。**唯一の正**で、
 * 全消費側 (反映・effects・救済 effects・期限切れ・自動辞退・リマインド・C6a・層 1) は
 * ここから引く。散らばった定数を残すと合計が予算を超える方向に食い違う。
 *
 * 設計不変条件: `Σ(limit × PAYMENT_JOB_COST) ≤ PAYMENT_BLOCK_STATEMENT_BUDGET (300)`。
 * これを満たせば予算カウンタが途中でどのジョブも hard-stop せず、**実行順に依存せず**
 * 飢餓が起きない (層 1 の枯渇 → session_checked_at 停止 → 配席デッドロックの回避)。
 * 不変条件は payment-budget.test.ts が機械的に固定する。
 *
 * 内訳 (Σ = 297):
 *   apply 10×6=60 / effects 2×20=40 / expiry 20×1=20 / rescueEffects 1×20=20 /
 *   autoWithdraw 2×6=12 / reminder 2×5=10 / resultUrl 5×3=15 /
 *   reconcile (通常 10 + 優先 30)×3=120  ← 層 1 は据え置き最優先 (裁定 A)
 */
export const PAYMENT_JOB_LIMIT = {
  apply: 10,
  effects: 2,
  expiry: 20,
  /** 層 1 で救済した入金をその tick 内で流す effects の件数上限 (§12-5 の救済ループ) */
  rescueEffects: 1,
  autoWithdraw: 2,
  reminder: 2,
  resultUrl: 5,
  /** 層 1 通常枠 (session_checked_at 昇順) */
  reconcile: 10,
  /** 層 1 優先枠 (自動辞退候補を通常上限の外で全件照会 — 判断 #15) */
  reconcilePriority: 30,
} as const;

/** 署名の許容誤差 (秒)。Stripe の推奨既定値 */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * 生 payload の保存上限。超過分は保存せず failed 固定にする — 切り詰めた JSON は
 * parse 不能で再処理も不能なので、「再処理できるように見えて実はできない」行を
 * 作らない。Stripe のイベントでは実質発生しない安全弁 (§2-2)。
 */
export const STRIPE_EVENT_MAX_PAYLOAD_BYTES = 900_000;

/**
 * 決済パイプラインが扱う purpose。metadata の詐称で未知の purpose を通さないための
 * 検証に使う。purpose 別の後続作用ハンドラ登録は payment-effects.ts (§8) が持つ。
 */
export const KNOWN_PAYMENT_PURPOSES = new Set(['juku_tuition']);

export type StripeSignatureFailure =
  | 'missing_header'
  | 'malformed_header'
  | 'timestamp_out_of_tolerance'
  | 'no_matching_signature';

export interface VerifyStripeSignatureInput {
  secret: string;
  rawBody: string;
  signatureHeader: string | null | undefined;
  /** UTC epoch 秒。jstNow() を渡してはいけない */
  nowEpochSeconds: number;
  toleranceSeconds?: number;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Stripe-Signature の解析。`Object.fromEntries` は同名キーを後勝ちで潰すため使わない —
 * 署名シークレットのローテーション中はヘッダに `v1` が複数載り、後勝ちだと片方の
 * シークレットで署名された正当なイベントを 401 で落とす (W4)。
 */
export function parseStripeSignatureHeader(header: string): { timestamp: string | null; v1: string[] } {
  let timestamp: string | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === 't' && timestamp === null) timestamp = value;
    else if (key === 'v1') v1.push(value);
  }
  return { timestamp, v1 };
}

/**
 * 署名検証 (W1〜W4)。照合は crypto.subtle.verify に渡す — 自前の文字列比較は
 * 先頭一致で早期 return するため、署名を 1 バイトずつ当てられる余地を残す (W2)。
 */
export async function verifyStripeWebhookSignature(
  input: VerifyStripeSignatureInput,
): Promise<{ ok: true } | { ok: false; reason: StripeSignatureFailure }> {
  if (!input.signatureHeader) return { ok: false, reason: 'missing_header' };

  const { timestamp, v1 } = parseStripeSignatureHeader(input.signatureHeader);
  if (timestamp === null || v1.length === 0) return { ok: false, reason: 'malformed_header' };

  const t = Number(timestamp);
  if (!Number.isFinite(t)) return { ok: false, reason: 'malformed_header' };

  const tolerance = input.toleranceSeconds ?? STRIPE_SIGNATURE_TOLERANCE_SECONDS;
  if (Math.abs(input.nowEpochSeconds - t) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }

  const encoder = new TextEncoder();
  // Stripe 仕様のリテラル: timestamp とボディをドット 1 文字で連結する
  const signedPayload = encoder.encode(`${timestamp}.${input.rawBody}`);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(input.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  for (const candidate of v1) {
    const signature = hexToBytes(candidate);
    if (!signature) continue;
    if (await crypto.subtle.verify('HMAC', key, signature, signedPayload)) return { ok: true };
  }
  return { ok: false, reason: 'no_matching_signature' };
}

// ─── 受信 (記録フェーズ・§5-2) ──────────────────────────────────────────────

export interface StripeEventEnvelope {
  id: string;
  type: string;
  created?: number;
  api_version?: string | null;
  livemode?: boolean;
  data?: { object?: Record<string, unknown> };
}

function eventObject(envelope: StripeEventEnvelope): Record<string, unknown> {
  return envelope.data?.object ?? {};
}

function metadataOf(object: Record<string, unknown>): Record<string, string> {
  const raw = object.metadata;
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function stringField(object: Record<string, unknown>, key: string): string | null {
  const value = object[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberField(object: Record<string, unknown>, key: string): number | null {
  const value = object[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface RecordStripeEventResult {
  row: StripeEventRow;
  inserted: boolean;
}

/**
 * 受信の記録。friend_id は NULL 固定 (W6) — 旧実装は metadata.line_friend_id を検証
 * せずに列へ書いていたので、実在しない friend を指す行が残り得た。互換 handler が
 * 反映フェーズで実在を検証したうえで使う。
 */
export async function recordStripeWebhookEvent(
  db: D1Database,
  envelope: StripeEventEnvelope,
  rawBody: string,
): Promise<RecordStripeEventResult> {
  const object = eventObject(envelope);
  const metadata = metadataOf(object);
  // .length は UTF-16 コード単位なので、日本語等の非 ASCII を含む payload では実際の
  // バイト数を過小評価する (§2-2 の上限はバイト数)。TextEncoder で実バイト数を測る
  const tooLarge = new TextEncoder().encode(rawBody).length > STRIPE_EVENT_MAX_PAYLOAD_BYTES;

  const { row, inserted } = await createStripeEvent(db, {
    stripeEventId: envelope.id,
    eventType: envelope.type,
    amount: numberField(object, 'amount') ?? numberField(object, 'amount_total') ?? undefined,
    currency: stringField(object, 'currency') ?? undefined,
    metadata: JSON.stringify(metadata),
    // 保存できなかった payload の行は自動リトライさせない (再処理が成立しないため)
    processStatus: tooLarge ? 'failed' : 'pending',
    payload: tooLarge ? null : rawBody,
    attempts: tooLarge ? 10 : 0,
    lastError: tooLarge ? 'payload_too_large' : null,
    stripeCreated: typeof envelope.created === 'number' ? envelope.created : null,
    apiVersion: envelope.api_version ?? null,
    livemode: envelope.livemode === undefined ? null : envelope.livemode ? 1 : 0,
    paymentId: metadata.payment_id ?? null,
  });

  return { row, inserted };
}

// ─── 反映 (§5-3 / §5-4) ────────────────────────────────────────────────────

export type ApplyOutcome =
  | { status: 'done' }
  | { status: 'ignored'; reason: string }
  | { status: 'failed'; error: string };

export interface ApplyStripeEventDeps {
  /** 互換 handler の副作用。テストは差し替えて実 API・イベントバスを叩かない */
  legacy?: LegacyHandlerDeps;
  /**
   * 1 段目 CAS が成立して paid になった瞬間の通知 (§5-4 末尾)。呼び出し側が
   * `ctx.waitUntil` で後続作用 (§8) を 1 回試行するためのフックで、完遂保証は
   * 毎分 cron が持つ。**`held` では呼ばない** — 取消済み / 無効化中の行への入金は
   * 人の裁定を経てから effects を走らせる。
   */
  onPaid?(paymentId: string): void;
  /**
   * 反映を許す環境の livemode (キーの `sk_live_` プレフィックスから導出 = 1:live / 0:test)。
   * 渡されたときだけ paid イベントの livemode と一致検証する (RT-P2-1 の防御多重)。
   * 環境分離の正は署名検証で、これは test/live 取り違えを二重に塞ぐ追加ガード。未指定
   * (キー未設定・テスト) なら検証しない。
   */
  expectedLivemode?: 0 | 1;
}

export interface LegacyHandlerDeps {
  applyScoring(db: D1Database, friendId: string, eventType: string): Promise<unknown>;
  fireEvent(
    db: D1Database,
    eventType: string,
    payload: { friendId: string; eventData: Record<string, unknown> },
  ): Promise<void>;
}

const PAID_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'payment_intent.succeeded',
]);

const REFUND_EVENT_TYPES = new Set(['charge.refunded', 'charge.dispute.created']);

/**
 * 返金系の行解決 (§5-4)。Dispute は metadata を継承しないので、metadata → PI id →
 * charge id の順に落としていく。
 */
async function resolveRefundPayment(
  db: D1Database,
  object: Record<string, unknown>,
  metadata: Record<string, string>,
): Promise<{ payment: PaymentRow | null; hadMetadata: boolean }> {
  if (metadata.payment_id) {
    return { payment: await getPaymentById(db, metadata.payment_id), hadMetadata: true };
  }
  const paymentIntent = stringField(object, 'payment_intent');
  if (paymentIntent) {
    const byIntent = await getPaymentByPaymentIntent(db, paymentIntent);
    if (byIntent) return { payment: byIntent, hadMetadata: false };
  }
  const chargeId = stringField(object, 'charge') ?? stringField(object, 'id');
  if (chargeId) {
    const byCharge = await getPaymentByChargeId(db, chargeId);
    if (byCharge) return { payment: byCharge, hadMetadata: false };
  }
  return { payment: null, hadMetadata: false };
}

/** イベント型ごとの検証値の取り出し規則 (§5-4 の写像表) */
function paidEventValues(
  type: string,
  object: Record<string, unknown>,
): { amount: number | null; currency: string | null; sessionId: string | null; paymentIntent: string | null } {
  if (type === 'payment_intent.succeeded') {
    return {
      amount: numberField(object, 'amount'),
      currency: stringField(object, 'currency'),
      sessionId: null,
      paymentIntent: stringField(object, 'id'),
    };
  }
  return {
    amount: numberField(object, 'amount_total'),
    currency: stringField(object, 'currency'),
    sessionId: stringField(object, 'id'),
    paymentIntent: stringField(object, 'payment_intent'),
  };
}

/**
 * paid 遷移の前提検証 (§5-4)。1 つでも不一致なら paid にせず integrity に落とす —
 * 金額・対象の食い違いは「別の決済の入金を当てた」可能性なので、自動で確定させない。
 */
function verifyPaidPreconditions(
  payment: PaymentRow,
  metadata: Record<string, string>,
  values: { amount: number | null; currency: string | null; sessionId: string | null; paymentIntent: string | null },
): string | null {
  if (values.amount !== null && values.amount !== payment.amount) {
    return `金額不一致: イベント ${values.amount} / 決済 ${payment.amount}`;
  }
  if (values.currency !== null && values.currency !== payment.currency) {
    return `通貨不一致: イベント ${values.currency} / 決済 ${payment.currency}`;
  }
  if (metadata.purpose && metadata.purpose !== payment.purpose) {
    return `purpose 不一致: イベント ${metadata.purpose} / 決済 ${payment.purpose}`;
  }
  if (metadata.target_id && metadata.target_id !== payment.target_id) {
    return `target_id 不一致: イベント ${metadata.target_id} / 決済 ${payment.target_id}`;
  }
  // 記録済みの場合のみ照合する (未記録なら今回の値で埋まるのが正常)
  if (values.sessionId && payment.stripe_session_id && values.sessionId !== payment.stripe_session_id) {
    return `Session id 不一致: イベント ${values.sessionId} / 決済 ${payment.stripe_session_id}`;
  }
  if (
    values.paymentIntent &&
    payment.stripe_payment_intent &&
    values.paymentIntent !== payment.stripe_payment_intent
  ) {
    return `PaymentIntent 不一致: イベント ${values.paymentIntent} / 決済 ${payment.stripe_payment_intent}`;
  }
  return null;
}

async function applyPaidEvent(
  db: D1Database,
  envelope: StripeEventEnvelope,
  payment: PaymentRow,
  metadata: Record<string, string>,
  deps: ApplyStripeEventDeps,
): Promise<ApplyOutcome> {
  const object = eventObject(envelope);

  if (
    envelope.type === 'checkout.session.completed' &&
    stringField(object, 'payment_status') !== 'paid'
  ) {
    // 未払いの完了 (銀行振込などの非同期決済)。paid は async_payment_succeeded で来る
    return { status: 'ignored', reason: 'checkout_session_not_paid' };
  }

  const values = paidEventValues(envelope.type, object);
  const mismatch = verifyPaidPreconditions(payment, metadata, values);
  if (mismatch) {
    await recordPaymentIntegrityError(db, payment.id, mismatch);
    return { status: 'failed', error: mismatch };
  }

  // livemode の一致検証 (RT-P2-1 の防御多重)。test キーで作った Session の paid
  // イベントが live 環境へ (またはその逆) 届くのは環境取り違えなので、自動で paid に
  // せず integrity へ。正の防御は署名検証だが、キーから導いた期待値と二重に突き合わせる
  if (
    deps.expectedLivemode !== undefined &&
    envelope.livemode !== undefined &&
    (envelope.livemode ? 1 : 0) !== deps.expectedLivemode
  ) {
    const note = `livemode 不一致: イベント ${envelope.livemode ? 1 : 0} / 環境 ${deps.expectedLivemode}`;
    await recordPaymentIntegrityError(db, payment.id, note);
    return { status: 'failed', error: note };
  }

  const outcome = await markPaymentPaid(db, {
    paymentId: payment.id,
    paidAt: jstNow(),
    stripeSessionId: values.sessionId,
    stripePaymentIntent: values.paymentIntent,
    stripeChargeId: stringField(object, 'latest_charge'),
    livemode: envelope.livemode === undefined ? null : envelope.livemode ? 1 : 0,
    heldIntegrityError: '取消済み / 無効化中の決済への入金 — 受講確定・タグ・通知は裁定後に実行してください',
  });

  if (outcome === 'conflict') {
    // 部分 UNIQUE に弾かれた = 同じ対象に再発行済みの有効な決済がある。
    // 金銭事実は消せないので両方の行に印を付けて人へ渡す (§5-4)
    const note = `入金イベント受領済み・未反映 (再発行済みの決済と競合): event=${envelope.id}`;
    await recordPaymentIntegrityError(db, payment.id, note);
    const live = await getLivePaymentByTarget(db, payment.purpose, payment.target_id);
    if (live && live.id !== payment.id) await recordPaymentIntegrityError(db, live.id, note);
    return { status: 'failed', error: note };
  }

  // held (取消・無効化競合の救済) と backfilled (後着イベントの補完) では起動しない
  if (outcome === 'paid') deps.onPaid?.(payment.id);

  return { status: 'done' };
}

/**
 * リコンシリエーション層 1 (§12-5) から paid 遷移を呼ぶ入口。
 *
 * 照会した Checkout Session を `checkout.session.completed` の合成イベントに包んで
 * **webhook 受信とまったく同じ §5-4 の経路**へ流す。検証 (金額・通貨・metadata・id)
 * と 2 段 CAS と競合処理を層 1 側にも書くと、片方だけ緩んだときに ¥98,000 の状態が
 * 経路によって食い違う。
 */
export async function applyReconciledSession(
  db: D1Database,
  payment: PaymentRow,
  session: Record<string, unknown>,
  deps: ApplyStripeEventDeps = {},
): Promise<ApplyOutcome> {
  const envelope: StripeEventEnvelope = {
    id: `reconcile:${stringField(session, 'id') ?? payment.id}`,
    type: 'checkout.session.completed',
    livemode: session.livemode === true,
    data: { object: session },
  };
  return applyPaidEvent(db, envelope, payment, metadataOf(session), deps);
}

async function applyRefundEvent(
  db: D1Database,
  envelope: StripeEventEnvelope,
  payment: PaymentRow,
): Promise<ApplyOutcome> {
  const object = eventObject(envelope);

  if (envelope.type === 'charge.dispute.created') {
    // 係争開始は返金処理とは分離する — 金額も status も動かさず事実だけ残し、
    // 資格喪失の判断は §10-2 の裁定操作を経る
    await recordPaymentIntegrityError(
      db,
      payment.id,
      `チャージバック (dispute) が開始されました: event=${envelope.id}`,
    );
    return { status: 'done' };
  }

  const currency = stringField(object, 'currency');
  if (currency && currency !== payment.currency) {
    const note = `返金の通貨不一致: イベント ${currency} / 決済 ${payment.currency}`;
    await recordPaymentIntegrityError(db, payment.id, note);
    return { status: 'failed', error: note };
  }

  // amount_refunded は Charge の累積値。部分返金では行 amount と一致しないのが正常
  // なので、金額一致検証の対象にはしない
  const refundedAmount = numberField(object, 'amount_refunded') ?? 0;
  const effectsPending = payment.effects_status === 'pending' || payment.effects_status === 'failed';

  const updated = await recordPaymentRefund(db, {
    paymentId: payment.id,
    refundedAmount,
    refundedAt: jstNow(),
    chargeId: stringField(object, 'id'),
  });

  const note = effectsPending
    ? '効果未実行のまま返金されました — 受講確定・タグ・完了通知は自動実行しません'
    : `返金を記録しました (累積 ${updated?.refunded_amount ?? refundedAmount} 円)`;
  await recordPaymentIntegrityError(db, payment.id, note);
  return { status: 'done' };
}

/** Session 欄のクリア系。行の status は動かさない (§5-4) */
async function applySessionClosedEvent(
  db: D1Database,
  envelope: StripeEventEnvelope,
  payment: PaymentRow,
): Promise<ApplyOutcome> {
  const sessionId = stringField(eventObject(envelope), 'id');
  if (sessionId) await clearPaymentSession(db, payment.id, sessionId);
  return { status: 'done' };
}

/**
 * 互換 handler (§5-3)。既存挙動をそのまま移設し、friend の実在検証を足すだけに留める。
 * 保証水準は at-most-once — applyScoring / fireEvent はイベント単位で冪等化されて
 * いないので、リトライで再実行するとスコア加点・automation・outgoing webhook が
 * 二重発火する。作用の直前に legacy_applied の CAS を打ち、勝ったときだけ実行する。
 */
async function applyLegacyEvent(
  db: D1Database,
  eventRow: StripeEventRow,
  envelope: StripeEventEnvelope,
  deps: LegacyHandlerDeps,
): Promise<ApplyOutcome> {
  const object = eventObject(envelope);
  const metadata = metadataOf(object);
  const friendId = metadata.line_friend_id ?? null;

  if (!friendId) return { status: 'ignored', reason: 'no_friend_metadata' };
  if (envelope.type !== 'payment_intent.succeeded' && envelope.type !== 'customer.subscription.deleted') {
    return { status: 'ignored', reason: 'unhandled_legacy_type' };
  }

  // W6: metadata は誰でも書ける値なので、実在する friend のときだけ作用させる
  const friend = await db
    .prepare(`SELECT id FROM friends WHERE id = ?`)
    .bind(friendId)
    .first<{ id: string }>();
  if (!friend) return { status: 'ignored', reason: 'friend_not_found' };

  if (!(await claimLegacyStripeEventApply(db, eventRow.id))) {
    return { status: 'ignored', reason: 'legacy_already_applied' };
  }

  if (envelope.type === 'payment_intent.succeeded') {
    await deps.applyScoring(db, friendId, 'purchase');

    const productId = metadata.product_id;
    if (productId) {
      const tag = await db
        .prepare(`SELECT id FROM tags WHERE name = ?`)
        .bind(`purchased_${productId}`)
        .first<{ id: string }>();
      if (tag) {
        await db
          .prepare(
            `INSERT OR IGNORE INTO friend_tags (friend_id, tag_id, assigned_at) VALUES (?, ?, ?)`,
          )
          .bind(friendId, tag.id, jstNow())
          .run();
      }
    }

    await deps.fireEvent(db, 'cv_fire', {
      friendId,
      eventData: {
        type: 'purchase',
        amount: numberField(object, 'amount'),
        stripeEventId: envelope.id,
      },
    });
    return { status: 'done' };
  }

  const cancelledTag = await db
    .prepare(`SELECT id FROM tags WHERE name = 'subscription_cancelled'`)
    .first<{ id: string }>();
  if (cancelledTag) {
    await db
      .prepare(`INSERT OR IGNORE INTO friend_tags (friend_id, tag_id, assigned_at) VALUES (?, ?, ?)`)
      .bind(friendId, cancelledTag.id, jstNow())
      .run();
  }
  return { status: 'done' };
}

/**
 * 1 イベントの反映。**イベント型を先に判定する** のが要点 — Dispute は metadata を
 * 継承しないので、metadata の有無で先に振り分けると返金系が互換 handler に落ちる。
 */
export async function applyStripeEvent(
  db: D1Database,
  eventRow: StripeEventRow,
  deps: ApplyStripeEventDeps = {},
): Promise<ApplyOutcome> {
  if (!eventRow.payload) return { status: 'failed', error: 'payload_missing' };

  let envelope: StripeEventEnvelope;
  try {
    envelope = JSON.parse(eventRow.payload) as StripeEventEnvelope;
  } catch {
    return { status: 'failed', error: 'payload_unparsable' };
  }

  const object = eventObject(envelope);
  const metadata = metadataOf(object);

  if (REFUND_EVENT_TYPES.has(envelope.type)) {
    const { payment, hadMetadata } = await resolveRefundPayment(db, object, metadata);
    if (payment) return applyRefundEvent(db, envelope, payment);
    if (hadMetadata) {
      // metadata が決済を指しているのに行が無い = 決済基盤由来の異常
      return { status: 'failed', error: `metadata.payment_id の決済が存在しません: ${metadata.payment_id}` };
    }
    // 決済基盤由来の証拠が無い返金 (既存の汎用フロー等)。無関係な返金で未処理一覧を
    // 恒久滞留させない
    return { status: 'ignored', reason: 'refund_unrelated_to_payments' };
  }

  if (metadata.payment_id) {
    if (metadata.purpose && !KNOWN_PAYMENT_PURPOSES.has(metadata.purpose)) {
      return { status: 'failed', error: `未知の purpose: ${metadata.purpose}` };
    }
    const payment = await getPaymentById(db, metadata.payment_id);
    if (!payment) {
      return { status: 'failed', error: `metadata.payment_id の決済が存在しません: ${metadata.payment_id}` };
    }

    if (PAID_EVENT_TYPES.has(envelope.type)) {
      return applyPaidEvent(db, envelope, payment, metadata, deps);
    }
    if (envelope.type === 'checkout.session.expired' || envelope.type === 'checkout.session.async_payment_failed') {
      return applySessionClosedEvent(db, envelope, payment);
    }
    if (envelope.type === 'payment_intent.payment_failed') {
      // 記録のみ。pending のまま残し、本人の再試行で復帰させる
      return { status: 'done' };
    }
    return { status: 'ignored', reason: 'unhandled_payment_type' };
  }

  // Session id / PI id だけで決済行に辿れる遅着イベント (metadata 欠落時の保険)
  const sessionId = stringField(object, 'id');
  if (envelope.type === 'checkout.session.expired' && sessionId) {
    const bySession = await getPaymentByStripeSessionId(db, sessionId);
    if (bySession) return applySessionClosedEvent(db, envelope, bySession);
  }

  if (!deps.legacy) return { status: 'ignored', reason: 'legacy_handler_unavailable' };
  return applyLegacyEvent(db, eventRow, envelope, deps.legacy);
}

/** claim → 反映 → 確定の 1 件分。claim を取れなければ何もしない */
export async function claimAndApplyStripeEvent(
  db: D1Database,
  eventId: string,
  deps: ApplyStripeEventDeps = {},
  now: string = jstNow(),
): Promise<ApplyOutcome | null> {
  const claimed = await claimStripeEventProcessing(db, eventId, now);
  if (!claimed) return null;

  let outcome: ApplyOutcome;
  try {
    outcome = await applyStripeEvent(db, claimed, deps);
  } catch (error) {
    outcome = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }

  if (outcome.status === 'failed') {
    await resolveStripeEvent(db, {
      id: eventId,
      status: 'failed',
      lastError: outcome.error,
      nextAttemptAt: stripeEventBackoffAt(now, claimed.attempts),
    });
  } else {
    await resolveStripeEvent(db, {
      id: eventId,
      status: outcome.status === 'ignored' ? 'ignored' : 'done',
      lastError: outcome.status === 'ignored' ? outcome.reason : null,
    });
  }
  return outcome;
}

export interface StripeEventApplyRunResult {
  claimed: number;
  done: number;
  ignored: number;
  failed: number;
  recovered: number;
  /** 予算切れで次 tick へ回した件数 (§9 の縮退) */
  deferred: number;
}

/** 毎分 tick の反映ジョブ。件数上限は PAYMENT_JOB_LIMIT (RT-P2-2 の再導出・唯一の正) */
export async function runStripeEventApply(
  db: D1Database,
  deps: ApplyStripeEventDeps = {},
  options: { limit?: number; now?: string; budget?: PaymentBudget } = {},
): Promise<StripeEventApplyRunResult> {
  const now = options.now ?? jstNow();
  const limit = options.limit ?? PAYMENT_JOB_LIMIT.apply;
  const budget = options.budget;
  const result: StripeEventApplyRunResult = {
    claimed: 0,
    done: 0,
    ignored: 0,
    failed: 0,
    recovered: 0,
    deferred: 0,
  };

  result.recovered = await recoverStuckStripeEvents(db, now);

  const rows = await listStripeEventsForProcessing(db, now, limit);
  for (const [index, row] of rows.entries()) {
    if (budget && budget.remaining < PAYMENT_JOB_COST.apply) {
      result.deferred = rows.length - index;
      break;
    }
    budget?.consume(PAYMENT_JOB_COST.apply);
    const outcome = await claimAndApplyStripeEvent(db, row.id, deps, now);
    if (!outcome) continue;
    result.claimed += 1;
    if (outcome.status === 'done') result.done += 1;
    else if (outcome.status === 'ignored') result.ignored += 1;
    else result.failed += 1;
  }
  return result;
}
