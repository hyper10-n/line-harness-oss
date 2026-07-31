import { jstNow, toJstString } from './utils.js';
// =============================================================================
// Stripe決済連携クエリヘルパー
//
// 受信 (記録) と反映は分離する (実装要件定義書 §5): webhook は署名検証 → 生 payload
// ごと INSERT OR IGNORE → 200 ack までを同期で行い、業務処理は毎分 cron と
// waitUntil が process_status を claim して回す。ack の後にインラインで処理していた
// 旧構造では、処理中に落ちると Stripe の再送が「重複」として捨てられ作用が欠落した。
// =============================================================================

/** 反映フェーズの状態。'ignored' = 対象外 (旧 Worker が入れた行の DEFAULT でもある) */
export type StripeEventProcessStatusCode =
  | 'pending'
  | 'processing'
  | 'done'
  | 'failed'
  | 'ignored';

/** 自動リトライの試行上限。到達した failed 行が管理画面の「未処理」一覧になる */
export const STRIPE_EVENT_MAX_ATTEMPTS = 10;

/** バックオフの上限 (分)。next_attempt_at = now + min(2^attempts, 60) 分 (判断 #2) */
export const STRIPE_EVENT_BACKOFF_CAP_MINUTES = 60;

/** claim の stuck 判定閾値 (分) */
export const STRIPE_EVENT_STUCK_MINUTES = 10;

export interface StripeEventRow {
  id: string;
  stripe_event_id: string;
  event_type: string;
  friend_id: string | null;
  amount: number | null;
  currency: string | null;
  metadata: string | null;
  processed_at: string;
  process_status: StripeEventProcessStatusCode;
  attempts: number;
  next_attempt_at: string | null;
  processing_at: string | null;
  last_error: string | null;
  payload: string | null;
  stripe_created: number | null;
  api_version: string | null;
  livemode: number | null;
  payment_id: string | null;
  legacy_applied: number;
}

export async function getStripeEvents(db: D1Database, opts: { friendId?: string; eventType?: string; limit?: number } = {}): Promise<StripeEventRow[]> {
  const limit = opts.limit ?? 100;
  if (opts.friendId) {
    const result = await db.prepare(`SELECT * FROM stripe_events WHERE friend_id = ? ORDER BY processed_at DESC LIMIT ?`)
      .bind(opts.friendId, limit).all<StripeEventRow>();
    return result.results;
  }
  if (opts.eventType) {
    const result = await db.prepare(`SELECT * FROM stripe_events WHERE event_type = ? ORDER BY processed_at DESC LIMIT ?`)
      .bind(opts.eventType, limit).all<StripeEventRow>();
    return result.results;
  }
  const result = await db.prepare(`SELECT * FROM stripe_events ORDER BY processed_at DESC LIMIT ?`)
    .bind(limit).all<StripeEventRow>();
  return result.results;
}

export async function getStripeEventByStripeId(db: D1Database, stripeEventId: string): Promise<StripeEventRow | null> {
  return db.prepare(`SELECT * FROM stripe_events WHERE stripe_event_id = ?`).bind(stripeEventId).first<StripeEventRow>();
}

export async function getStripeEventById(db: D1Database, id: string): Promise<StripeEventRow | null> {
  return db.prepare(`SELECT * FROM stripe_events WHERE id = ?`).bind(id).first<StripeEventRow>();
}

export interface CreateStripeEventInput {
  stripeEventId: string;
  eventType: string;
  friendId?: string;
  amount?: number;
  currency?: string;
  metadata?: string;
  /** 反映パイプラインに載せる行は 'pending' を明示的に書く。既定は対象外 */
  processStatus?: StripeEventProcessStatusCode;
  /** 生 JSON。再処理の成立条件なので、切り詰めて入れるくらいなら入れない */
  payload?: string | null;
  /** event.created (UTC epoch 秒)。DB の JST TEXT 時刻とは別系統 — 混ぜない */
  stripeCreated?: number | null;
  apiVersion?: string | null;
  livemode?: number | null;
  paymentId?: string | null;
  attempts?: number;
  lastError?: string | null;
}

export interface CreateStripeEventResult {
  row: StripeEventRow;
  /** false = 同じ stripe_event_id が既にある (Stripe の再送)。呼び出し側は 200 で ack する */
  inserted: boolean;
}

/**
 * イベントの記録。stripe_event_id の UNIQUE を使った INSERT OR IGNORE なので、
 * 再送が同時に届いても例外にならず 0 行で収束する。冪等性の判定は「事前に
 * SELECT して存在したら捨てる」ではなく、この INSERT の changes で行う。
 */
export async function createStripeEvent(
  db: D1Database,
  input: CreateStripeEventInput,
): Promise<CreateStripeEventResult> {
  const id = crypto.randomUUID();
  const now = jstNow();
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO stripe_events
         (id, stripe_event_id, event_type, friend_id, amount, currency, metadata, processed_at,
          process_status, attempts, payload, stripe_created, api_version, livemode, payment_id,
          last_error, legacy_applied)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .bind(
      id,
      input.stripeEventId,
      input.eventType,
      input.friendId ?? null,
      input.amount ?? null,
      input.currency ?? null,
      input.metadata ?? null,
      now,
      input.processStatus ?? 'ignored',
      input.attempts ?? 0,
      input.payload ?? null,
      input.stripeCreated ?? null,
      input.apiVersion ?? null,
      input.livemode ?? null,
      input.paymentId ?? null,
      input.lastError ?? null,
    )
    .run();

  const inserted = (result.meta?.changes ?? 0) === 1;
  const row = (await getStripeEventByStripeId(db, input.stripeEventId))!;
  return { row, inserted };
}

// ─── 反映フェーズ (§5-3) ────────────────────────────────────────────────────

/**
 * 反映対象の抽出。stripe_created 昇順 = Stripe が発生させた順に近い順序で処理する
 * (legacy 行は stripe_created NULL なので SQLite の NULLS FIRST で先に出る)。
 */
export async function listStripeEventsForProcessing(
  db: D1Database,
  now: string,
  limit: number,
): Promise<StripeEventRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM stripe_events
        WHERE process_status IN ('pending', 'failed')
          AND attempts < ?
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        ORDER BY stripe_created ASC
        LIMIT ?`,
    )
    .bind(STRIPE_EVENT_MAX_ATTEMPTS, now, limit)
    .all<StripeEventRow>();
  return result.results;
}

/**
 * 反映の claim。取得条件を claim の WHERE でも再検証するのが要点 — 抽出と claim の
 * 間に別 worker が失敗させた行をそのまま取ると、バックオフと試行上限を破って
 * 即座に再実行してしまう。
 */
export async function claimStripeEventProcessing(
  db: D1Database,
  id: string,
  now: string = jstNow(),
): Promise<StripeEventRow | null> {
  const result = await db
    .prepare(
      `UPDATE stripe_events
          SET process_status = 'processing', processing_at = ?, attempts = attempts + 1
        WHERE id = ?
          AND process_status IN ('pending', 'failed')
          AND attempts < ?
          AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    )
    .bind(now, id, STRIPE_EVENT_MAX_ATTEMPTS, now)
    .run();
  if ((result.meta?.changes ?? 0) !== 1) return null;
  return getStripeEventById(db, id);
}

/** 指数バックオフ。attempts は claim で +1 済みの値を渡す */
export function stripeEventBackoffAt(now: string, attempts: number): string {
  const minutes = Math.min(2 ** attempts, STRIPE_EVENT_BACKOFF_CAP_MINUTES);
  return toJstString(new Date(new Date(now).getTime() + minutes * 60_000));
}

export async function resolveStripeEvent(
  db: D1Database,
  input: {
    id: string;
    status: 'done' | 'failed' | 'ignored';
    lastError?: string | null;
    /** failed のときだけ意味を持つ。null = 即時再取得可 */
    nextAttemptAt?: string | null;
  },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE stripe_events
          SET process_status = ?, last_error = ?, next_attempt_at = ?, processing_at = NULL
        WHERE id = ? AND process_status = 'processing'`,
    )
    .bind(input.status, input.lastError ?? null, input.nextAttemptAt ?? null, input.id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * stuck 回収。'failed' に戻すのが要点 — 'pending' に戻すと attempts が上限に達した
 * 行が自動取得 (attempts < 10) からも未処理一覧 (failed) からも漏れて消える。
 */
export async function recoverStuckStripeEvents(
  db: D1Database,
  now: string = jstNow(),
): Promise<number> {
  const stuckBefore = toJstString(
    new Date(new Date(now).getTime() - STRIPE_EVENT_STUCK_MINUTES * 60_000),
  );
  const result = await db
    .prepare(
      `UPDATE stripe_events
          SET process_status = 'failed', last_error = 'stuck_recovered', processing_at = NULL
        WHERE process_status = 'processing'
          AND processing_at IS NOT NULL
          AND processing_at < ?`,
    )
    .bind(stuckBefore)
    .run();
  return result.meta?.changes ?? 0;
}

/** 未処理一覧 (§12-2 ①)。自動リトライを撃ち尽くした行だけを人に見せる */
export async function listUnprocessedStripeEvents(
  db: D1Database,
  limit = 100,
): Promise<StripeEventRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM stripe_events
        WHERE process_status = 'failed' AND attempts >= ?
        ORDER BY processed_at DESC
        LIMIT ?`,
    )
    .bind(STRIPE_EVENT_MAX_ATTEMPTS, limit)
    .all<StripeEventRow>();
  return result.results;
}

/**
 * 管理画面の「再処理」。attempts を 0 に戻さないと取得条件 (attempts < 10) に二度と
 * 入らないので、pending 化とセットでリセットする。
 *
 * legacy_applied=1 の行 (互換 handler のマーカー設定後に失敗した行) は作用の実行有無が
 * 不明なので、リセットの拒否を WHERE に畳み込む (§12-2 ①) — リセットしてしまうと
 * 「作用スキップのまま done」という成功の痕跡だけが残り、欠落が見えなくなる。
 * 画面はこの false を「欠落の可能性 — Stripe ダッシュボードで手当て」の注記に写像する。
 */
export async function resetStripeEventForReprocess(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE stripe_events
          SET process_status = 'pending', attempts = 0, next_attempt_at = NULL, last_error = NULL
        WHERE id = ? AND process_status = 'failed' AND legacy_applied = 0`,
    )
    .bind(id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * 互換 handler の at-most-once マーカー (§5-3)。applyScoring / fireEvent はイベント
 * 単位で冪等化されていないので、リトライで再実行するとスコア加点・automation・
 * outgoing webhook が二重発火する。作用実行の直前にこの CAS を打ち、true のときだけ
 * 作用を実行する。attempts は「再処理」で 0 に戻るため判定に使えない。
 */
export async function claimLegacyStripeEventApply(db: D1Database, id: string): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE stripe_events SET legacy_applied = 1 WHERE id = ? AND legacy_applied = 0`)
    .bind(id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/** 決済行との対応の記録 (返金系の行解決を後から辿れるようにする) */
export async function setStripeEventPaymentId(
  db: D1Database,
  id: string,
  paymentId: string,
): Promise<void> {
  await db
    .prepare(`UPDATE stripe_events SET payment_id = ? WHERE id = ?`)
    .bind(paymentId, id)
    .run();
}
