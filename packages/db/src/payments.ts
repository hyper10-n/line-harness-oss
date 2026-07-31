import { jstNow, toJstString } from './utils.js';
// =============================================================================
// 決済 (F13) — 行 CRUD・発行・paid 単調遷移・claim 系・検出クエリ
//
// 一回性と排他はすべて DB の制約で担保する:
//   - 部分 UNIQUE idx_payments_live (purpose, target_id) WHERE status IN ('pending','paid')
//       … 1 対象 = 有効な決済 1 本
//   - UNIQUE (purpose, target_id) on payment_links … トークンは対象に紐づき不変
//   - UNIQUE (payment_id, kind) on payment_notifications … 1 決済 × 1 種別は 1 回まで
//   - PRIMARY KEY (friend_id, livemode) on stripe_customers … test / live を同時保持
// 「読んでから書く」の 2 手は競合するので、状態を動かす操作はすべて WHERE に
// 前提条件を畳み込んだ CAS にする (0 行 = 割り込みがあった、として扱う)。
//
// 時刻の規則 (実装要件定義書 §6-1): SQL の述語で比較する時刻はすべて toJstString 形式
// (`YYYY-MM-DDTHH:mm:ss.sss+09:00`) 同士の辞書順比較。閾値は JS 側で構築してバインドし、
// SQLite の datetime() は使わない (オフセット付き入力を別書式に正規化して辞書順が壊れる)。
// DDL の DEFAULT で埋まる created_at / updated_at はサフィックス無し書式なので述語に混ぜない。
// =============================================================================

export type PaymentStatusCode =
  | 'pending'
  | 'paid'
  | 'expired'
  | 'canceled'
  | 'failed'
  | 'refunded';

export type PaymentEffectsStatusCode =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'held';

export type PaymentNotificationKindCode = 'link' | 'reminder' | 'paid' | 'expired';

export type PaymentNotificationResultCode = 'sending' | 'success' | 'failed' | 'unknown';

/** 後続作用の自動リトライ上限 (§8-1)。到達後は管理画面の「再試行」で人が再開する */
export const PAYMENT_EFFECTS_MAX_ATTEMPTS = 5;

/** claim の stuck 判定閾値 (分)。session / effects で同値 (判断 #3) */
export const PAYMENT_CLAIM_STUCK_MINUTES = 10;

export interface PaymentRow {
  id: string;
  purpose: string;
  target_id: string;
  line_account_id: string;
  friend_id: string | null;
  amount: number;
  currency: string;
  status: PaymentStatusCode;
  due_at: string;
  stripe_session_id: string | null;
  stripe_session_url: string | null;
  session_expires_at: string | null;
  session_seq: number;
  session_claimed_at: string | null;
  session_request: string | null;
  session_request_seq: number | null;
  stripe_payment_intent: string | null;
  stripe_charge_id: string | null;
  livemode: number | null;
  paid_at: string | null;
  refunded_at: string | null;
  refunded_amount: number | null;
  session_checked_at: string | null;
  expired_at: string | null;
  canceled_at: string | null;
  effects_status: PaymentEffectsStatusCode;
  effects_claimed_at: string | null;
  effects_attempts: number;
  effects_error: string | null;
  integrity_error: string | null;
  /** (d) cv_fire を発火した時刻 (at-most-once の claim マーカー — §8-2 / 057) */
  cv_fired_at: string | null;
  rev: string;
  created_at: string;
  updated_at: string;
}

export interface PaymentPurposeRow {
  code: string;
  name: string;
  default_amount: number;
  currency: string;
  kind: 'issued' | 'self_serve';
  is_active: number;
  created_at: string;
}

export interface PaymentLinkRow {
  token: string;
  purpose: string;
  target_id: string;
  revoked: number;
  open_count: number;
  last_open_at: string | null;
  created_at: string;
}

export interface PaymentNotificationRow {
  id: string;
  payment_id: string;
  kind: PaymentNotificationKindCode;
  result: PaymentNotificationResultCode;
  sent_friend_id: string | null;
  sent_line_user_id: string | null;
  rendered_content: string | null;
  messages_log_id: string | null;
  failure_reason: string | null;
  rev: string;
  created_at: string;
  updated_at: string;
}

export interface StripeCustomerRow {
  friend_id: string;
  livemode: number;
  stripe_customer_id: string;
  created_at: string;
}

/**
 * UNIQUE 制約違反かどうか。部分 UNIQUE idx_payments_live に弾かれる経路
 * (expired/canceled → paid の救済 vs 再発行済み pending) を例外ではなく
 * 呼び出し側が扱える帰結に落とすために使う。
 */
function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

function changesOf(result: { meta?: { changes?: number } }): number {
  return result.meta?.changes ?? 0;
}

/** now から minutes 分だけ過去 / 未来の閾値を toJstString 形式で作る */
export function jstOffsetFrom(base: string, minutes: number): string {
  return toJstString(new Date(new Date(base).getTime() + minutes * 60_000));
}

// ─── purpose マスタ ─────────────────────────────────────────────────────────

export async function getPaymentPurpose(
  db: D1Database,
  code: string,
): Promise<PaymentPurposeRow | null> {
  return db
    .prepare(`SELECT * FROM payment_purposes WHERE code = ?`)
    .bind(code)
    .first<PaymentPurposeRow>();
}

// ─── 行の取得 ────────────────────────────────────────────────────────────────

export async function getPaymentById(db: D1Database, id: string): Promise<PaymentRow | null> {
  return db.prepare(`SELECT * FROM payments WHERE id = ?`).bind(id).first<PaymentRow>();
}

/**
 * 対象の「有効な決済」。部分 UNIQUE により最大 1 行なので LIMIT ではなく first で足りる。
 */
export async function getLivePaymentByTarget(
  db: D1Database,
  purpose: string,
  targetId: string,
): Promise<PaymentRow | null> {
  return db
    .prepare(
      `SELECT * FROM payments
        WHERE purpose = ? AND target_id = ? AND status IN ('pending', 'paid')`,
    )
    .bind(purpose, targetId)
    .first<PaymentRow>();
}

/** 選考ボードの決済状態列 1 行分 (§12-1) */
export interface PaymentBoardSummary {
  target_id: string;
  payment_id: string;
  status: PaymentStatusCode;
  due_at: string;
  paid_at: string | null;
  /** 決済リンクの発行有無。URL を出す / 個別送信できるかの判定材料 */
  link_issued: number;
  link_revoked: number;
}

/**
 * 選考ボード用の決済サマリを**一括**で取る (判断 #22)。
 *
 * 応募ごとに引くと N+1 でサブリクエスト予算を食い潰すので、cohort 分の
 * target_id をまとめて IN 句に入れて 1 文で返す。対象は live 行 (pending / paid)
 * のみ — 部分 UNIQUE があるので target ごとに高々 1 行に決まる。
 */
export async function listPaymentBoardSummaries(
  db: D1Database,
  purpose: string,
  targetIds: string[],
): Promise<PaymentBoardSummary[]> {
  if (targetIds.length === 0) return [];
  const placeholders = targetIds.map(() => '?').join(', ');
  const result = await db
    .prepare(
      `SELECT p.target_id, p.id AS payment_id, p.status, p.due_at, p.paid_at,
              CASE WHEN l.token IS NULL THEN 0 ELSE 1 END AS link_issued,
              COALESCE(l.revoked, 0) AS link_revoked
         FROM payments p
         LEFT JOIN payment_links l ON l.purpose = p.purpose AND l.target_id = p.target_id
        WHERE p.purpose = ? AND p.status IN ('pending', 'paid')
          AND p.target_id IN (${placeholders})`,
    )
    .bind(purpose, ...targetIds)
    .all<PaymentBoardSummary>();
  return result.results ?? [];
}

/**
 * 「confirmed 経験のある応募」を cohort 単位で**一括**判定する (§12-1 の裁定待ち
 * バッジ・判断 #17 の経験ベース判定)。
 *
 * 応募ごとに `reachedStatusesOf` を呼ぶと N+1 になりボードの表示で予算を食うため、
 * 遷移ログを 1 文で畳む。`json_extract` は壊れた JSON で例外になるので
 * `json_valid` を通す (juku-drafts と同じ規則)。現在 confirmed の応募は履歴が
 * 欠けていても経験ありとして扱う (判断 #17 のログ欠落時の縮退)。
 */
export async function listConfirmedExperiencedApplicationIds(
  db: D1Database,
  cohort: string,
): Promise<Set<string>> {
  const result = await db
    .prepare(
      `SELECT a.id
         FROM juku_applications a
        WHERE a.cohort = ?
          AND (a.status = 'confirmed'
               OR EXISTS (
                 SELECT 1 FROM juku_activity_log l
                  WHERE l.application_id = a.id AND l.kind = 'status'
                    AND json_extract(CASE WHEN json_valid(l.detail) THEN l.detail END, '$.to')
                        = 'confirmed'
               ))`,
    )
    .bind(cohort)
    .all<{ id: string }>();
  return new Set((result.results ?? []).map((row) => row.id));
}

/**
 * KPI 8「決済完了数」(§12-4)。**held を除外しない** —— held でも入金は完了して
 * おり、金額指標を狭めるのは上流ダッシュボード仕様 §4-1 の定義変更に当たる
 * (タグ側 §8-3 は held を除く。乖離は上流 §4-3 が許容する)。
 */
export async function countPaidPaymentsForCohort(
  db: D1Database,
  purpose: string,
  cohort: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT p.target_id) AS n
         FROM payments p
         JOIN juku_applications a ON a.id = p.target_id
        WHERE p.purpose = ? AND p.status = 'paid' AND a.cohort = ?`,
    )
    .bind(purpose, cohort)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * cohort 分の target_id のうち、決済行が **1 本でも存在する** 応募 (status 不問)。
 *
 * §12-1 の警告 (未入金確定 / 資格喪失の裁定待ち) を「F13 導入以降 = 決済を経た応募」に
 * 限定するために使う。導入前に確定・辞退まで進んだ応募は payments 行を持たないので、
 * これで除外しないと全件が「未入金で確定」「裁定待ち」の誤警告になり、破壊的操作ボタンが
 * 一斉表示される。live 判定ではない (refunded / canceled も含む) — 決済を経た事実を見る。
 * 応募ごとに引くと N+1 なので cohort 分を IN 句で 1 文にまとめる (判断 #22)。
 */
export async function listPaymentExperiencedTargetIds(
  db: D1Database,
  purpose: string,
  targetIds: string[],
): Promise<Set<string>> {
  if (targetIds.length === 0) return new Set();
  const placeholders = targetIds.map(() => '?').join(', ');
  const result = await db
    .prepare(
      `SELECT DISTINCT target_id FROM payments
        WHERE purpose = ? AND target_id IN (${placeholders})`,
    )
    .bind(purpose, ...targetIds)
    .all<{ target_id: string }>();
  return new Set((result.results ?? []).map((row) => row.target_id));
}

/** 対象の決済を新しい順に。返金後の再発行などで複数行になる */
export async function listPaymentsByTarget(
  db: D1Database,
  purpose: string,
  targetId: string,
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM payments WHERE purpose = ? AND target_id = ? ORDER BY created_at DESC`,
    )
    .bind(purpose, targetId)
    .all<PaymentRow>();
  return result.results;
}

export async function getPaymentByStripeSessionId(
  db: D1Database,
  sessionId: string,
): Promise<PaymentRow | null> {
  return db
    .prepare(`SELECT * FROM payments WHERE stripe_session_id = ?`)
    .bind(sessionId)
    .first<PaymentRow>();
}

export async function getPaymentByPaymentIntent(
  db: D1Database,
  paymentIntentId: string,
): Promise<PaymentRow | null> {
  return db
    .prepare(`SELECT * FROM payments WHERE stripe_payment_intent = ?`)
    .bind(paymentIntentId)
    .first<PaymentRow>();
}

/** charge id は UNIQUE ではない (返金の行解決の最後の手段 — §5-4) */
export async function getPaymentByChargeId(
  db: D1Database,
  chargeId: string,
): Promise<PaymentRow | null> {
  return db
    .prepare(`SELECT * FROM payments WHERE stripe_charge_id = ? ORDER BY created_at DESC`)
    .bind(chargeId)
    .first<PaymentRow>();
}

// ─── 発行 (§6-1) ────────────────────────────────────────────────────────────

export interface IssuePaymentInput {
  purpose: string;
  targetId: string;
  lineAccountId: string;
  friendId: string | null;
  amount: number;
  currency: string;
  /** toJstString 形式。呼び出し側が暦日 → 23:59:59 JST の正規化まで済ませて渡す */
  dueAt: string;
}

export interface IssuePaymentResult {
  payment: PaymentRow;
  /** false = 既存の有効な決済を再利用した (二重発行しない) */
  created: boolean;
}

/**
 * 決済の発行。二重発行を防ぐのは部分 UNIQUE idx_payments_live であって事前の
 * 存在確認ではない。事前確認は「よくある方」を 1 クエリで返すための最適化で、
 * 競合したときは INSERT が UNIQUE で弾かれ、勝った行を読み直して返す。
 */
export async function issuePayment(
  db: D1Database,
  input: IssuePaymentInput,
): Promise<IssuePaymentResult> {
  const existing = await getLivePaymentByTarget(db, input.purpose, input.targetId);
  if (existing) return { payment: existing, created: false };

  const id = crypto.randomUUID();
  const now = jstNow();
  try {
    await db
      .prepare(
        `INSERT INTO payments
           (id, purpose, target_id, line_account_id, friend_id, amount, currency,
            status, due_at, session_seq, effects_status, effects_attempts,
            rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, 'pending', 0, ?, ?, ?)`,
      )
      .bind(
        id,
        input.purpose,
        input.targetId,
        input.lineAccountId,
        input.friendId,
        input.amount,
        input.currency,
        input.dueAt,
        crypto.randomUUID(),
        now,
        now,
      )
      .run();
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const raced = await getLivePaymentByTarget(db, input.purpose, input.targetId);
    if (raced) return { payment: raced, created: false };
    throw error;
  }

  return { payment: (await getPaymentById(db, id))!, created: true };
}

// ─── 決済リンク (§6-1) ──────────────────────────────────────────────────────

/** 128bit 乱数の base64url。トークンは対象に紐づき、決済行を作り直しても不変 */
export function generatePaymentLinkToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function getPaymentLinkByToken(
  db: D1Database,
  token: string,
): Promise<PaymentLinkRow | null> {
  return db
    .prepare(`SELECT * FROM payment_links WHERE token = ?`)
    .bind(token)
    .first<PaymentLinkRow>();
}

export async function getPaymentLinkByTarget(
  db: D1Database,
  purpose: string,
  targetId: string,
): Promise<PaymentLinkRow | null> {
  return db
    .prepare(`SELECT * FROM payment_links WHERE purpose = ? AND target_id = ?`)
    .bind(purpose, targetId)
    .first<PaymentLinkRow>();
}

/**
 * リンクの get-or-create。UNIQUE (purpose, target_id) の INSERT OR IGNORE なので
 * 同時発行が衝突しても例外にならず、先に入った 1 本が正になる。
 */
export async function ensurePaymentLink(
  db: D1Database,
  purpose: string,
  targetId: string,
): Promise<PaymentLinkRow> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO payment_links (token, purpose, target_id, revoked, open_count)
       VALUES (?, ?, ?, 0, 0)`,
    )
    .bind(generatePaymentLinkToken(), purpose, targetId)
    .run();
  return (await getPaymentLinkByTarget(db, purpose, targetId))!;
}

/** 一致検証を通過した後にだけ呼ぶ (§6-3 ④)。無検証の開封計上をしない */
export async function recordPaymentLinkOpen(db: D1Database, token: string): Promise<void> {
  await db
    .prepare(
      `UPDATE payment_links SET open_count = open_count + 1, last_open_at = ? WHERE token = ?`,
    )
    .bind(jstNow(), token)
    .run();
}

export async function setPaymentLinkRevoked(
  db: D1Database,
  purpose: string,
  targetId: string,
  revoked: boolean,
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE payment_links SET revoked = ? WHERE purpose = ? AND target_id = ?`)
    .bind(revoked ? 1 : 0, purpose, targetId)
    .run();
  return changesOf(result) === 1;
}

// ─── paid 遷移 (§5-4) ───────────────────────────────────────────────────────

/**
 * paid 遷移の帰結。
 *   paid       … 1 段目 CAS 成立。自動 effects へ進む
 *   held       … 2 段目 CAS 成立 (取消済み / 無効化中の行への入金)。人の裁定待ち
 *   backfilled … 既に paid / refunded。状態と paid_at は動かさず NULL 列だけ埋めた
 *   conflict   … 部分 UNIQUE に弾かれた (同一対象に再発行済みの live 行がある)
 */
export type MarkPaymentPaidOutcome = 'paid' | 'held' | 'backfilled' | 'conflict';

export interface MarkPaymentPaidInput {
  paymentId: string;
  /** イベントから取り出した確定値。NULL は「そのイベントに含まれない」を意味する */
  paidAt: string;
  stripeSessionId?: string | null;
  stripePaymentIntent?: string | null;
  stripeChargeId?: string | null;
  livemode?: number | null;
  /** 2 段目 (held) 成立時に同一文で書き込む事由。人へ渡す唯一の手掛かり */
  heldIntegrityError: string;
}

/**
 * 単調・冪等な paid 遷移。適用順は 3 段で固定する (2 段目で止める実装は誤り):
 *   ① 通常経路の CAS — リンク無効化中の行は除外し、自動 effects へ進ませる
 *   ② 0 行なら救済 CAS — canceled / 無効化中も paid にはするが effects_status='held'
 *      にして自動実行させない (管理者が止めた決済への滑り込み支払いは人の判断)
 *   ③ 0 行なら補完 UPDATE — 既に paid / refunded。金銭事実の記録だけ足す
 */
export async function markPaymentPaid(
  db: D1Database,
  input: MarkPaymentPaidInput,
): Promise<MarkPaymentPaidOutcome> {
  const now = jstNow();
  const linkRevoked = `EXISTS (
      SELECT 1 FROM payment_links
       WHERE purpose = payments.purpose AND target_id = payments.target_id AND revoked = 1
    )`;

  const setClause = `status = 'paid',
        paid_at = COALESCE(paid_at, ?),
        stripe_session_id = COALESCE(stripe_session_id, ?),
        stripe_payment_intent = COALESCE(stripe_payment_intent, ?),
        stripe_charge_id = COALESCE(stripe_charge_id, ?),
        livemode = COALESCE(livemode, ?),
        rev = ?,
        updated_at = ?`;

  const values = [
    input.paidAt,
    input.stripeSessionId ?? null,
    input.stripePaymentIntent ?? null,
    input.stripeChargeId ?? null,
    input.livemode ?? null,
  ];

  try {
    const primary = await db
      .prepare(
        `UPDATE payments SET ${setClause}
          WHERE id = ? AND status IN ('pending', 'expired', 'failed') AND NOT ${linkRevoked}`,
      )
      .bind(...values, crypto.randomUUID(), now, input.paymentId)
      .run();
    if (changesOf(primary) === 1) return 'paid';

    const rescue = await db
      .prepare(
        `UPDATE payments SET ${setClause},
                effects_status = 'held',
                integrity_error = ?
          WHERE id = ? AND status IN ('pending', 'expired', 'failed', 'canceled')`,
      )
      .bind(...values, crypto.randomUUID(), now, input.heldIntegrityError, input.paymentId)
      .run();
    if (changesOf(rescue) === 1) return 'held';

    // 既に paid / refunded。状態も paid_at も動かさず、欠けている id 系だけ埋める。
    // refunded 行への paid 遅着は「返金より先に支払いがあった」順序逆転の正常ケース
    await db
      .prepare(
        `UPDATE payments
            SET stripe_session_id = COALESCE(stripe_session_id, ?),
                stripe_payment_intent = COALESCE(stripe_payment_intent, ?),
                stripe_charge_id = COALESCE(stripe_charge_id, ?),
                livemode = COALESCE(livemode, ?),
                rev = ?,
                updated_at = ?
          WHERE id = ?`,
      )
      .bind(
        input.stripeSessionId ?? null,
        input.stripePaymentIntent ?? null,
        input.stripeChargeId ?? null,
        input.livemode ?? null,
        crypto.randomUUID(),
        now,
        input.paymentId,
      )
      .run();
    return 'backfilled';
  } catch (error) {
    if (isUniqueConstraintError(error)) return 'conflict';
    throw error;
  }
}

/**
 * 返金の記録 (§5-4)。amount_refunded は Charge の累積値なので単調更新する。
 * 素の MAX は初期値 NULL を返すため COALESCE が必須 — 順序逆転・並行処理でも
 * 巻き戻らない。累積値が行 amount に達したときだけ refunded へ落とす。
 */
export async function recordPaymentRefund(
  db: D1Database,
  input: { paymentId: string; refundedAmount: number; refundedAt: string; chargeId?: string | null },
): Promise<PaymentRow | null> {
  const now = jstNow();
  await db
    .prepare(
      `UPDATE payments
          SET refunded_amount = MAX(COALESCE(refunded_amount, 0), ?),
              stripe_charge_id = COALESCE(stripe_charge_id, ?),
              rev = ?,
              updated_at = ?
        WHERE id = ?`,
    )
    .bind(input.refundedAmount, input.chargeId ?? null, crypto.randomUUID(), now, input.paymentId)
    .run();

  // 全額到達でのみ refunded へ。refunded → paid の逆行はしない
  await db
    .prepare(
      `UPDATE payments
          SET status = 'refunded',
              refunded_at = COALESCE(refunded_at, ?),
              rev = ?,
              updated_at = ?
        WHERE id = ? AND status = 'paid' AND refunded_amount >= amount`,
    )
    .bind(input.refundedAt, crypto.randomUUID(), now, input.paymentId)
    .run();

  return getPaymentById(db, input.paymentId);
}

/**
 * Session 欄のクリア。照会した session id と行の記録が一致する場合のみ消す
 * (照会中に新 Session が確定した行の欄を旧応答で消さない — §5-4 / §12-5)。
 */
export async function clearPaymentSession(
  db: D1Database,
  paymentId: string,
  expectedSessionId: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET stripe_session_id = NULL,
              stripe_session_url = NULL,
              session_expires_at = NULL,
              rev = ?,
              updated_at = ?
        WHERE id = ? AND stripe_session_id = ?`,
    )
    .bind(crypto.randomUUID(), jstNow(), paymentId, expectedSessionId)
    .run();
  return changesOf(result) === 1;
}

/**
 * 整合エラーの記録。生文字列を保持し、解消は同じ文字列を CAS 条件にする。
 *
 * **上書きせず併合する** (P2-C3): 1 件の決済で複数 note が出る (例 返金割り込み +
 * 遷移不能) と、上書きだと最後の 1 件しか残らず調査起点が消える。最初の note を
 * 残して別 note は改行で追記する。`instr` で既出を弾くので effects の再走で同じ
 * note が積み増さない (冪等)。解消は保存後の生文字列全体を突合するので、併合後の
 * 文字列がそのまま `clearPaymentIntegrityError` の CAS 条件になる。
 */
export async function recordPaymentIntegrityError(
  db: D1Database,
  paymentId: string,
  integrityError: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE payments
          SET integrity_error = CASE
                WHEN integrity_error IS NULL OR integrity_error = '' THEN ?
                WHEN instr(integrity_error, ?) > 0 THEN integrity_error
                ELSE integrity_error || char(10) || ?
              END,
              rev = ?, updated_at = ?
        WHERE id = ?`,
    )
    .bind(integrityError, integrityError, integrityError, crypto.randomUUID(), jstNow(), paymentId)
    .run();
}

/**
 * (d) cv_fire の at-most-once claim (RT-P2-3・4)。`cv_fired_at` を CAS で立て、
 * 勝った 1 実行だけが fireEvent する。claim (effects) は at-least-once なので stuck
 * 回収・返金ガードの再走で handler は複数回走り得るが、発火だけは 1 回に固定する
 * (event-bus に payment_id 受け手 dedup が無く、automation 経由 LINE の二重送信を
 * 避ける方を優先する — §8-2 (d))。
 */
export async function claimPaymentCvFire(db: D1Database, paymentId: string): Promise<boolean> {
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE payments SET cv_fired_at = ?, rev = ?, updated_at = ?
        WHERE id = ? AND cv_fired_at IS NULL`,
    )
    .bind(now, crypto.randomUUID(), now, paymentId)
    .run();
  return changesOf(result) === 1;
}

/** 解消操作。読んだ時点の生文字列と一致しなければ書かない (seminar の rawError と同規則) */
export async function clearPaymentIntegrityError(
  db: D1Database,
  paymentId: string,
  expectedError: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments SET integrity_error = NULL, rev = ?, updated_at = ?
        WHERE id = ? AND integrity_error = ?`,
    )
    .bind(crypto.randomUUID(), jstNow(), paymentId, expectedError)
    .run();
  return changesOf(result) === 1;
}

// ─── Session 発行の直列化 (§6-2) ────────────────────────────────────────────

export interface ClaimPaymentSessionResult {
  /** claim を取れた勝者だけ非 null。敗者は記録済み Session へ誘導する */
  payment: PaymentRow | null;
  seq: number | null;
}

/**
 * 手順 1: claim CAS。session_seq を進めて claim 時刻を刻む。
 * session_request (旧世代の snapshot) には触れない — 上書きすると stuck 回収に
 * 必要な旧パラメータが失われる。
 */
export async function claimPaymentSession(
  db: D1Database,
  paymentId: string,
  now: string = jstNow(),
): Promise<ClaimPaymentSessionResult> {
  const stuckBefore = jstOffsetFrom(now, -PAYMENT_CLAIM_STUCK_MINUTES);
  const result = await db
    .prepare(
      `UPDATE payments
          SET session_seq = session_seq + 1,
              session_claimed_at = ?,
              rev = ?,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND (session_claimed_at IS NULL OR session_claimed_at < ?)`,
    )
    .bind(now, crypto.randomUUID(), now, paymentId, stuckBefore)
    .run();
  if (changesOf(result) !== 1) return { payment: null, seq: null };

  // 勝者は 10 分間 claim を保持するので、読み直しの間に別 claim は成立しない
  const row = await getPaymentById(db, paymentId);
  return { payment: row, seq: row?.session_seq ?? null };
}

/** 手順 3: snapshot 保存。自 claim (seq 一致) の確認付き */
export async function savePaymentSessionRequest(
  db: D1Database,
  paymentId: string,
  seq: number,
  sessionRequest: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET session_request = ?, session_request_seq = session_seq, rev = ?, updated_at = ?
        WHERE id = ? AND session_seq = ?`,
    )
    .bind(sessionRequest, crypto.randomUUID(), jstNow(), paymentId, seq)
    .run();
  return changesOf(result) === 1;
}

/**
 * claim の解放。確定 CAS を通らない経路が 10 分間新規 claim を塞がないようにする。
 * discardSnapshot=false は照会失敗分岐専用 — 未処理 snapshot を破棄すると旧世代回収の
 * 機会が失われるため温存する (残骸は expires_at 経過後に 4xx 破棄規則が自己解消する)。
 */
export async function releasePaymentSessionClaim(
  db: D1Database,
  paymentId: string,
  seq: number,
  opts: { discardSnapshot: boolean },
): Promise<boolean> {
  const snapshotClause = opts.discardSnapshot
    ? `, session_request = NULL, session_request_seq = NULL`
    : '';
  const result = await db
    .prepare(
      `UPDATE payments
          SET session_claimed_at = NULL${snapshotClause}, rev = ?, updated_at = ?
        WHERE id = ? AND session_seq = ?`,
    )
    .bind(crypto.randomUUID(), jstNow(), paymentId, seq)
    .run();
  return changesOf(result) === 1;
}

/** 回収再送が「取得不能」と確定したときの snapshot 破棄 (§6-2 手順 2 の 4xx 規則) */
export async function discardPaymentSessionRequest(
  db: D1Database,
  paymentId: string,
  seq: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET session_request = NULL, session_request_seq = NULL, rev = ?, updated_at = ?
        WHERE id = ? AND session_seq = ?`,
    )
    .bind(crypto.randomUUID(), jstNow(), paymentId, seq)
    .run();
  return changesOf(result) === 1;
}

/**
 * 手順 5: 確定 CAS。revoked の検査を同一文に相関サブクエリで畳み込む — 事前再読と
 * のすき間で revoke が割り込んでも原子的に弾く。0 行なら呼び出し側は作成済み
 * Session を即 expire する補償を行い、URL を返してはいけない。
 */
export async function finalizePaymentSession(
  db: D1Database,
  input: {
    paymentId: string;
    seq: number;
    sessionId: string;
    sessionUrl: string;
    sessionExpiresAt: string;
  },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET stripe_session_id = ?,
              stripe_session_url = ?,
              session_expires_at = ?,
              session_claimed_at = NULL,
              session_request = NULL,
              session_request_seq = NULL,
              rev = ?,
              updated_at = ?
        WHERE id = ?
          AND session_seq = ?
          AND status = 'pending'
          AND NOT EXISTS (
                SELECT 1 FROM payment_links
                 WHERE purpose = payments.purpose
                   AND target_id = payments.target_id
                   AND revoked = 1
              )`,
    )
    .bind(
      input.sessionId,
      input.sessionUrl,
      input.sessionExpiresAt,
      crypto.randomUUID(),
      jstNow(),
      input.paymentId,
      input.seq,
    )
    .run();
  return changesOf(result) === 1;
}

// ─── 後続作用の claim (§8-1) ────────────────────────────────────────────────

/** claim 対象の抽出。'held' が入らないので裁定待ちは構造的に自動実行されない */
export async function listPaymentsForEffects(
  db: D1Database,
  limit: number,
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM payments
        WHERE status = 'paid'
          AND effects_status IN ('pending', 'failed')
          AND effects_attempts < ?
        ORDER BY paid_at ASC
        LIMIT ?`,
    )
    .bind(PAYMENT_EFFECTS_MAX_ATTEMPTS, limit)
    .all<PaymentRow>();
  return result.results;
}

/** 取得条件を claim の WHERE でも再検証する (並行 worker が試行上限を破らない) */
export async function claimPaymentEffects(
  db: D1Database,
  paymentId: string,
  now: string = jstNow(),
): Promise<PaymentRow | null> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET effects_status = 'running',
              effects_claimed_at = ?,
              effects_attempts = effects_attempts + 1,
              rev = ?,
              updated_at = ?
        WHERE id = ?
          AND status = 'paid'
          AND effects_status IN ('pending', 'failed')
          AND effects_attempts < ?`,
    )
    .bind(now, crypto.randomUUID(), now, paymentId, PAYMENT_EFFECTS_MAX_ATTEMPTS)
    .run();
  if (changesOf(result) !== 1) return null;
  return getPaymentById(db, paymentId);
}

/**
 * claim の確定。恒久条件 (withdrawn 競合等) は 'done' で終端させる — リトライして
 * も状況が変わらないものを failed のまま回し続けない (§8-1 の終端規則)。
 */
export async function resolvePaymentEffects(
  db: D1Database,
  paymentId: string,
  outcome: 'done' | 'failed',
  effectsError: string | null,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET effects_status = ?, effects_error = ?, rev = ?, updated_at = ?
        WHERE id = ? AND effects_status = 'running'`,
    )
    .bind(outcome, effectsError, crypto.randomUUID(), jstNow(), paymentId)
    .run();
  return changesOf(result) === 1;
}

/** running のまま 10 分超えた claim を failed に戻す (再走 = at-least-once) */
export async function recoverStuckPaymentEffects(
  db: D1Database,
  now: string = jstNow(),
): Promise<number> {
  const stuckBefore = jstOffsetFrom(now, -PAYMENT_CLAIM_STUCK_MINUTES);
  const result = await db
    .prepare(
      `UPDATE payments
          SET effects_status = 'failed',
              effects_error = 'stuck_recovered',
              rev = lower(hex(randomblob(16))),
              updated_at = ?
        WHERE effects_status = 'running'
          AND effects_claimed_at IS NOT NULL
          AND effects_claimed_at < ?`,
    )
    .bind(now, stuckBefore)
    .run();
  return changesOf(result);
}

/** 管理画面の「再試行」(attempts リセット) と「effects 実行」(held → pending) */
export async function resetPaymentEffects(
  db: D1Database,
  paymentId: string,
  from: 'failed' | 'held',
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET effects_status = 'pending',
              effects_attempts = 0,
              effects_error = NULL,
              effects_claimed_at = NULL,
              rev = ?,
              updated_at = ?
        WHERE id = ? AND effects_status = ?
          -- held→pending は「入金済みだが取消/無効化中で裁定待ち」の effects を
          -- 人が起動する操作。返金済み (status != 'paid') の held を pending に戻すと
          -- claim (paid 必須) が二度と取れず、held 一覧からも外れて回収不能になる
          -- (P2-C5)。paid のときだけ戻す (failed 再試行は従来どおり status を見ない)
          ${from === 'held' ? "AND status = 'paid'" : ''}`,
    )
    .bind(crypto.randomUUID(), jstNow(), paymentId, from)
    .run();
  return changesOf(result) === 1;
}

// ─── 期限切れ・自動辞退・リマインド (§9) ────────────────────────────────────

/** 期限切れ候補。件数上限は決済ブロック予算の内数 (判断 #19 = 50 行) */
export async function listPaymentsToExpire(
  db: D1Database,
  now: string,
  limit: number,
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM payments
        WHERE status = 'pending' AND due_at < ?
        ORDER BY due_at ASC
        LIMIT ?`,
    )
    .bind(now, limit)
    .all<PaymentRow>();
  return result.results;
}

/**
 * expired 化。expired_at は自動辞退の猶予窓の起点なので、状態遷移と同じ文で刻む
 * (updated_at は Session 欄クリア・integrity 書き込み・層 1 照会でも動くため、
 * 起点に流用すると窓が再スタートし続けて辞退が恒久停止する)。
 */
export async function expirePayment(
  db: D1Database,
  paymentId: string,
  now: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payments
          SET status = 'expired', expired_at = ?, rev = ?, updated_at = ?
        WHERE id = ? AND status = 'pending' AND due_at < ?`,
    )
    .bind(now, crypto.randomUUID(), now, paymentId, now)
    .run();
  return changesOf(result) === 1;
}

/**
 * 入金期限の更新。§7 の繰り上げ (発行時 +48h の暫定値 → 送信成功時刻 +48h へ
 * 寄せる) と §12-3 の延長操作が使う。pending 限定なのは、支払い済み・取消済み・
 * 期限切れ済みの行の期限を後から動かしても意味が無く、期限切れ判定と自動辞退の
 * 猶予窓 (expired_at 起点) を混乱させるだけのため。
 */
export async function updatePaymentDueAt(
  db: D1Database,
  paymentId: string,
  dueAt: string,
): Promise<boolean> {
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE payments
          SET due_at = ?, rev = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    )
    .bind(dueAt, crypto.randomUUID(), now, paymentId)
    .run();
  return changesOf(result) === 1;
}

/**
 * 自動辞退の対象 (§9-2)。3 つの条件をすべて DB 側で畳み込む:
 *   - 同一 (purpose, target_id) に live 行が無い … 再発行済みの応募を旧 expired 行を
 *     根拠に辞退させない
 *   - expired_at が猶予窓を経過 … 締切直前に開始された支払い (3-D セキュア等) の
 *     completed 到着を待つ。窓の内側なら層 1 の救済照会が先に paid 化する
 *   - 対象応募が accepted / promoted のまま … 既に動いた応募には触れない
 */
// ─── §12-3 管理操作 (M-B2) ───────────────────────────────────────────────────

/**
 * 期限延長 (§12-3)。`due_at` と、繰り上げなら `promotion_deadline` も**同値で**
 * 更新する — 片方だけ動かすと「画面の締切と自動辞退の締切が違う」状態になる。
 *
 * `dueAt` は §6-1 の正規化を通した保存書式 (`+09:00` 付き) で渡すこと。呼び出し側で
 * `normalizeDueAt` を必ず通す（`Z` 付きを素通しすると 9 時間ずれて延長直後に
 * 自動辞退が発火する）。
 */
export async function extendPaymentDueAt(
  db: D1Database,
  input: { paymentId: string; applicationId: string; dueAt: string },
): Promise<boolean> {
  const now = jstNow();
  // 第 1 文が書いた rev を第 2 文の連動条件に使う (P2-C1)。**`due_at = ?` を条件に
  // しない** — 新旧同値の extend だと第 1 文は `due_at < ?` で 0 行なのに、`due_at = ?`
  // は旧値に一致して TRUE になり、payments 不動のまま promotion_deadline だけ動く。
  // 「この呼び出しの第 1 文が実際に書いたか」を rev の一致で見る (C4 と同じ idiom)
  const paymentRev = crypto.randomUUID();
  const [updated] = await db.batch([
    // **単調増加を CAS 条件に畳む** (P1-RT3)。短縮を許すと、生きた Session を
    // 閉じないまま期限だけ前倒しできてしまう —— expired → 自動辞退まで進んだ後に
    // 本人が旧 Session で支払うと「¥98,000 回収・席なし・通知なし」になる。
    // 事前チェックだけだと route と batch の間で状態が動く隙が残るのでここで止める
    db
      .prepare(
        `UPDATE payments SET due_at = ?, rev = ?, updated_at = ?
          WHERE id = ? AND status = 'pending' AND due_at < ?`,
      )
      .bind(input.dueAt, paymentRev, now, input.paymentId, input.dueAt),
    // **第 1 文が通ったときだけ動かす** (P2-C1)。連動させないと「payments は 0 行
    // なのに promotion_deadline だけ進む」= この関数の docstring が防ぐと言っている
    // 「画面の締切と自動辞退の締切が違う」状態そのものを作ってしまう
    db
      .prepare(
        `UPDATE juku_applications
            SET promotion_deadline = ?, rev = ?, updated_at = ?
          WHERE id = ? AND status = 'promoted'
            AND EXISTS (
              SELECT 1 FROM payments
               WHERE id = ? AND rev = ?
            )`,
      )
      .bind(
        input.dueAt,
        crypto.randomUUID(),
        now,
        input.applicationId,
        input.paymentId,
        paymentRev,
      ),
  ]);
  return changesOf(updated) === 1;
}

/**
 * `expired` の再有効化 (§12-3)。締切超過後の救済は延長では効かない
 * (`/pay` は live 行が無いと「受付終了」) ため、`expired → pending` へ戻す。
 *
 * **同一 (purpose, target_id) に他の live 行が無いこと**を同一文の条件にする —
 * 再発行済みの対象で復帰させると部分 UNIQUE `idx_payments_live` に衝突する。
 * `expired_at` はクリアする（残すと猶予窓の計時が古い時刻のまま残る）。
 */
export async function reactivateExpiredPayment(
  db: D1Database,
  input: { paymentId: string; dueAt: string },
): Promise<boolean> {
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE payments
          SET status = 'pending', due_at = ?, expired_at = NULL, rev = ?, updated_at = ?
        WHERE id = ? AND status = 'expired'
          AND NOT EXISTS (
            SELECT 1 FROM payments other
             WHERE other.purpose = payments.purpose
               AND other.target_id = payments.target_id
               AND other.id != payments.id
               AND other.status IN ('pending', 'paid')
          )`,
    )
    .bind(input.dueAt, crypto.randomUUID(), now, input.paymentId)
    .run();
  return changesOf(result) === 1;
}

/**
 * リンクトークンの再生成 (§12-3・漏洩対応)。DELETE + INSERT で新トークンにする。
 * **既送 URL は無効化される** — revoke と違い、本人には新 URL を個別送信で届け直す。
 */
export async function regeneratePaymentLinkToken(
  db: D1Database,
  purpose: string,
  targetId: string,
): Promise<PaymentLinkRow | null> {
  const token = generatePaymentLinkToken();
  const [, inserted] = await db.batch([
    db
      .prepare(`DELETE FROM payment_links WHERE purpose = ? AND target_id = ?`)
      .bind(purpose, targetId),
    db
      .prepare(
        `INSERT INTO payment_links (token, purpose, target_id, revoked, open_count)
         VALUES (?, ?, ?, 0, 0)`,
      )
      .bind(token, purpose, targetId),
  ]);
  if (changesOf(inserted) !== 1) return null;
  return getPaymentLinkByToken(db, token);
}

export async function listPaymentsForAutoWithdraw(
  db: D1Database,
  input: { purpose: string; graceBefore: string; limit: number },
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT p.* FROM payments p
        WHERE p.purpose = ?
          AND p.status = 'expired'
          AND p.expired_at IS NOT NULL
          AND p.expired_at < ?
          AND NOT EXISTS (
                SELECT 1 FROM payments live
                 WHERE live.purpose = p.purpose
                   AND live.target_id = p.target_id
                   AND live.status IN ('pending', 'paid')
              )
          AND EXISTS (
                SELECT 1 FROM juku_applications a
                 WHERE a.id = p.target_id AND a.status IN ('accepted', 'promoted')
              )
          -- **層 1 の救済照会が「成功した」ことまで確かめる** (P1-RT1)。
          -- tick 内の実行順は「層 1 → 辞退」だが、それは*実行*の保証であって
          -- *成功*の保証ではない。reconcile が 429/5xx で猶予窓いっぱい失敗し
          -- 続けても順序だけを根拠に辞退すると、入金済みの ¥98,000 を withdrawn に
          -- して配席まで解放してしまう。Session を発行していない行 (そもそも
          -- 支払えない) か、expired 化より後に一度でも照会できた行だけを対象にする
          AND (p.stripe_session_id IS NULL
               OR (p.session_checked_at IS NOT NULL AND p.session_checked_at > p.expired_at))
        ORDER BY p.expired_at ASC
        LIMIT ?`,
    )
    .bind(input.purpose, input.graceBefore, input.limit)
    .all<PaymentRow>();
  return result.results;
}

/**
 * リマインド対象 (§9-3)。UNIQUE (payment_id, kind) があるので「まだ reminder 行が
 * 無い」ものだけを返す。実際の一回性は claimPaymentNotification の INSERT が担う。
 */
export async function listPaymentsForReminder(
  db: D1Database,
  input: { now: string; windowEnd: string; limit: number },
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT p.* FROM payments p
        WHERE p.status = 'pending'
          AND p.due_at >= ?
          AND p.due_at <= ?
          -- failed は再抽出する (§8-2 (c) の claim 規則は reminder も共通)。
          -- push のエラー応答を受けた = 未達確実なので再送は安全。
          -- sending / unknown / success は push が届いた可能性があるので二度と出さない
          AND NOT EXISTS (
                SELECT 1 FROM payment_notifications n
                 WHERE n.payment_id = p.id AND n.kind = 'reminder'
                   AND n.result != 'failed'
              )
        ORDER BY p.due_at ASC
        LIMIT ?`,
    )
    .bind(input.now, input.windowEnd, input.limit)
    .all<PaymentRow>();
  return result.results;
}

// ─── 取消 (§7 の補償・§12-3 の管理操作) ────────────────────────────────────

/**
 * 送信フローの取消補償 (§7)。「リンクが本人に届いていないことが確実」を単一文の
 * CAS で確かめる — 確認と取消の間に別 run の claim や個別送信の送達が滑り込む
 * TOCTOU を原子的に塞ぐ。両 NOT EXISTS の result != 'failed' 条件は、自分の
 * failed 行が自分の取消を塞がないようにするため (failed 以外はすべて「届いた
 * 可能性」を意味するので取消を塞ぐ)。
 */
export async function cancelPaymentIfUndelivered(
  db: D1Database,
  input: { paymentId: string; applicationId: string; notificationType: string },
): Promise<boolean> {
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE payments
          SET status = 'canceled', canceled_at = ?, rev = ?, updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND NOT EXISTS (
                SELECT 1 FROM juku_notifications
                 WHERE application_id = ? AND type = ? AND result != 'failed'
              )
          AND NOT EXISTS (
                SELECT 1 FROM payment_notifications
                 WHERE payment_id = ? AND kind = 'link' AND result != 'failed'
              )`,
    )
    .bind(
      now,
      crypto.randomUUID(),
      now,
      input.paymentId,
      input.applicationId,
      input.notificationType,
      input.paymentId,
    )
    .run();
  return changesOf(result) === 1;
}

/** 管理操作の取消 (§12-3 ①)。canceled_at は層 1 の 7 日判定の起点 */
export async function cancelPayment(db: D1Database, paymentId: string): Promise<boolean> {
  const now = jstNow();
  const result = await db
    .prepare(
      `UPDATE payments
          SET status = 'canceled', canceled_at = ?, rev = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    )
    .bind(now, crypto.randomUUID(), now, paymentId)
    .run();
  return changesOf(result) === 1;
}

// ─── リコンシリエーション層 1 (§12-5) ───────────────────────────────────────

export interface ReconciliationCandidatesInput {
  now: string;
  /** 照会の再選択を許す間隔 (既定 15 分前) */
  checkedBefore: string;
  /** expired / canceled を拾う遡り境界 (既定 7 日前) */
  settledSince: string;
  limit: number;
}

/**
 * 通常枠。pending に加えて直近 7 日に expired / canceled へ落ちた Session 発行済みの
 * 行も拾う (取消・無効化と支払いの競合の入金事実も webhook 欠落時に回収する)。
 * 判定に expired_at / canceled_at を使うのは、updated_at が他の書き込みでも動くため。
 * session_checked_at 昇順で並べ、照会したら結果を問わず更新することで、上限があっても
 * 全行が 15 分周期で巡回する (同じ行が毎分再選択される飢餓を防ぐ)。
 */
export async function listPaymentsForReconciliation(
  db: D1Database,
  input: ReconciliationCandidatesInput,
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM payments
        WHERE stripe_session_id IS NOT NULL
          AND (
                status = 'pending'
                OR (status = 'expired' AND expired_at IS NOT NULL AND expired_at >= ?)
                OR (status = 'canceled' AND canceled_at IS NOT NULL AND canceled_at >= ?)
              )
          AND (session_checked_at IS NULL OR session_checked_at < ?)
        ORDER BY session_checked_at IS NOT NULL, session_checked_at ASC
        LIMIT ?`,
    )
    .bind(input.settledSince, input.settledSince, input.checkedBefore, input.limit)
    .all<PaymentRow>();
  return result.results;
}

/**
 * 優先枠 (判断 #15)。自動辞退候補 (expired かつ応募が accepted/promoted = 猶予窓が
 * 進行中) は通常上限の外で全件照会する — 順番待ちで実効一巡が「周期 + 待ち」に伸びると
 * 猶予窓を踏み越えて未反映入金のまま辞退が走るため。
 */
export async function listPaymentsForPriorityReconciliation(
  db: D1Database,
  input: { purpose: string; checkedBefore: string; limit: number },
): Promise<PaymentRow[]> {
  const result = await db
    .prepare(
      `SELECT p.* FROM payments p
        WHERE p.purpose = ?
          AND p.stripe_session_id IS NOT NULL
          AND p.status = 'expired'
          AND (p.session_checked_at IS NULL OR p.session_checked_at < ?)
          AND EXISTS (
                SELECT 1 FROM juku_applications a
                 WHERE a.id = p.target_id AND a.status IN ('accepted', 'promoted')
              )
        ORDER BY p.expired_at ASC
        LIMIT ?`,
    )
    .bind(input.purpose, input.checkedBefore, input.limit)
    .all<PaymentRow>();
  return result.results;
}

/** 照会したら結果を問わず刻む。updated_at は業務更新の意味を保つため流用しない */
export async function touchPaymentSessionChecked(
  db: D1Database,
  paymentId: string,
  now: string,
): Promise<void> {
  await db
    .prepare(`UPDATE payments SET session_checked_at = ? WHERE id = ?`)
    .bind(now, paymentId)
    .run();
}

// ─── 決済通知の 1 回性台帳 (§8-2 (c)) ───────────────────────────────────────

export interface ClaimPaymentNotificationInput {
  paymentId: string;
  kind: PaymentNotificationKindCode;
  sentFriendId: string | null;
  sentLineUserId: string | null;
  renderedContent: string | null;
}

/**
 * 通知の claim。INSERT OR IGNORE が不成立のとき、既存行が failed なら
 * failed → sending の CAS で再 claim を許す (effects 再試行が通知を再送できる
 * 唯一の経路)。sending / unknown / success は再 claim 不可 — LINE push は取消
 * 不能なので、結果不明のものを自動再送しない。
 */
export async function claimPaymentNotification(
  db: D1Database,
  input: ClaimPaymentNotificationInput,
): Promise<PaymentNotificationRow | null> {
  const id = crypto.randomUUID();
  const now = jstNow();

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO payment_notifications
         (id, payment_id, kind, result, sent_friend_id, sent_line_user_id,
          rendered_content, rev, created_at, updated_at)
       VALUES (?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.paymentId,
      input.kind,
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      now,
    )
    .run();
  if (changesOf(inserted) === 1) {
    return db
      .prepare(`SELECT * FROM payment_notifications WHERE id = ?`)
      .bind(id)
      .first<PaymentNotificationRow>();
  }

  const reclaimed = await db
    .prepare(
      `UPDATE payment_notifications
          SET result = 'sending',
              sent_friend_id = ?,
              sent_line_user_id = ?,
              rendered_content = ?,
              failure_reason = NULL,
              rev = ?,
              updated_at = ?
        WHERE payment_id = ? AND kind = ? AND result = 'failed'`,
    )
    .bind(
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      input.paymentId,
      input.kind,
    )
    .run();
  if (changesOf(reclaimed) !== 1) return null;

  return db
    .prepare(`SELECT * FROM payment_notifications WHERE payment_id = ? AND kind = ?`)
    .bind(input.paymentId, input.kind)
    .first<PaymentNotificationRow>();
}

export async function resolvePaymentNotification(
  db: D1Database,
  input: {
    notificationId: string;
    result: PaymentNotificationResultCode;
    messagesLogId?: string | null;
    failureReason?: string | null;
    /**
     * 結果 URL を同梱して送れたときだけ渡す (§8-2 (c))。resolve と
     * `result_url_send_state` の 'sent' 化 CAS を**同一バッチで**発行する —
     * 別文にして間で停止すると「通知 success + state NULL」が併存し、C6a runner の
     * 対象条件に合致して URL 単独 push が飛ぶ (この節が防ぐ二重送信そのもの)。
     */
    markResultUrlSent?: { applicationId: string } | null;
  },
): Promise<boolean> {
  const now = jstNow();
  // 第 1 文の rev を控えておき、第 2 文 (C6a 抑止) をこの rev の存在に連動させる。
  // batch は 1 トランザクションで逐次実行され、第 2 文は第 1 文の書き込みを見る
  const resolveRev = crypto.randomUUID();
  const resolveStatement = db
    .prepare(
      `UPDATE payment_notifications
          SET result = ?, messages_log_id = ?, failure_reason = ?, rev = ?, updated_at = ?
        WHERE id = ? AND result = 'sending'`,
    )
    .bind(
      input.result,
      input.messagesLogId ?? null,
      input.failureReason ?? null,
      resolveRev,
      now,
      input.notificationId,
    );

  if (!input.markResultUrlSent) {
    return changesOf(await resolveStatement.run()) === 1;
  }

  const [resolved] = await db.batch([
    resolveStatement,
    db
      .prepare(
        // NULL に加えて 'failed' も 'sent' へ畳む。C6a の push が過去に失敗して
        // failed で待機している行は runner の再送対象 (attempts<5) に残っており、
        // (c) が URL を同梱できた後に単独 push が追いかけると入金者への二重送信に
        // なる — 抑止の目的は state の値ではなく「もう届いている」事実の方
        // ('sending' は runner が claim 中で push 済みかもしれず、横から確定させない)。
        //
        // **第 1 文の resolve が今回の呼び出しで通ったときだけ立てる** (P2-C4)。
        // 別経路 (stuck 回収等) が先に resolve 済みだと第 1 文は 0 行で、この抑止だけ
        // 立つと C6a の正当な再送を恒久停止する。今書いた rev の存在を条件にして
        // 「この呼び出しが resolve を勝ち取った」ことに連動させる
        `UPDATE juku_diagnosis_results
            SET result_url_send_state = 'sent', result_url_sent_at = ?
          WHERE application_id = ?
            AND superseded = 0
            AND archived = 0
            AND result_url IS NOT NULL
            AND (result_url_send_state IS NULL OR result_url_send_state = 'failed')
            AND EXISTS (
              SELECT 1 FROM payment_notifications WHERE id = ? AND rev = ?
            )`,
      )
      .bind(now, input.markResultUrlSent.applicationId, input.notificationId, resolveRev),
  ]);
  return changesOf(resolved) === 1;
}

/**
 * 決済リンク個別送信 (kind='link') の claim (§12-1 ②)。
 *
 * 汎用 claim との違いは、**live かつ非 revoked を同一文の条件に畳んである**こと。
 * 別々に読んでから claim すると、その隙に取消 / 無効化が割り込んだ決済のリンクを
 * 送ってしまう (read-then-claim 競合)。`INSERT … SELECT` にして条件を原子的に評価する。
 *
 * 再 claim (failed からの再送) にも同じ条件を掛ける — 初回 claim 後に取消された
 * 決済を「再試行」で送り直せてしまうと同じ穴が開く。
 */
export async function claimPaymentLinkNotification(
  db: D1Database,
  input: ClaimPaymentNotificationInput,
): Promise<PaymentNotificationRow | null> {
  const id = crypto.randomUUID();
  const now = jstNow();
  const LIVE_AND_NOT_REVOKED = `
    EXISTS (
      SELECT 1 FROM payments p
       LEFT JOIN payment_links l ON l.purpose = p.purpose AND l.target_id = p.target_id
       WHERE p.id = ? AND p.status IN ('pending', 'paid')
         AND COALESCE(l.revoked, 0) = 0
    )`;

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO payment_notifications
         (id, payment_id, kind, result, sent_friend_id, sent_line_user_id,
          rendered_content, rev, created_at, updated_at)
       SELECT ?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?
        WHERE ${LIVE_AND_NOT_REVOKED}`,
    )
    .bind(
      id,
      input.paymentId,
      input.kind,
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      now,
      input.paymentId,
    )
    .run();
  if (changesOf(inserted) === 1) {
    return db
      .prepare(`SELECT * FROM payment_notifications WHERE id = ?`)
      .bind(id)
      .first<PaymentNotificationRow>();
  }

  const reclaimed = await db
    .prepare(
      `UPDATE payment_notifications
          SET result = 'sending',
              sent_friend_id = ?,
              sent_line_user_id = ?,
              rendered_content = ?,
              failure_reason = NULL,
              rev = ?,
              updated_at = ?
        WHERE payment_id = ? AND kind = ? AND result = 'failed'
          AND ${LIVE_AND_NOT_REVOKED}`,
    )
    .bind(
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      input.paymentId,
      input.kind,
      input.paymentId,
    )
    .run();
  if (changesOf(reclaimed) !== 1) return null;

  return db
    .prepare(`SELECT * FROM payment_notifications WHERE payment_id = ? AND kind = ?`)
    .bind(input.paymentId, input.kind)
    .first<PaymentNotificationRow>();
}

/**
 * 個別送信 ⑤ の期限同期 (§12-1)。**判定は「新規発行かどうか」ではなく
 * `promotion_deadline` の未同期 (NULL)** で行う —— 初回 push 失敗 → failed 再 claim
 * → 再送成功のケースでは決済行が「既存」でも初送達であり、同期しないと発行時刻
 * 起点の暫定期限が残ってしまう。既に同期済みの行は動かさない (延長は §12-3 の管理操作)。
 *
 * 応募の `promotion_deadline` と決済の `due_at` は同じバッチで揃える — 片方だけ
 * 進むと「画面の締切と自動辞退の締切が違う」状態になる。
 */
export async function syncPromotionDeadlineOnSend(
  db: D1Database,
  input: { applicationId: string; paymentId: string; deadline: string },
): Promise<boolean> {
  const now = jstNow();
  const [applied] = await db.batch([
    db
      .prepare(
        `UPDATE juku_applications
            SET promotion_deadline = ?, rev = ?, updated_at = ?
          WHERE id = ? AND status = 'promoted' AND promotion_deadline IS NULL`,
      )
      .bind(input.deadline, crypto.randomUUID(), now, input.applicationId),
    db
      .prepare(
        `UPDATE payments
            SET due_at = ?, rev = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'
            AND EXISTS (
              SELECT 1 FROM juku_applications
               WHERE id = ? AND status = 'promoted' AND promotion_deadline = ?
            )`,
      )
      .bind(input.deadline, crypto.randomUUID(), now, input.paymentId, input.applicationId, input.deadline),
  ]);
  return changesOf(applied) === 1;
}

/**
 * 入金リマインドの claim (§9-3)。
 *
 * **`status='pending'` と期限窓を同一文の条件に畳む** — 事前抽出から claim までの
 * 間に paid / canceled / expired / refunded へ変わった決済に「未入金です」を
 * 送らないため（個別送信③と同じガード）。
 *
 * **`failed` からの再 claim は許す**（§8-2 (c) の claim 規則は kind 共通で、
 * `'reminder'` も名指しされている）。push のエラー応答を受けた = 未達確実なので
 * 再送は安全で、`sending`/`unknown`/`success` は push が届いた可能性があるため
 * 再 claim 不可。これで「1 通目の push が落ちたリマインドは救えるが、届いた
 * リマインドは期限を延長しても二度と送らない」（§9-3・Phase 1 の確定契約）に揃う。
 */
export async function claimPaymentReminderNotification(
  db: D1Database,
  input: ClaimPaymentNotificationInput & { now: string; windowEnd: string },
): Promise<PaymentNotificationRow | null> {
  const id = crypto.randomUUID();
  const now = jstNow();

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO payment_notifications
         (id, payment_id, kind, result, sent_friend_id, sent_line_user_id,
          rendered_content, rev, created_at, updated_at)
       SELECT ?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM payments
           WHERE id = ? AND status = 'pending' AND due_at >= ? AND due_at <= ?
        )`,
    )
    .bind(
      id,
      input.paymentId,
      input.kind,
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      now,
      input.paymentId,
      input.now,
      input.windowEnd,
    )
    .run();
  if (changesOf(inserted) === 1) {
    return db
      .prepare(`SELECT * FROM payment_notifications WHERE id = ?`)
      .bind(id)
      .first<PaymentNotificationRow>();
  }

  // 既存行がある。`failed` からだけ再 claim する。窓と pending の条件は初回と同じ
  const reclaimed = await db
    .prepare(
      `UPDATE payment_notifications
          SET result = 'sending',
              sent_friend_id = ?,
              sent_line_user_id = ?,
              rendered_content = ?,
              failure_reason = NULL,
              rev = ?,
              updated_at = ?
        WHERE payment_id = ? AND kind = ? AND result = 'failed'
          AND EXISTS (
            SELECT 1 FROM payments
             WHERE id = ? AND status = 'pending' AND due_at >= ? AND due_at <= ?
          )`,
    )
    .bind(
      input.sentFriendId,
      input.sentLineUserId,
      input.renderedContent,
      crypto.randomUUID(),
      now,
      input.paymentId,
      input.kind,
      input.paymentId,
      input.now,
      input.windowEnd,
    )
    .run();
  if (changesOf(reclaimed) !== 1) return null;

  return db
    .prepare(`SELECT * FROM payment_notifications WHERE payment_id = ? AND kind = ?`)
    .bind(input.paymentId, input.kind)
    .first<PaymentNotificationRow>();
}

/** push 直前の pending 再確認 (§9-3)。claim から push までの入金・取消を弾く */
export async function isPaymentStillPending(
  db: D1Database,
  paymentId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM payments WHERE id = ? AND status = 'pending'`)
    .bind(paymentId)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

/**
 * push 直前の live + 非 revoked 再確認 (§12-1 ③)。claim から push までの間に
 * 取消 / 無効化が入っていないかを見る最後の門番。
 */
export async function isPaymentLinkSendable(
  db: D1Database,
  paymentId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
         FROM payments p
         LEFT JOIN payment_links l ON l.purpose = p.purpose AND l.target_id = p.target_id
        WHERE p.id = ? AND p.status IN ('pending', 'paid')
          AND COALESCE(l.revoked, 0) = 0`,
    )
    .bind(paymentId)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

// ─── §12-2 整合エラー一覧 (payments の 4 サブセクション) ──────────────────────

/** ② 決済の整合エラー。生文字列を CAS 条件に使うので原文のまま返す */
export interface PaymentIntegrityRow {
  id: string;
  purpose: string;
  target_id: string;
  status: PaymentStatusCode;
  amount: number;
  due_at: string;
  paid_at: string | null;
  integrity_error: string;
  updated_at: string;
}

export async function listPaymentIntegrityErrors(
  db: D1Database,
  limit = 200,
): Promise<PaymentIntegrityRow[]> {
  const result = await db
    .prepare(
      `SELECT id, purpose, target_id, status, amount, due_at, paid_at, integrity_error, updated_at
         FROM payments
        WHERE integrity_error IS NOT NULL
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<PaymentIntegrityRow>();
  return result.results ?? [];
}

/**
 * ③ 滞留。**cohort で絞らない** — 期未割り当て・target 応募が消えた孤児こそ人が
 * 見る必要がある (seminar セクションと同じ理由)。
 *
 * 1 行が複数の事由に当たり得るのでフラグの集合として返す (先勝ちの単一 kind に
 * 畳むと、held かつ friend 不一致のような行の片方が画面から消える)。条件は
 * すべて 1 文に畳んである — 事由ごとに問い合わせるとサブリクエストを食う。
 */
export interface PaymentStallRow {
  id: string;
  purpose: string;
  target_id: string;
  status: PaymentStatusCode;
  due_at: string;
  friend_id: string | null;
  effects_status: PaymentEffectsStatusCode;
  effects_attempts: number;
  effects_claimed_at: string | null;
  effects_error: string | null;
  application_status: string | null;
  application_friend_id: string | null;
  /** cron 停止兆候: 期限超過なのに pending のまま */
  stalled_expiry: number;
  /** claim したまま 10 分以上動かない */
  stalled_effects_running: number;
  /** 自動リトライ上限に到達 (再試行操作待ち) */
  stalled_effects_failed: number;
  /** canceled → paid 救済の裁定待ち (§5-4)。「effects 実行」で held → pending */
  stalled_held: number;
  /** expired なのに応募が accepted / promoted のまま = 自動辞退未完了 */
  stalled_auto_withdraw: number;
  /** live 行なのに target 応募が存在しない (polymorphic 孤児) */
  orphan_target: number;
  /** live 行なのに応募の friend が NULL / 決済行 friend と不一致 = /pay 利用不可 */
  friend_mismatch: number;
}

export async function listStalledPayments(
  db: D1Database,
  input: { now: string; limit?: number },
): Promise<PaymentStallRow[]> {
  const runningBefore = jstOffsetFrom(input.now, -PAYMENT_CLAIM_STUCK_MINUTES);
  const result = await db
    .prepare(
      `SELECT p.id, p.purpose, p.target_id, p.status, p.due_at, p.friend_id,
              p.effects_status, p.effects_attempts, p.effects_claimed_at, p.effects_error,
              a.status AS application_status,
              a.friend_id AS application_friend_id,
              (p.status = 'pending' AND p.due_at < ?) AS stalled_expiry,
              (p.effects_status = 'running'
                 AND p.effects_claimed_at IS NOT NULL
                 AND p.effects_claimed_at < ?) AS stalled_effects_running,
              (p.effects_status = 'failed' AND p.effects_attempts >= ?) AS stalled_effects_failed,
              (p.effects_status = 'held') AS stalled_held,
              (p.status = 'expired'
                 AND a.status IN ('accepted', 'promoted')) AS stalled_auto_withdraw,
              (p.status IN ('pending', 'paid') AND a.id IS NULL) AS orphan_target,
              (p.status IN ('pending', 'paid') AND a.id IS NOT NULL
                 AND (a.friend_id IS NULL
                      OR p.friend_id IS NULL
                      OR a.friend_id != p.friend_id)) AS friend_mismatch
         FROM payments p
         LEFT JOIN juku_applications a ON a.id = p.target_id
        WHERE stalled_expiry OR stalled_effects_running OR stalled_effects_failed
           OR stalled_held OR stalled_auto_withdraw OR orphan_target OR friend_mismatch
        ORDER BY p.updated_at DESC
        LIMIT ?`,
    )
    .bind(input.now, runningBefore, PAYMENT_EFFECTS_MAX_ATTEMPTS, input.limit ?? 200)
    .all<PaymentStallRow>();
  return result.results ?? [];
}

/** ④ 通知の結果不明。**自動確定はしない** — LINE push が取消不能なので人が決める */
export interface PaymentNotificationPendingRow extends PaymentNotificationRow {
  purpose: string;
  target_id: string;
}

export async function listUnresolvedPaymentNotifications(
  db: D1Database,
  limit = 200,
): Promise<PaymentNotificationPendingRow[]> {
  const result = await db
    .prepare(
      `SELECT n.*, p.purpose, p.target_id
         FROM payment_notifications n
         JOIN payments p ON p.id = n.payment_id
        WHERE n.result IN ('sending', 'unknown')
        ORDER BY n.updated_at DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<PaymentNotificationPendingRow>();
  return result.results ?? [];
}

/**
 * ④ の手動確定。`sending` / `unknown` からだけ success / failed へ落とす
 * (既存 juku 通知の運用と同型)。
 */
export async function confirmPaymentNotificationResult(
  db: D1Database,
  input: { notificationId: string; result: 'success' | 'failed'; failureReason?: string | null },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE payment_notifications
          SET result = ?, failure_reason = ?, rev = ?, updated_at = ?
        WHERE id = ? AND result IN ('sending', 'unknown')`,
    )
    .bind(
      input.result,
      input.failureReason ?? null,
      crypto.randomUUID(),
      jstNow(),
      input.notificationId,
    )
    .run();
  return changesOf(result) === 1;
}

export async function getPaymentNotification(
  db: D1Database,
  paymentId: string,
  kind: PaymentNotificationKindCode,
): Promise<PaymentNotificationRow | null> {
  return db
    .prepare(`SELECT * FROM payment_notifications WHERE payment_id = ? AND kind = ?`)
    .bind(paymentId, kind)
    .first<PaymentNotificationRow>();
}

// ─── Stripe Customer (§6-4) ─────────────────────────────────────────────────

/**
 * (friend_id, livemode) の get-or-create。INSERT OR IGNORE + 再読で並行を収束させる。
 * PK が複合なので test / live の対応が独立の行として共存し、モード往復で live の
 * Customer 対応が失われて保存カードが引き継がれない事故が構造的に起きない。
 */
export async function getStripeCustomer(
  db: D1Database,
  friendId: string,
  livemode: number,
): Promise<StripeCustomerRow | null> {
  return db
    .prepare(`SELECT * FROM stripe_customers WHERE friend_id = ? AND livemode = ?`)
    .bind(friendId, livemode)
    .first<StripeCustomerRow>();
}

export async function saveStripeCustomer(
  db: D1Database,
  input: { friendId: string; livemode: number; stripeCustomerId: string },
): Promise<StripeCustomerRow> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO stripe_customers (friend_id, livemode, stripe_customer_id)
       VALUES (?, ?, ?)`,
    )
    .bind(input.friendId, input.livemode, input.stripeCustomerId)
    .run();
  return (await getStripeCustomer(db, input.friendId, input.livemode))!;
}
