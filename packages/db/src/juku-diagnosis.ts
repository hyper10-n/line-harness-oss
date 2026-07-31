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

/**
 * 取り込む 1 スナップショット。封筒メタデータ 7 項目 (§11-6) を含む。
 * 検証は呼び出し側 (sync) の責務 — この層は不備を弾かず、渡された値を保存する。
 */
export interface JukuDiagnosisSnapshotInput {
  /** 診断側の結果識別子。再取得・重複受信の同一判定の基準 (spec §7.3.2) */
  externalId: string;
  lineUserId: string | null;
  takenAt: string | null;
  /** 受領サマリー一式の JSON 文字列 */
  payload: string | null;
  cohort: string | null;
  schemaVersion: number | null;
  engineVersion: string | null;
  datasetVersion: string | null;
  respondentDisplayName: string | null;
  childGender: string | null;
  resultUrl: string | null;
  /** 封筒が主張する応募 ID。突合が成立しなくても原文を残す (§11-2) */
  envelopeApplicationId: string | null;
}

/** 再受信で差分が出たときに integrity_error に刻む事由 */
const CONTENT_DIFF_ERROR = 'diagnosis_snapshot_content_changed';

/**
 * 診断結果の取り込み。**スナップショットは不変** (§11-4) — 同じ external_id の
 * 再受信は保存内容を一切変えず、内容に差分があれば `integrity_error` に積んで
 * 人が検出する。旧「原則更新・updatedAt 単調性・tombstone 自動処理」は失効。
 *
 * 紐づけ状態 (application_id / link_kind / superseded / archived) は触らない。
 *
 * `created` は **INSERT が実際に行を作ったか**で判定する (事前 SELECT の有無では
 * 判定しない) — 重複起動が同じ結果を同時に取り込むと、どちらも「存在しない」を
 * 見て新規と数え、取り込み件数が二重に計上されるため。
 */
export async function saveJukuDiagnosisSnapshot(
  db: D1Database,
  input: JukuDiagnosisSnapshotInput,
): Promise<{ row: JukuDiagnosisRow; created: boolean; contentChanged: boolean }> {
  const insert = await db
    .prepare(
      `INSERT INTO juku_diagnosis_results
         (id, external_id, line_user_id, taken_at, payload, cohort, schema_version,
          engine_version, dataset_version, respondent_display_name, child_gender,
          result_url, envelope_application_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (external_id) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(),
      input.externalId,
      input.lineUserId,
      input.takenAt,
      input.payload,
      input.cohort,
      input.schemaVersion,
      input.engineVersion,
      input.datasetVersion,
      input.respondentDisplayName,
      input.childGender,
      input.resultUrl,
      input.envelopeApplicationId,
    )
    .run();

  const created = (insert.meta?.changes ?? 0) > 0;

  const row = await db
    .prepare(`SELECT * FROM juku_diagnosis_results WHERE external_id = ?`)
    .bind(input.externalId)
    .first<JukuDiagnosisRow>();
  if (!row) throw new Error(`diagnosis save failed for external_id=${input.externalId}`);
  if (created) return { row, created, contentChanged: false };

  // 同一 externalId の再受信。保存済みと中身が違えば「診断側が結果を作り直した」
  // 異常の信号なので記録に残す (行は書き換えない)
  const contentChanged = snapshotDiffers(row, input);
  if (contentChanged && row.integrity_error === null) {
    await db
      .prepare(
        `UPDATE juku_diagnosis_results SET integrity_error = ?
          WHERE id = ? AND integrity_error IS NULL`,
      )
      .bind(CONTENT_DIFF_ERROR, row.id)
      .run();
    return { row: { ...row, integrity_error: CONTENT_DIFF_ERROR }, created, contentChanged };
  }
  return { row, created, contentChanged };
}

function snapshotDiffers(row: JukuDiagnosisRow, input: JukuDiagnosisSnapshotInput): boolean {
  return (
    row.line_user_id !== input.lineUserId ||
    row.taken_at !== input.takenAt ||
    row.payload !== input.payload ||
    row.cohort !== input.cohort ||
    row.schema_version !== input.schemaVersion ||
    row.engine_version !== input.engineVersion ||
    row.dataset_version !== input.datasetVersion ||
    row.respondent_display_name !== input.respondentDisplayName ||
    row.child_gender !== input.childGender ||
    row.result_url !== input.resultUrl ||
    row.envelope_application_id !== input.envelopeApplicationId
  );
}

/**
 * 診断結果の整合エラー (§11-2 の未突合事由・§11-4 の内容差分・§11-8 の
 * lineUserId 不一致)。最後の事由で上書きする — 解消は生文字列を CAS 条件に
 * 消す運用なので (§12-2)、値が変わっていれば運営の古い解消操作が 409 になる。
 */
export async function setJukuDiagnosisIntegrityError(
  db: D1Database,
  id: string,
  integrityError: string | null,
): Promise<void> {
  await db
    .prepare(`UPDATE juku_diagnosis_results SET integrity_error = ? WHERE id = ?`)
    .bind(integrityError, id)
    .run();
}

/**
 * 封筒検証で弾いた受信の台帳 (§11-6)。**行を作れない異常でも消失させない**ため
 * juku_diagnosis_results とは別テーブルに積む。
 *
 * `envelopeSummary` はマスク済み要約 — payload 本文や氏名は入れない (§2-3)。
 */
export async function recordJukuDiagnosisIntakeError(
  db: D1Database,
  input: { reason: string; envelopeSummary?: string | null },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO juku_diagnosis_intake_errors (id, reason, envelope_summary)
       VALUES (?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), input.reason, input.envelopeSummary ?? null)
    .run();
}

// ─── C6a: 突合成立時の結果 URL 送信 (§11-6 / §2-3) ───────────────────────────

/** C6a の送信上限。無限再送の安全弁 (判断 #12) */
export const RESULT_URL_SEND_MAX_ATTEMPTS = 5;

/**
 * 送信候補の述語。**現在結果のみ** — §11-3 の「古い後着の superseded 直接紐づけ」行や
 * 対象外処分済みの行に旧 URL を push しない。
 *
 * runner の対象は `state IS NULL`（claim 前停止の回収。突合成立時の inline push は
 * 最適化で、欠けても runner が完遂を保証する）と `failed`（attempts 上限未満）の両方。
 * `sending` 残留は自動 failed 化しない — push は取消不能なので人が確定する (§12-2)。
 */
const resultUrlSendable = (t = '') => `
  ${t}application_id IS NOT NULL AND ${t}result_url IS NOT NULL
  AND ${t}superseded = 0 AND ${t}archived = 0
  -- 整合エラーのある行は候補から外す (P1-RT2)。本人不一致で送信を拒否された行は
  -- claim も state 更新もされないまま received_at ASC LIMIT n の先頭に居座り続け、
  -- 正当な入金者の結果 URL が永久に届かなくなる (窓の恒久占有)。しかも結果不明一覧
  -- にも出ないので誰も気づけない。integrity_error を解消するまで対象外にし、
  -- 人が §12-2 で解消したら自然に候補へ戻る
  AND ${t}integrity_error IS NULL
  AND (${t}result_url_send_state IS NULL
       OR (${t}result_url_send_state = 'failed'
           AND ${t}result_url_send_attempts < ${RESULT_URL_SEND_MAX_ATTEMPTS}))`;

export interface JukuDiagnosisResultUrlTarget {
  id: string;
  application_id: string;
  result_url: string;
  /** 結果側の LINE userId (取り込み時の値) */
  line_user_id: string | null;
  line_account_id: string;
  /** 応募の**現在**の LINE userId。送信直前の一致再確認に使う */
  application_line_user_id: string | null;
  friend_id: string | null;
}

/**
 * 送信候補の一括取得。応募と友だちを JOIN で連れてくる — 1 件ずつ引くと
 * サブリクエスト予算を食う (判断 #22 と同じ理由)。
 */
export async function listJukuDiagnosisResultUrlTargets(
  db: D1Database,
  limit: number,
): Promise<JukuDiagnosisResultUrlTarget[]> {
  const result = await db
    .prepare(
      `SELECT d.id, d.application_id, d.result_url, d.line_user_id,
              a.line_account_id, a.friend_id,
              f.line_user_id AS application_line_user_id
         FROM juku_diagnosis_results d
         JOIN juku_applications a ON a.id = d.application_id
         LEFT JOIN friends f ON f.id = a.friend_id
        WHERE ${resultUrlSendable('d.')}
        ORDER BY d.received_at ASC
        LIMIT ?`,
    )
    .bind(limit)
    .all<JukuDiagnosisResultUrlTarget>();
  return result.results ?? [];
}

/** 突合成立時の inline push 用に 1 件だけ引く (同じ述語・同じ射影) */
export async function getJukuDiagnosisResultUrlTarget(
  db: D1Database,
  diagnosisId: string,
): Promise<JukuDiagnosisResultUrlTarget | null> {
  return db
    .prepare(
      `SELECT d.id, d.application_id, d.result_url, d.line_user_id,
              a.line_account_id, a.friend_id,
              f.line_user_id AS application_line_user_id
         FROM juku_diagnosis_results d
         JOIN juku_applications a ON a.id = d.application_id
         LEFT JOIN friends f ON f.id = a.friend_id
        WHERE d.id = ? AND ${resultUrlSendable('d.')}`,
    )
    .bind(diagnosisId)
    .first<JukuDiagnosisResultUrlTarget>();
}

/**
 * 送信の claim (1 回性)。`NULL` または `failed`(attempts 上限未満) からだけ
 * `sending` へ進める。attempts はここで加算する — push 前に数えることで、
 * 応答が返らないまま停止した試行も上限に算入される。
 */
export async function claimJukuDiagnosisResultUrlSend(
  db: D1Database,
  diagnosisId: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET result_url_send_state = 'sending',
              result_url_send_attempts = result_url_send_attempts + 1,
              result_url_claimed_at = ?
        WHERE id = ? AND ${resultUrlSendable()}`,
    )
    .bind(jstNow(), diagnosisId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** claim した送信の確定。`sending` からのみ遷移する */
export async function resolveJukuDiagnosisResultUrlSend(
  db: D1Database,
  diagnosisId: string,
  result: 'sent' | 'failed',
): Promise<void> {
  await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET result_url_send_state = ?,
              result_url_sent_at = CASE WHEN ? = 'sent' THEN ? ELSE result_url_sent_at END,
              result_url_claimed_at = NULL
        WHERE id = ? AND result_url_send_state = 'sending'`,
    )
    .bind(result, result, jstNow(), diagnosisId)
    .run();
}

/**
 * 応募の LINE 紐づけを訂正したときの不一致検査 (§11-8)。
 *
 * 紐づけ済み結果 (現在結果・過去受診の**両方**) の `line_user_id` が応募の新しい
 * 現在値と食い違う行に整合記録を立てる。**後始末 (解除・差し替え) は運営判断**で、
 * ここでは自動で紐づけを外さない — 誤操作の訂正なのか本人のアカウント変更なのかは
 * 機械では決められないため。
 *
 * 既に別の事由が立っている行は上書きしない (先に立っている方が調査の起点として重い)。
 */
export async function flagJukuDiagnosisLineUserMismatch(
  db: D1Database,
  applicationId: string,
  currentLineUserId: string,
): Promise<{ flagged: number }> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET integrity_error = 'application_line_user_id_corrected'
        WHERE application_id = ?
          AND (line_user_id IS NULL OR line_user_id <> ?)
          AND integrity_error IS NULL`,
    )
    .bind(applicationId, currentLineUserId)
    .run();
  return { flagged: result.meta?.changes ?? 0 };
}

// ─── §12-2 整合エラー一覧 (diagnosis キー) ───────────────────────────────────

export interface JukuDiagnosisIntegrityRow {
  id: string;
  external_id: string;
  line_user_id: string | null;
  application_id: string | null;
  envelope_application_id: string | null;
  taken_at: string | null;
  received_at: string;
  integrity_error: string;
}

/** 未突合・内容差分・lineUserId 不一致。生文字列を CAS に使うので原文のまま返す */
export async function listJukuDiagnosisIntegrityErrors(
  db: D1Database,
  limit = 200,
): Promise<JukuDiagnosisIntegrityRow[]> {
  const result = await db
    .prepare(
      `SELECT id, external_id, line_user_id, application_id, envelope_application_id,
              taken_at, received_at, integrity_error
         FROM juku_diagnosis_results
        WHERE integrity_error IS NOT NULL
        ORDER BY received_at DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<JukuDiagnosisIntegrityRow>();
  return result.results ?? [];
}

/** 解消は生文字列を CAS 条件に (seminar の rawError と同じ規則 — §12-2) */
export async function clearJukuDiagnosisIntegrityError(
  db: D1Database,
  id: string,
  expectedError: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results SET integrity_error = NULL
        WHERE id = ? AND integrity_error = ?`,
    )
    .bind(id, expectedError)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

export interface JukuDiagnosisIntakeErrorRow {
  id: string;
  received_at: string;
  reason: string;
  envelope_summary: string | null;
}

/** 行を作れなかった封筒検証エラーの未解決分 (§11-6 の台帳) */
export async function listJukuDiagnosisIntakeErrors(
  db: D1Database,
  limit = 200,
): Promise<JukuDiagnosisIntakeErrorRow[]> {
  const result = await db
    .prepare(
      `SELECT id, received_at, reason, envelope_summary
         FROM juku_diagnosis_intake_errors
        WHERE resolved = 0
        ORDER BY received_at DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<JukuDiagnosisIntakeErrorRow>();
  return result.results ?? [];
}

export async function resolveJukuDiagnosisIntakeError(
  db: D1Database,
  id: string,
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE juku_diagnosis_intake_errors SET resolved = 1 WHERE id = ? AND resolved = 0`)
    .bind(id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

export interface JukuDiagnosisSendIssueRow {
  id: string;
  external_id: string;
  application_id: string | null;
  result_url: string | null;
  result_url_send_state: string | null;
  result_url_send_attempts: number;
  result_url_claimed_at: string | null;
  /** 'unknown' = sending のまま 10 分超 (結果不明) / 'exhausted' = attempts 上限到達 */
  issue_kind: 'unknown' | 'exhausted';
}

/**
 * C6a の要対応一覧 (§12-2)。
 *   - `sending` かつ claimed_at 10 分超 = **結果不明**。push 成功後の停止があり得る
 *     ので**自動 failed 化しない** — 人が sent / failed を確定する
 *   - `failed` かつ attempts 上限到達 = 自動再試行が止まっている
 */
export async function listJukuDiagnosisSendIssues(
  db: D1Database,
  input: { staleBefore: string; limit?: number },
): Promise<JukuDiagnosisSendIssueRow[]> {
  const result = await db
    .prepare(
      `SELECT id, external_id, application_id, result_url, result_url_send_state,
              result_url_send_attempts, result_url_claimed_at,
              CASE WHEN result_url_send_state = 'sending' THEN 'unknown' ELSE 'exhausted' END
                AS issue_kind
         FROM juku_diagnosis_results
        WHERE (result_url_send_state = 'sending'
                 AND result_url_claimed_at IS NOT NULL
                 AND result_url_claimed_at < ?1)
           OR (result_url_send_state = 'failed'
                 AND result_url_send_attempts >= ${RESULT_URL_SEND_MAX_ATTEMPTS})
        ORDER BY result_url_claimed_at DESC
        LIMIT ?2`,
    )
    .bind(input.staleBefore, input.limit ?? 200)
    .all<JukuDiagnosisSendIssueRow>();
  return result.results ?? [];
}

/** 結果不明の手動確定 (`sending` からのみ)。自動遷移は設けない */
export async function confirmJukuDiagnosisResultUrlSend(
  db: D1Database,
  id: string,
  result: 'sent' | 'failed',
): Promise<boolean> {
  const updated = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET result_url_send_state = ?,
              result_url_sent_at = CASE WHEN ? = 'sent' THEN ? ELSE result_url_sent_at END,
              result_url_claimed_at = NULL
        WHERE id = ? AND result_url_send_state = 'sending'`,
    )
    .bind(result, result, jstNow(), id)
    .run();
  return (updated.meta?.changes ?? 0) === 1;
}

/** attempts 上限到達の再試行リセット (`failed` からのみ)。runner が再び拾う */
export async function resetJukuDiagnosisResultUrlSend(
  db: D1Database,
  id: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE juku_diagnosis_results
          SET result_url_send_attempts = 0, result_url_claimed_at = NULL
        WHERE id = ? AND result_url_send_state = 'failed'`,
    )
    .bind(id)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/** 応募の現在診断 (superseded=0)。最新選択の判定材料 (§11-3) */
export async function getCurrentJukuDiagnosisForApplication(
  db: D1Database,
  applicationId: string,
): Promise<JukuDiagnosisRow | null> {
  return db
    .prepare(
      `SELECT * FROM juku_diagnosis_results
        WHERE application_id = ? AND superseded = 0`,
    )
    .bind(applicationId)
    .first<JukuDiagnosisRow>();
}

/**
 * 現在診断より**古い**結果の後着を、過去受診として直接紐づける (§11-3)。
 *
 * 突合条件を満たす限り未突合には落とさない — 落とすと当該 externalId の
 * `basis=result` が `none` になり docs/50 §5-3 の契約に反する (紐づいた全
 * スナップショットが同じ entitlement に解決される必要がある)。
 *
 * `superseded = 1` で入れるので現在診断は動かず、部分 UNIQUE
 * (`application_id IS NOT NULL AND superseded = 0`) とも衝突しない。
 */
export async function linkJukuDiagnosisAsPast(
  db: D1Database,
  input: {
    diagnosisId: string;
    applicationId: string;
    actor: JukuActorInput;
    snapshot?: { externalId: string; takenAt: string | null };
  },
): Promise<{ linked: boolean }> {
  const now = jstNow();
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, ?, 'link', ?, ?, ?, NULL, ?
          WHERE EXISTS (SELECT 1 FROM juku_diagnosis_results
                         WHERE id = ? AND application_id IS NULL AND archived = 0)`,
      )
      .bind(
        crypto.randomUUID(),
        input.applicationId,
        linkLogDetail({
          action: 'link',
          diagnosisId: input.diagnosisId,
          linkKind: 'auto',
          snapshot: input.snapshot,
        }),
        input.actor.actorStaffId,
        input.actor.actorName,
        now,
        input.diagnosisId,
      ),
    db
      .prepare(
        `UPDATE juku_diagnosis_results
            SET application_id = ?, link_kind = 'auto', superseded = 1
          WHERE id = ? AND application_id IS NULL AND archived = 0`,
      )
      .bind(input.applicationId, input.diagnosisId),
  ]);

  return { linked: (results[1]?.meta?.changes ?? 0) > 0 };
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
 * 診断側の結果識別子で引く。entitlement (§10-1) の主キー照会 —
 * 取り込み済みなら basis=result で判定し、無ければ basis=application へ落ちる。
 */
export async function getJukuDiagnosisByExternalId(
  db: D1Database,
  externalId: string,
): Promise<JukuDiagnosisRow | null> {
  return db
    .prepare(`SELECT * FROM juku_diagnosis_results WHERE external_id = ?`)
    .bind(externalId)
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
 * 紐づけの解除 (未突合プールへ戻す)。**現在結果・過去受診の双方に適用できる**
 * (docs/50 C4 の要件 — §11-9)。解除された結果は entitlement 判定から自動で
 * 外れる (`application_id` NULL 化の帰結)。
 *
 * **解除時は `superseded = 0` に戻す**: `application_id` NULL のまま
 * `superseded = 1` を残すと、応募別一覧 (application 起点) にも未突合プール
 * (superseded=0 想定) にも現れず、「保存全量に管理画面から常に到達できる」契約
 * (docs/50 §5-2) に違反する。部分 UNIQUE は `application_id IS NOT NULL` 条件
 * なので NULL 行同士は衝突しない。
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
                         WHERE id = ? AND application_id = ?)`,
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
            SET application_id = NULL, link_kind = NULL, superseded = 0
          WHERE id = ? AND application_id = ?`,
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

