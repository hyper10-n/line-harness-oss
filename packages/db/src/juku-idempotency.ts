import { jstNow } from './utils.js';
// =============================================================================
// 志望校選び塾 — 応募送信の冪等キー (INSERT claim 先行方式)
//
// 既存の booking_idempotency_keys は line_account_id / friend_id が NOT NULL で
// 未紐づけ応募を扱えず、lookup 後保存方式は同時リクエストの先行 claim ができない
// ため共用しない。ここは「INSERT が通った側だけが本処理に進む」claim 方式。
// purge しない (永続) — form_submissions.idempotency_key の永続 UNIQUE・復元
// lookup と矛盾するため。募集期の後片づけでフォームごと削除するのは可
// =============================================================================

export interface JukuIdempotencyRow {
  key: string;
  form_id: string;
  line_user_id: string | null;
  form_submission_id: string | null;
  response: string | null;
  created_at: string;
}

/**
 * claim 行と、そのキーを提示した今回のリクエストの本人性が両立するか。
 * 判定は key (= 行の引き当て) + form_id + line_user_id の 3 点。
 *
 * line_user_id は「両方非 NULL なら完全一致を要求。片方が NULL なら一致とみなす」。
 * 初回は検証不能で NULL 受付 → 再送で検証成功 (またはその逆) という検証可否の
 * 変動で、保持中のキーが恒久 409 になるのを防ぐための緩和で、キーはクライアント
 * 生成の推測不能な UUID かつ form_id 一致も必須なので、この緩和で他人の回答に
 * 到達するには 128bit の衝突が要る。
 */
export function isJukuIdempotencyClaimCompatible(
  claim: JukuIdempotencyRow,
  request: { formId: string; lineUserId: string | null },
): boolean {
  if (claim.form_id !== request.formId) return false;
  if (!claim.line_user_id || !request.lineUserId) return true;
  return claim.line_user_id === request.lineUserId;
}

export async function getJukuIdempotencyKey(
  db: D1Database,
  key: string,
): Promise<JukuIdempotencyRow | null> {
  return db
    .prepare(`SELECT * FROM juku_idempotency_keys WHERE key = ?`)
    .bind(key)
    .first<JukuIdempotencyRow>();
}

/**
 * claim を試みる。INSERT が通った (changes > 0) ときだけ本処理に進んでよい。
 * 衝突した場合は先行リクエストが claim 済み。
 */
export async function claimJukuIdempotencyKey(
  db: D1Database,
  input: { key: string; formId: string; lineUserId: string | null },
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO juku_idempotency_keys
         (key, form_id, line_user_id, form_submission_id, response, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?)`,
    )
    .bind(input.key, input.formId, input.lineUserId, jstNow())
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function attachSubmissionToJukuIdempotencyKey(
  db: D1Database,
  key: string,
  formSubmissionId: string,
): Promise<void> {
  await db
    .prepare(`UPDATE juku_idempotency_keys SET form_submission_id = ? WHERE key = ?`)
    .bind(formSubmissionId, key)
    .run();
}

export async function saveJukuIdempotencyResponse(
  db: D1Database,
  key: string,
  response: string,
): Promise<void> {
  await db
    .prepare(`UPDATE juku_idempotency_keys SET response = ? WHERE key = ?`)
    .bind(response, key)
    .run();
}

/**
 * 検証不能で NULL 受付した claim に、後続の検証成功リクエストの userId を刻む
 * (NULL のままだと「片方 NULL なら一致」の緩和に頼り続けることになる)。
 */
export async function fillJukuIdempotencyLineUserId(
  db: D1Database,
  key: string,
  lineUserId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE juku_idempotency_keys SET line_user_id = ?
       WHERE key = ? AND line_user_id IS NULL`,
    )
    .bind(lineUserId, key)
    .run();
}
