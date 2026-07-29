import { jstNow } from './utils.js';
import type { JukuActorInput, JukuDiagnosisRow } from './juku-applications.js';

// =============================================================================
// 志望校選び塾 — 学校フィット診断の結果 (実装要件定義書 §3 / §4.4)
//
// payload は診断側サマリーの JSON 文字列をそのまま保持する。中身のスキーマは
// I/F 合意 (spec §12-2) で確定する論点なので、この層では構造を一切解釈しない。
//
// 紐づけ状態の不変条件は 053 の部分 UNIQUE INDEX
// (application_id) WHERE application_id IS NOT NULL AND superseded = 0
// が守る =「応募の最新診断は 1 件」。差し替えは旧を superseded=1 にする文と
// 新を紐づける文を同一バッチに載せて原子化する。
//
// 紐づけ・解除は **履歴 INSERT まで同一バッチ**に載せる (§4.2 と同じ設計原則 —
// 状態だけ変わって履歴が残らない / その逆 を構造的に作らない)。
// =============================================================================

/** 未突合プールの述語。3 か所 (一覧・候補・件数) で必ず同じ条件を使う */
const UNMATCHED_PREDICATE = 'application_id IS NULL AND superseded = 0';

/** 未突合プールの 1 行。LINE userId から解決した友だちを併記する (UC5 の候補提示) */
export interface JukuUnmatchedDiagnosisRow extends JukuDiagnosisRow {
  friend_id: string | null;
  friend_display_name: string | null;
}

export interface JukuDiagnosisUpsertInput {
  /** 診断側の結果識別子。再取得・重複受信の同一判定の基準 (spec §7.3.2) */
  externalId: string;
  lineUserId: string | null;
  takenAt: string | null;
  /** 受領サマリー一式の JSON 文字列 */
  payload: string | null;
}

/**
 * 診断結果の取り込み。同じ external_id の再受信は上書きする
 * (診断側が結果を更新した場合に最新のサマリーを保つ)。
 * 紐づけ状態 (application_id / link_kind / superseded / archived) は触らない。
 *
 * `created` は **INSERT が実際に行を作ったか**で判定する (事前 SELECT の有無では
 * 判定しない) — 重複起動が同じ結果を同時に取り込むと、どちらも「存在しない」を
 * 見て新規と数え、取り込み件数が二重に計上されるため。
 */
export async function upsertJukuDiagnosisResult(
  db: D1Database,
  input: JukuDiagnosisUpsertInput,
): Promise<{ row: JukuDiagnosisRow; created: boolean }> {
  const insert = await db
    .prepare(
      `INSERT INTO juku_diagnosis_results (id, external_id, line_user_id, taken_at, payload)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (external_id) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), input.externalId, input.lineUserId, input.takenAt, input.payload)
    .run();

  const created = (insert.meta?.changes ?? 0) > 0;
  if (!created) {
    await db
      .prepare(
        `UPDATE juku_diagnosis_results
            SET line_user_id = ?, taken_at = ?, payload = ?
          WHERE external_id = ?`,
      )
      .bind(input.lineUserId, input.takenAt, input.payload, input.externalId)
      .run();
  }

  const row = await db
    .prepare(`SELECT * FROM juku_diagnosis_results WHERE external_id = ?`)
    .bind(input.externalId)
    .first<JukuDiagnosisRow>();
  if (!row) throw new Error(`diagnosis upsert failed for external_id=${input.externalId}`);
  return { row, created };
}

export async function getJukuDiagnosisById(
  db: D1Database,
  id: string,
): Promise<JukuDiagnosisRow | null> {
  return db
    .prepare(`SELECT * FROM juku_diagnosis_results WHERE id = ?`)
    .bind(id)
    .first<JukuDiagnosisRow>();
}

/**
 * 未突合プール (screens §5-3)。既定は archived=0、`archived: true` で対象外処分済み
 * を返す (再読込後も「未突合に戻す」対象の ID を取得できる)。
 *
 * friends.line_user_id は UNIQUE なので JOIN で行数は増えない。
 */
export async function listUnmatchedJukuDiagnosis(
  db: D1Database,
  input: { archived?: boolean } = {},
): Promise<JukuUnmatchedDiagnosisRow[]> {
  const result = await db
    .prepare(
      `SELECT d.*, f.id AS friend_id, f.display_name AS friend_display_name
         FROM juku_diagnosis_results d
         LEFT JOIN friends f ON f.line_user_id = d.line_user_id
        WHERE d.application_id IS NULL AND d.superseded = 0 AND d.archived = ?
        ORDER BY d.taken_at DESC, d.received_at DESC`,
    )
    .bind(input.archived ? 1 : 0)
    .all<JukuUnmatchedDiagnosisRow>();
  return result.results;
}

/**
 * 応募の詳細パネルが出す「未突合の候補」(screens §2-3)。
 * 当人の LINE userId を持つ未突合の結果だけを候補にする。
 */
export async function listJukuDiagnosisCandidatesForLineUser(
  db: D1Database,
  lineUserId: string,
): Promise<JukuDiagnosisRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM juku_diagnosis_results
        WHERE line_user_id = ? AND ${UNMATCHED_PREDICATE} AND archived = 0
        ORDER BY taken_at DESC, received_at DESC`,
    )
    .bind(lineUserId)
    .all<JukuDiagnosisRow>();
  return result.results;
}

/** 履歴 detail の生成をここに閉じる。自動突合の再紐づけ判定が形に依存するため */
function linkLogDetail(input: {
  action: 'link' | 'unlink';
  diagnosisId: string;
  linkKind?: 'auto' | 'manual';
  snapshot?: { externalId: string; takenAt: string | null };
  replaced?: boolean;
}): string {
  return JSON.stringify({
    target: 'diagnosis',
    action: input.action,
    diagnosisId: input.diagnosisId,
    ...(input.linkKind ? { linkKind: input.linkKind } : {}),
    ...(input.snapshot
      ? { externalId: input.snapshot.externalId, takenAt: input.snapshot.takenAt }
      : {}),
    ...(input.replaced === undefined ? {} : { replaced: input.replaced }),
  });
}

export interface JukuDiagnosisLinkInput {
  diagnosisId: string;
  applicationId: string;
  linkKind: 'auto' | 'manual';
  /**
   * 差し替え確認の CAS。**呼び出し側が認識している応募の現在診断**を渡す
   * (null = 現在診断なしと認識)。実際の現在診断と食い違えば 0 行 = 競合になり、
   * 「差し替え警告を見ないまま既存診断を降格する」経路が塞がれる。
   */
  expectedCurrentDiagnosisId: string | null;
  actor: JukuActorInput;
  snapshot?: { externalId: string; takenAt: string | null };
}

/**
 * 紐づけ (差し替えを含む)。単一バッチで
 *   ① 履歴 (紐づけ前の状態を条件にする)
 *   ② 応募の既存最新を過去受診へ降格 (期待値と一致し、対象が紐づけ可能なときだけ)
 *   ③ 対象を応募へ紐づけ
 * を行う。
 *
 * ③ の `NOT EXISTS(現在診断)` が「② が期待どおり降格した」ことの代理条件になる:
 * 期待値と違う診断が現在なら ② は 0 行で現在診断が残り、③ も 0 行になる
 * (応募が診断を失わない・警告なしの差し替えも起きない)。
 *
 * **履歴を先頭に置く理由**: 診断行には一意な操作トークン (rev) を刻む列が無いため
 * (列の追加はマイグレーションになる)、「③ がこの呼び出しで行を変えた」ことを
 * 後段から見分けられない。代わりに ① を **③ と同値の「紐づけ前の状態」** で条件化
 * する — 同一トランザクション内で ① と ③ は同じ事前状態を見るので、既に紐づいて
 * いる同一ペアへの重複 link (③ が 0 行) では履歴も書かれない。
 */
export async function linkJukuDiagnosis(
  db: D1Database,
  input: JukuDiagnosisLinkInput,
): Promise<{ linked: boolean; supersededCount: number }> {
  const now = jstNow();
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, ?, 'link', ?, ?, ?, NULL, ?
          WHERE EXISTS (SELECT 1 FROM juku_diagnosis_results
                         WHERE id = ? AND application_id IS NULL
                           AND archived = 0 AND superseded = 0)
            AND (
              (? IS NULL AND NOT EXISTS (SELECT 1 FROM juku_diagnosis_results
                                          WHERE application_id = ? AND superseded = 0))
              OR EXISTS (SELECT 1 FROM juku_diagnosis_results
                          WHERE id = ? AND application_id = ? AND superseded = 0)
            )`,
      )
      .bind(
        crypto.randomUUID(),
        input.applicationId,
        linkLogDetail({
          action: 'link',
          diagnosisId: input.diagnosisId,
          linkKind: input.linkKind,
          snapshot: input.snapshot,
          replaced: input.expectedCurrentDiagnosisId !== null,
        }),
        input.actor.actorStaffId,
        input.actor.actorName,
        now,
        input.diagnosisId,
        input.expectedCurrentDiagnosisId,
        input.applicationId,
        input.expectedCurrentDiagnosisId,
        input.applicationId,
      ),
    db
      .prepare(
        `UPDATE juku_diagnosis_results
            SET superseded = 1
          WHERE id = ? AND application_id = ? AND superseded = 0 AND id <> ?
            AND EXISTS (SELECT 1 FROM juku_diagnosis_results
                         WHERE id = ? AND application_id IS NULL
                           AND archived = 0 AND superseded = 0)`,
      )
      .bind(
        input.expectedCurrentDiagnosisId,
        input.applicationId,
        input.diagnosisId,
        input.diagnosisId,
      ),
    db
      .prepare(
        `UPDATE juku_diagnosis_results
            SET application_id = ?, link_kind = ?
          WHERE id = ? AND application_id IS NULL AND archived = 0 AND superseded = 0
            AND NOT EXISTS (SELECT 1 FROM juku_diagnosis_results
                             WHERE application_id = ? AND superseded = 0)
            AND (? IS NULL
                 OR EXISTS (SELECT 1 FROM juku_diagnosis_results
                             WHERE id = ? AND application_id = ? AND superseded = 1))`,
      )
      .bind(
        input.applicationId,
        input.linkKind,
        input.diagnosisId,
        input.applicationId,
        input.expectedCurrentDiagnosisId,
        input.expectedCurrentDiagnosisId,
        input.applicationId,
      ),
  ]);

  return {
    linked: (results[2]?.meta?.changes ?? 0) > 0,
    supersededCount: results[1]?.meta?.changes ?? 0,
  };
}

/**
 * 紐づけの解除 (未突合プールへ戻す)。過去受診 (superseded=1) は解除できない —
 * 差し替えで降格した旧結果は応募参照を維持したまま残す仕様 (spec §7.3.1)。
 *
 * 履歴を先に、解除を後に置く: どちらも「解除前の状態」を同じ述語で見るので、
 * 読み取りから実行までに別の解除が割り込んでも両方 0 行になり、履歴だけが
 * 別の応募に付く (誤帰属) ことがない。
 */
export async function unlinkJukuDiagnosis(
  db: D1Database,
  input: {
    diagnosisId: string;
    /** 解除前の紐づけ先。読み取り時点の値を渡す (CAS + 履歴の帰属先) */
    expectedApplicationId: string;
    actor: JukuActorInput;
    snapshot?: { externalId: string; takenAt: string | null };
  },
): Promise<{ unlinked: boolean }> {
  const now = jstNow();
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, ?, 'link', ?, ?, ?, NULL, ?
          WHERE EXISTS (SELECT 1 FROM juku_diagnosis_results
                         WHERE id = ? AND application_id = ? AND superseded = 0)`,
      )
      .bind(
        crypto.randomUUID(),
        input.expectedApplicationId,
        linkLogDetail({
          action: 'unlink',
          diagnosisId: input.diagnosisId,
          snapshot: input.snapshot,
        }),
        input.actor.actorStaffId,
        input.actor.actorName,
        now,
        input.diagnosisId,
        input.expectedApplicationId,
      ),
    db
      .prepare(
        `UPDATE juku_diagnosis_results
            SET application_id = NULL, link_kind = NULL
          WHERE id = ? AND application_id = ? AND superseded = 0`,
      )
      .bind(input.diagnosisId, input.expectedApplicationId),
  ]);

  return { unlinked: (results[1]?.meta?.changes ?? 0) > 0 };
}

/**
 * 過去に人が解除した診断×応募の組み合わせか (spec §7.3.1 — 人の判断を自動突合が
 * 上書きしない)。解除の履歴 detail に diagnosisId を刻んでいるのでそれを照合する
 * (専用の列・テーブルを増やさない)。
 *
 * 「人の操作」の判定は **actor_staff_id の有無**で行う: system 起点は
 * `actor_staff_id NULL + actor_name 'system'` という規則 (§2.1) だが、表示名は
 * 偶然一致し得るのに対し、ID の有無は認証経路が決めるので取り違えない
 * (環境変数認証も擬似 staff `env-owner` を返すため非 NULL)。
 */
export async function wasJukuDiagnosisManuallyUnlinked(
  db: D1Database,
  input: { diagnosisId: string; applicationId: string },
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS hit FROM juku_activity_log
        WHERE application_id = ? AND kind = 'link'
          AND json_extract(detail, '$.action') = 'unlink'
          AND json_extract(detail, '$.diagnosisId') = ?
          AND actor_staff_id IS NOT NULL
        LIMIT 1`,
    )
    .bind(input.applicationId, input.diagnosisId)
    .first<{ hit: number }>();
  return row !== null;
}

/** 対象外にする (未突合の解消対象から外す)。紐づけ済みの結果は対象にしない */
export async function archiveJukuDiagnosis(
  db: D1Database,
  diagnosisId: string,
): Promise<{ applied: boolean }> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET archived = 1
        WHERE id = ? AND ${UNMATCHED_PREDICATE} AND archived = 0`,
    )
    .bind(diagnosisId)
    .run();
  return { applied: (result.meta?.changes ?? 0) > 0 };
}

/** 対象外の取り消し (未突合へ戻す) */
export async function unarchiveJukuDiagnosis(
  db: D1Database,
  diagnosisId: string,
): Promise<{ applied: boolean }> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET archived = 0
        WHERE id = ? AND ${UNMATCHED_PREDICATE} AND archived = 1`,
    )
    .bind(diagnosisId)
    .run();
  return { applied: (result.meta?.changes ?? 0) > 0 };
}

/**
 * 自動紐づけの対象 (spec §7.3.1)。LINE userId から友だちを解決し、その友だちの
 * **有効応募 (重複(旧)・重複(新) を除く) が 1 件のときに限り** その応募を返す。
 * 0 件 (応募なし) も 2 件以上 (正当な複数応募) も未突合に落として人が判断する。
 */
export async function findJukuAutoLinkTarget(
  db: D1Database,
  lineUserId: string,
): Promise<{ applicationId: string } | null> {
  const result = await db
    .prepare(
      `SELECT a.id AS id
         FROM juku_applications a
         JOIN friends f ON f.id = a.friend_id
        WHERE f.line_user_id = ? AND a.duplicate_kind IS NULL
        LIMIT 2`,
    )
    .bind(lineUserId)
    .all<{ id: string }>();

  const rows = result.results;
  return rows.length === 1 ? { applicationId: rows[0].id } : null;
}

/**
 * 未突合プールの件数を LINE userId ごとに集計する (一覧の `未突合` バッジと
 * サマリーの未突合件数)。userId が無い結果も総数には含める (誰の結果か分から
 * ないだけで解消は必要)。
 */
export async function countUnmatchedJukuDiagnosisByLineUser(
  db: D1Database,
): Promise<Array<{ line_user_id: string | null; total: number }>> {
  const result = await db
    .prepare(
      `SELECT line_user_id, COUNT(*) AS total
         FROM juku_diagnosis_results
        WHERE ${UNMATCHED_PREDICATE} AND archived = 0
        GROUP BY line_user_id`,
    )
    .all<{ line_user_id: string | null; total: number }>();
  return result.results;
}

