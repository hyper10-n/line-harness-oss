import { jstNow } from './utils.js';
// =============================================================================
// 志望校選び塾 — LIFF フォームのドラフト (セクション通過時の一時保存)
//
// 送信前の一時データであり応募として扱わない。送信成功時に削除する
// (送信済み回答の再復元による再送誘発を防ぐ)。
// =============================================================================

/**
 * 保存順の刻印。クライアントが data JSON に埋め、サーバーはこれで単調性を守る。
 * 設問名は snake_case なので camelCase のこのキーとは衝突しない。
 * クライアント側 (apps/worker/src/client/form-draft.ts) に同名の定数があり、
 * 片方だけ変えると単調ガードが静かに無効化される — 一致は form-draft.test.ts の
 * 契約テストが固定している (クライアントバンドルに本パッケージを入れないための二重定義)
 */
export const DRAFT_SAVED_AT_KEY = 'clientSavedAt';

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

/**
 * ドラフトの保存。
 *
 * クライアントは入力の静止時と離脱時 (keepalive) の 2 経路で PUT するため、
 * 到着順が入れ替わって古い内容が新しい内容を上書きし得る。順序保証は
 * クライアント側では作れないので、data JSON に埋めた clientSavedAt を根拠に
 * サーバー側で単調性を守る。read-modify-write ではなく 1 文の条件付き UPSERT
 * にして、同時到着でも判定と書き込みの間に割り込まれないようにする。
 *
 * 更新するのは次のいずれか:
 *   - 新しい値に clientSavedAt が無い (旧クライアント。順序を判定できないので通す)
 *   - 既存に clientSavedAt が無い / 既存が壊れた JSON (比較対象が無いので通す)
 *   - 既存の clientSavedAt <= 新しい clientSavedAt (同着は後勝ち)
 *
 * ただし刻印は自己申告の時計なので、これだけでは「送信が通った後に、送信前へ
 * 発っていた PUT が後着してドラフトを復活させる」経路を塞げない (クライアントの
 * フラグでも止まらない。送信済みと判定するより前に発ったリクエストだから)。
 * そこで応募済みガードを併せる — juku_idempotency_keys に form_submission_id を
 * 持つ claim があれば、その人はこのフォームでの送信を完了しているので、以後の
 * 保存を一切受け付けない。claim は (form_id, line_user_id, form_submission_id) を
 * そのまま持つため JOIN も OA スコープの考慮も要らず、クライアントの時計・型・
 * バージョンに一切依存しない判定になる。
 *
 * 受容する残余:
 *   - 応募完了後は、同じフォームへの再応募でドラフト保存が効かない (未保存のまま
 *     静かに再試行し続けるだけで、送信も再応募そのものも妨げない)
 *   - 本人確認が取れないまま (claim の line_user_id が NULL) 成立した応募は判定に
 *     掛からない。ただしその状態ではドラフトの PUT 自体が認証を通らないので、
 *     実害のある経路にはならない
 *
 * @returns applied — 書き込まれたら true。false は後着 PUT を棄却したことを表す
 */
export async function upsertJukuFormDraft(
  db: D1Database,
  input: { formId: string; lineUserId: string; data: string; sectionIndex: number | null },
): Promise<{ applied: boolean }> {
  // json_extract は壊れた JSON で例外になるため json_valid を通し、さらに数値以外は
  // 刻印なし扱いにする。SQLite の型順序では TEXT > INTEGER なので、文字列の刻印を
  // 1 度でも書けると以後の正当な保存を締め出せてしまう
  const savedAt = (column: string) => {
    const raw = `json_extract(CASE WHEN json_valid(${column}) THEN ${column} END, '$.${DRAFT_SAVED_AT_KEY}')`;
    return `CASE WHEN typeof(${raw}) IN ('integer','real') THEN ${raw} END`;
  };
  const notSubmitted = (formId: string, lineUserId: string) =>
    `NOT EXISTS (SELECT 1 FROM juku_idempotency_keys k
                  WHERE k.form_id = ${formId}
                    AND k.line_user_id = ${lineUserId}
                    AND k.form_submission_id IS NOT NULL)`;

  const result = await db
    .prepare(
      // INSERT ... SELECT にしているのは、行が無いときにも応募済みガードを掛けるため
      // (VALUES 形式には WHERE を付けられない)
      `INSERT INTO juku_form_drafts (id, form_id, line_user_id, data, section_index, updated_at)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE ${notSubmitted('?', '?')}
       ON CONFLICT (form_id, line_user_id) DO UPDATE SET
         data          = excluded.data,
         section_index = excluded.section_index,
         updated_at    = excluded.updated_at
       WHERE (${savedAt('excluded.data')} IS NULL
              OR ${savedAt('juku_form_drafts.data')} IS NULL
              OR ${savedAt('juku_form_drafts.data')} <= ${savedAt('excluded.data')})
         AND ${notSubmitted('excluded.form_id', 'excluded.line_user_id')}`,
    )
    .bind(
      crypto.randomUUID(),
      input.formId,
      input.lineUserId,
      input.data,
      input.sectionIndex,
      jstNow(),
      input.formId,
      input.lineUserId,
    )
    .run();

  return { applied: (result.meta?.changes ?? 0) > 0 };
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
