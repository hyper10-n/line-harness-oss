import { jstNow } from './utils.js';
// =============================================================================
// 志望校選び塾 — LIFF フォームのドラフト (セクション通過時の一時保存)
//
// 送信前の一時データであり応募として扱わない。送信成功時に削除する
// (送信済み回答の再復元による再送誘発を防ぐ)。
// =============================================================================

export interface JukuFormDraftRow {
  id: string;
  form_id: string;
  line_user_id: string;
  data: string | null;
  section_index: number | null;
  updated_at: string;
}

export async function getJukuFormDraft(
  db: D1Database,
  formId: string,
  lineUserId: string,
): Promise<JukuFormDraftRow | null> {
  return db
    .prepare(`SELECT * FROM juku_form_drafts WHERE form_id = ? AND line_user_id = ?`)
    .bind(formId, lineUserId)
    .first<JukuFormDraftRow>();
}

export async function upsertJukuFormDraft(
  db: D1Database,
  input: { formId: string; lineUserId: string; data: string; sectionIndex: number | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO juku_form_drafts (id, form_id, line_user_id, data, section_index, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (form_id, line_user_id) DO UPDATE SET
         data          = excluded.data,
         section_index = excluded.section_index,
         updated_at    = excluded.updated_at`,
    )
    .bind(
      crypto.randomUUID(),
      input.formId,
      input.lineUserId,
      input.data,
      input.sectionIndex,
      jstNow(),
    )
    .run();
}

export async function deleteJukuFormDraft(
  db: D1Database,
  formId: string,
  lineUserId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM juku_form_drafts WHERE form_id = ? AND line_user_id = ?`)
    .bind(formId, lineUserId)
    .run();
}

/**
 * 受付停止 (is_open=0) のフォームのドラフトを一括削除する (6h tick)。
 * 締切後に残った入力途中のデータは復元先がなく、個人情報を持ち続けるだけになる。
 */
export async function deleteJukuDraftsForClosedForms(
  db: D1Database,
): Promise<{ deleted: number }> {
  const result = await db
    .prepare(
      `DELETE FROM juku_form_drafts
        WHERE form_id IN (SELECT form_id FROM juku_form_settings WHERE is_open = 0)`,
    )
    .run();
  return { deleted: result.meta?.changes ?? 0 };
}
