import { jstNow } from './utils.js';
// =============================================================================
// 志望校選び塾 — 募集ラウンド設定 (1 募集ラウンド = 1 フォーム)
// このテーブルに行があるフォームだけが juku 経路に入る (未登録は従来経路のまま)
// =============================================================================

export interface JukuFormSettingsRow {
  form_id: string;
  line_account_id: string;
  cohort: string;
  round: number;
  is_open: number;
  created_at: string;
  updated_at: string;
}

export async function getJukuFormSettings(
  db: D1Database,
  formId: string,
): Promise<JukuFormSettingsRow | null> {
  return db
    .prepare(`SELECT * FROM juku_form_settings WHERE form_id = ?`)
    .bind(formId)
    .first<JukuFormSettingsRow>();
}

export async function getJukuFormSettingsList(
  db: D1Database,
): Promise<JukuFormSettingsRow[]> {
  const result = await db
    .prepare(`SELECT * FROM juku_form_settings ORDER BY cohort DESC, round DESC`)
    .all<JukuFormSettingsRow>();
  return result.results;
}

export interface UpsertJukuFormSettingsInput {
  formId: string;
  lineAccountId: string;
  cohort: string;
  round: number;
  isOpen: boolean;
}

export type UpsertJukuFormSettingsResult =
  | { ok: true; row: JukuFormSettingsRow }
  /** 応募が既にあるフォームで 期・ラウンド・OA を変えようとした */
  | { ok: false; reason: 'identity_locked' };

/**
 * 募集ラウンド設定の UPSERT。
 *
 * 応募が 1 件でもあるフォームは cohort / round / lineAccountId を変えられない
 * (新旧応募の別期・別 OA への分裂と orphan retry の誤帰属を防ぐ)。この判定は
 * 「件数を読んでから書く」の 2 手にすると、読みと書きの間に届いた応募をすり抜
 * けるため、UPDATE 文の WHERE に条件として埋め込んで単一文で原子的に行う。
 */
export async function upsertJukuFormSettings(
  db: D1Database,
  input: UpsertJukuFormSettingsInput,
): Promise<UpsertJukuFormSettingsResult> {
  const now = jstNow();
  const isOpen = input.isOpen ? 1 : 0;

  // 未登録なら作る。既存行があれば何もせず下の UPDATE に任せる。
  // (cohort, round) の UNIQUE 違反は競合対象 (form_id) の外なので例外になる
  await db
    .prepare(
      `INSERT INTO juku_form_settings
         (form_id, line_account_id, cohort, round, is_open, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (form_id) DO NOTHING`,
    )
    .bind(input.formId, input.lineAccountId, input.cohort, input.round, isOpen, now, now)
    .run();

  // 同一性 (OA・期・ラウンド) が変わらないなら常に許可し (受付停止の切り替え)、
  // 変わるなら応募ゼロを同じ文の条件として要求する
  await db
    .prepare(
      `UPDATE juku_form_settings
          SET line_account_id = ?, cohort = ?, round = ?, is_open = ?, updated_at = ?
        WHERE form_id = ?
          AND (
            (line_account_id = ? AND cohort = ? AND round = ?)
            OR NOT EXISTS (SELECT 1 FROM form_submissions WHERE form_id = ?)
          )`,
    )
    .bind(
      input.lineAccountId,
      input.cohort,
      input.round,
      isOpen,
      now,
      input.formId,
      input.lineAccountId,
      input.cohort,
      input.round,
      input.formId,
    )
    .run();

  // 成否は meta.changes ではなく現在値の読み直しで判定する。ON CONFLICT DO
  // NOTHING が「何もしなかった」ときの changes の報告値に依存すると、報告が 1
  // 側に振れたときに受付停止が黙って効かなくなる (締切が執行できない)
  const row = await getJukuFormSettings(db, input.formId);
  if (
    !row ||
    row.line_account_id !== input.lineAccountId ||
    row.cohort !== input.cohort ||
    row.round !== input.round ||
    row.is_open !== isOpen
  ) {
    return { ok: false, reason: 'identity_locked' };
  }

  return { ok: true, row };
}
