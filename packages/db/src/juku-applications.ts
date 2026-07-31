import { jstNow } from './utils.js';
import type { Friend } from './friends.js';
// =============================================================================
// 志望校選び塾 — 応募レコード
//
// M1 (応募フォーム) で必要な範囲: 作成・取得・重複判定・受付確認送信の claim /
// 解消・部分失敗の記録。選考操作 (状態遷移・配席・補欠順位) は M2 で追加する。
// =============================================================================

export type JukuApplicationStatusCode =
  | 'applied'
  | 'screening'
  | 'accepted'
  | 'confirmed'
  | 'waitlisted'
  | 'rejected'
  | 'promoted'
  | 'withdrawn';

/** 選考が確定した状態。重複判定でこちらが正になる (spec §7.2.2) */
export const JUKU_SETTLED_STATUSES: JukuApplicationStatusCode[] = [
  'accepted',
  'confirmed',
  'waitlisted',
  'rejected',
  'promoted',
  'withdrawn',
];

export interface JukuApplicationRow {
  id: string;
  line_account_id: string;
  cohort: string;
  round: number;
  form_submission_id: string;
  friend_id: string | null;
  status: JukuApplicationStatusCode;
  rejection_reason: string | null;
  class_code: string | null;
  waitlist_rank: number | null;
  note: string | null;
  duplicate_of: string | null;
  duplicate_kind: 'old' | 'new' | null;
  duplicate_cleared: number;
  promotion_deadline: string | null;
  integrity_error: string | null;
  rev: string;
  confirmation_status: 'pending' | 'sending' | 'sent' | 'failed';
  /** 受講資格喪失の裁定時刻 (056)。非 null かつ confirmed 経験ありで entitlement が revoked */
  entitlement_revoked_at: string | null;
  entitlement_revoked_reason: string | null;
  created_at: string;
  updated_at: string;
}

export async function getJukuApplicationById(
  db: D1Database,
  id: string,
): Promise<JukuApplicationRow | null> {
  return db
    .prepare(`SELECT * FROM juku_applications WHERE id = ?`)
    .bind(id)
    .first<JukuApplicationRow>();
}

export async function getJukuApplicationByFormSubmissionId(
  db: D1Database,
  formSubmissionId: string,
): Promise<JukuApplicationRow | null> {
  return db
    .prepare(`SELECT * FROM juku_applications WHERE form_submission_id = ?`)
    .bind(formSubmissionId)
    .first<JukuApplicationRow>();
}

export interface CreateJukuApplicationInput {
  lineAccountId: string;
  cohort: string;
  round: number;
  formSubmissionId: string;
  friendId: string | null;
}

/**
 * 応募の作成。form_submission_id の UNIQUE を使った `INSERT OR IGNORE` なので、
 * 同じ submission に対する同時復旧が衝突しても例外にならず、既存行が返る。
 * (FK 違反は OR IGNORE の対象外なので従来どおり例外になる)
 *
 * 既存行が未紐づけ (friend_id IS NULL) で、今回の呼び出しで友だちが確定して
 * いる場合は friend_id を補完する。初回の受付では ID トークンを検証できず、
 * 復旧の再送で検証できた — という順序が普通に起きるので、ここで取り込まないと
 * 再計算した本人性が握り潰され、応募が未紐づけのまま固定されてしまう。
 * 逆方向 (既存に friend_id があり今回 null) は既存を正として維持する。
 */
export async function createJukuApplication(
  db: D1Database,
  input: CreateJukuApplicationInput,
): Promise<JukuApplicationRow> {
  const now = jstNow();

  await db
    .prepare(
      `INSERT OR IGNORE INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id,
          status, duplicate_cleared, rev, confirmation_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'applied', 0, ?, 'pending', ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.lineAccountId,
      input.cohort,
      input.round,
      input.formSubmissionId,
      input.friendId,
      crypto.randomUUID(),
      now,
      now,
    )
    .run();

  const row = (await getJukuApplicationByFormSubmissionId(db, input.formSubmissionId))!;
  if (row.friend_id !== null || input.friendId === null) return row;

  // friend_id IS NULL を条件にした CAS。並行して同じ補完が走っても同じ値なので
  // 後勝ちで問題なく、既に紐づいた行を上書きすることもない
  await db
    .prepare(
      `UPDATE juku_applications
          SET friend_id = ?, rev = ?, updated_at = ?
        WHERE id = ? AND friend_id IS NULL`,
    )
    .bind(input.friendId, crypto.randomUUID(), jstNow(), row.id)
    .run();

  return (await getJukuApplicationByFormSubmissionId(db, input.formSubmissionId))!;
}

/**
 * 友だちの解決は応募フォームの OA でスコープする。verifyCallerLineUserId は
 * 全 Login チャネルを検証候補にするため、素の line_user_id 検索だと別 OA の
 * friend に誤紐づけし得る。
 */
export async function getJukuFriendByLineUserId(
  db: D1Database,
  lineUserId: string,
  lineAccountId: string,
): Promise<Friend | null> {
  return db
    .prepare(`SELECT * FROM friends WHERE line_user_id = ? AND line_account_id = ?`)
    .bind(lineUserId, lineAccountId)
    .first<Friend>();
}

export interface JukuApplicationWithSubmission extends JukuApplicationRow {
  /** 対応する form_submission の作成時刻。応募の新旧はこの値で決める */
  submission_created_at: string;
}

/**
 * 重複判定の対象 = 同一友だち × 同一期 × 同一募集ラウンド (手動解除済みを除く)。
 *
 * 並び順は form_submission の created_at 昇順で固定する。juku_applications 側の
 * created_at は再実行や復旧で作られた順に付くため、「どれが最新の応募か」の
 * 基準にすると intake の実行順で正本が入れ替わってしまう。id はタイブレーク用。
 */
export async function getJukuApplicationsForFriendInRound(
  db: D1Database,
  input: { friendId: string; cohort: string; round: number },
): Promise<JukuApplicationWithSubmission[]> {
  const result = await db
    .prepare(
      `SELECT a.*, fs.created_at AS submission_created_at
         FROM juku_applications a
         JOIN form_submissions fs ON fs.id = a.form_submission_id
        WHERE a.friend_id = ? AND a.cohort = ? AND a.round = ?
          AND a.duplicate_cleared = 0
        ORDER BY fs.created_at ASC, a.id ASC`,
    )
    .bind(input.friendId, input.cohort, input.round)
    .all<JukuApplicationWithSubmission>();
  return result.results;
}

/**
 * friend 解決済みの応募を全量。並びは `getJukuApplicationsForFriendInRound` と同じ
 * (form_submission の created_at 昇順・同値は id 昇順) — 自己修復が同じ分類規則を
 * 適用するので、集合と並びが違うと計算分類が保存値と食い違って毎回 reconcile が走る。
 */
export async function listJukuApplicationsWithSubmissions(
  db: D1Database,
): Promise<JukuApplicationWithSubmission[]> {
  const result = await db
    .prepare(
      `SELECT a.*, fs.created_at AS submission_created_at
         FROM juku_applications a
         JOIN form_submissions fs ON fs.id = a.form_submission_id
        WHERE a.friend_id IS NOT NULL
        ORDER BY fs.created_at ASC, a.id ASC`,
    )
    .all<JukuApplicationWithSubmission>();
  return result.results;
}

export interface JukuDuplicateMark {
  id: string;
  /** 再構成の材料にした時点の rev。これが変わっていたら適用しない */
  expectedRev: string;
  duplicateOf: string | null;
  duplicateKind: 'old' | 'new' | null;
}

/**
 * 重複マークの一括適用。応募群の再構成は「全体を読んで全員分を書き換える」
 * 操作なので、1 件ずつ書くと途中で別リクエストの再構成が割り込んで正本が
 * 2 つになり得る。単一バッチ + 各行の rev 楽観条件で、割り込みがあれば
 * その行が 0 行更新になり、呼び出し側が検知してやり直せるようにする。
 *
 * rev は書き込みごとに新しい UUID にする。
 */
export async function applyJukuDuplicateMarks(
  db: D1Database,
  marks: JukuDuplicateMark[],
): Promise<{ applied: number; expected: number }> {
  if (marks.length === 0) return { applied: 0, expected: 0 };

  const now = jstNow();
  const statements = marks.map((mark) =>
    db
      .prepare(
        `UPDATE juku_applications
            SET duplicate_of = ?, duplicate_kind = ?, rev = ?, updated_at = ?
          WHERE id = ? AND rev = ?`,
      )
      .bind(
        mark.duplicateOf,
        mark.duplicateKind,
        crypto.randomUUID(),
        now,
        mark.id,
        mark.expectedRev,
      ),
  );

  // batch は文ごとに D1Result を順番どおり返し、meta.changes は必須フィールド
  // (@cloudflare/workers-types の D1Database.batch / D1Meta)。条件付き UPDATE の
  // changes に依存するのはこのコードベースの既定 (friend-tag-attach 等と同じ)。
  // upsertJukuFormSettings で changes を避けたのは INSERT ... ON CONFLICT DO
  // NOTHING が「何もしなかった」ときの報告値を確認できなかったからで、別の話
  const results = await db.batch(statements);
  const applied = results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
  return { applied, expected: marks.length };
}

/**
 * 受付確認送信の永続 claim。'pending' / 'failed' からの楽観 UPDATE で 'sending' を
 * 確保できたときだけ push してよい。並行再開は 0 行更新でスキップされる。
 */
export async function claimJukuConfirmationSending(
  db: D1Database,
  id: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE juku_applications
          SET confirmation_status = 'sending', rev = ?, updated_at = ?
        WHERE id = ? AND confirmation_status IN ('pending', 'failed')`,
    )
    .bind(crypto.randomUUID(), jstNow(), id)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function resolveJukuConfirmation(
  db: D1Database,
  id: string,
  result: 'sent' | 'failed',
): Promise<void> {
  await db
    .prepare(
      `UPDATE juku_applications
          SET confirmation_status = ?, rev = ?, updated_at = ?
        WHERE id = ? AND confirmation_status = 'sending'`,
    )
    .bind(result, crypto.randomUUID(), jstNow(), id)
    .run();
}

/** 部分失敗の内訳 (JSON)。null を渡すと解消として記録する */
export async function setJukuApplicationIntegrityError(
  db: D1Database,
  id: string,
  integrityError: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE juku_applications
          SET integrity_error = ?, rev = ?, updated_at = ?
        WHERE id = ?`,
    )
    .bind(integrityError, crypto.randomUUID(), jstNow(), id)
    .run();
}

// =============================================================================
// 遷移トランザクション (実装要件定義書 §4.2)
// =============================================================================

/** juku-state.ts の effectsFor が返す付随処理。db 層は真偽値だけを見る */
export interface JukuTransitionEffectFlags {
  setClassCode: boolean;
  releaseClassCode: boolean;
  assignWaitlistRank: boolean;
  clearWaitlistRank: boolean;
  setRejectionReason: boolean;
}

export interface ApplyJukuTransitionInput {
  id: string;
  /** 楽観制御。読み取り時の rev と一致しなければ 1 行も書かない */
  expectedRev: string;
  toStatus: JukuApplicationStatusCode;
  effects: JukuTransitionEffectFlags;
  /** 順位の詰めスコープ。部分 UNIQUE (cohort, waitlist_rank) と同じ単位 */
  cohort: string;
  /** 遷移前の補欠順位。後続を詰める起点になる */
  currentWaitlistRank: number | null;
  classCode?: string | null;
  rejectionReason?: string | null;
  reason?: string | null;
  actorStaffId: string | null;
  actorName: string | null;
  /** activity_log に残す内訳 (JSON 文字列) */
  detail?: string | null;
  /**
   * 状態変更と「タグ副作用を完遂する意図」の記録を原子化する
   * (ファネル実装要件定義書 §5.3)。バッチ後・pending 前にクラッシュすると、当選の
   * ように後の状態から復元できない経験タグが永久に失われるため。
   * **friend 未紐づけの応募では渡さない** — 経験の記録は同バッチの activity_log が
   * 担い、後日の紐づけ時に遡及付与される。
   */
  tagEffect?: { friendId: string; tagId: string } | null;
}

/**
 * 1 回の遷移を単一バッチで適用する。
 *
 * 部分更新の禁止: D1 の batch はトランザクションだが「0 行 UPDATE」はエラーに
 * ならないため、先頭の status UPDATE が刻む一意な `newRev` を後続すべての
 * 条件に置く。先頭が楽観条件で弾かれれば newRev はどこにも存在せず、後続は
 * 全て 0 行になってバッチは実質何も書かない。
 *
 * 戻り値 applied=false は楽観競合 (呼び出し側が 409 + 最新状態を返す)。
 * `tagPendingClaimed` は同梱した pending INSERT が自分の行を作ったか
 * (= existedBefore の否定)。呼び出し側が attachFunnelTag の事前 claim モードへ渡す。
 */
export async function applyJukuTransition(
  db: D1Database,
  input: ApplyJukuTransitionInput,
): Promise<{ applied: boolean; tagPendingClaimed: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();
  const { effects } = input;

  // 先頭。ここだけが expectedRev を条件に持ち、newRev を刻む
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_applications
            SET status = ?, rev = ?, updated_at = ?
          WHERE id = ? AND rev = ?`,
      )
      .bind(input.toStatus, newRev, now, input.id, input.expectedRev),
  ];

  /** 後続の文はすべてこの条件で先頭の成否に連動させる */
  const guarded = (sql: string, ...binds: unknown[]): D1PreparedStatement =>
    db
      .prepare(
        `${sql} AND (EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?))`,
      )
      .bind(...binds, input.id, newRev);

  if (effects.setClassCode) {
    statements.push(
      guarded(
        `UPDATE juku_applications SET class_code = ? WHERE id = ?`,
        input.classCode ?? null,
        input.id,
      ),
    );
  }
  if (effects.releaseClassCode) {
    statements.push(
      guarded(`UPDATE juku_applications SET class_code = NULL WHERE id = ?`, input.id),
    );
  }
  if (effects.setRejectionReason) {
    statements.push(
      guarded(
        `UPDATE juku_applications SET rejection_reason = ? WHERE id = ?`,
        input.rejectionReason ?? null,
        input.id,
      ),
    );
  }

  if (effects.assignWaitlistRank) {
    // 補欠 0 件のとき MAX が NULL を返して順位が NULL になるのを防ぐ
    statements.push(
      guarded(
        `UPDATE juku_applications
            SET waitlist_rank =
              COALESCE((SELECT MAX(waitlist_rank) FROM juku_applications WHERE cohort = ?), 0) + 1
          WHERE id = ?`,
        input.cohort,
        input.id,
      ),
    );
  }

  if (effects.clearWaitlistRank) {
    statements.push(
      guarded(`UPDATE juku_applications SET waitlist_rank = NULL WHERE id = ?`, input.id),
    );
    if (input.currentWaitlistRank !== null) {
      // 後続の詰めは負数退避の 2 段。SQLite の行更新順によっては
      // rank-1 が既存順位と一時的に衝突し、部分 UNIQUE で遷移全体が落ちる
      statements.push(
        guarded(
          `UPDATE juku_applications
              SET waitlist_rank = -waitlist_rank
            WHERE cohort = ? AND waitlist_rank > ?`,
          input.cohort,
          input.currentWaitlistRank,
        ),
      );
      // 順位が動いた行も rev を進める。据え置くと、詰めの前に読んだ古い rev で
      // その行を書けてしまい、順位変更が楽観制御をすり抜ける。行ごとに違う値が
      // 要るので SQL 内で採番する (rev は不透明な TEXT で UUID 形式である必要はない)
      statements.push(
        guarded(
          `UPDATE juku_applications
              SET waitlist_rank = -waitlist_rank - 1,
                  rev = lower(hex(randomblob(16))),
                  updated_at = ?
            WHERE cohort = ? AND waitlist_rank < 0`,
          now,
          input.cohort,
        ),
      );
    }
  }

  // 履歴。INSERT には WHERE を付けられないので SELECT ... WHERE EXISTS で条件化する
  statements.push(
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, ?, 'status', ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?)`,
      )
      .bind(
        crypto.randomUUID(),
        input.id,
        input.detail ?? null,
        input.actorStaffId,
        input.actorName,
        input.reason ?? null,
        now,
        input.id,
        newRev,
      ),
  );

  // tag_preexisted は同文内で EXISTS から原子的に確定する。別クエリで調べてから
  // 書くと、その間の付与を取り違えて定常状態への再付与を未完了と誤認する
  let tagEffectIndex = -1;
  if (input.tagEffect) {
    tagEffectIndex = statements.length;
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO juku_tag_effect_pending
             (friend_id, tag_id, tag_preexisted, created_at)
           SELECT ?, ?,
                  EXISTS (SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?), ?
            WHERE EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?)`,
        )
        .bind(
          input.tagEffect.friendId,
          input.tagEffect.tagId,
          input.tagEffect.friendId,
          input.tagEffect.tagId,
          now,
          input.id,
          newRev,
        ),
    );
  }

  const results = await db.batch(statements);
  return {
    applied: (results[0]?.meta?.changes ?? 0) > 0,
    tagPendingClaimed:
      tagEffectIndex >= 0 && (results[tagEffectIndex]?.meta?.changes ?? 0) > 0,
  };
}

export interface JukuApplicationWithAnswers extends JukuApplicationRow {
  /** form_submissions.data の JSON 文字列 (回答全文) */
  answers: string;
}

/**
 * 応募 + 回答全文。補欠化ガードが見る `waitlist_opt` は回答側にあるので、
 * 遷移の判定には常にこちらを使う。
 */
export async function getJukuApplicationWithAnswers(
  db: D1Database,
  id: string,
): Promise<JukuApplicationWithAnswers | null> {
  return db
    .prepare(
      `SELECT a.*, fs.data AS answers
         FROM juku_applications a
         JOIN form_submissions fs ON fs.id = a.form_submission_id
        WHERE a.id = ?`,
    )
    .bind(id)
    .first<JukuApplicationWithAnswers>();
}

// =============================================================================
// 一覧集約 (実装要件定義書 §4.1 / screens §1-2 の 15 列)
// =============================================================================

export interface JukuApplicationListRow extends JukuApplicationWithAnswers {
  /** 応募日時。form_submissions の作成時刻が「いつ送信されたか」の正 */
  submitted_at: string;
  friend_display_name: string | null;
  friend_line_user_id: string | null;
  friend_is_following: number | null;
  /** 'caution,priority' 形式。friend 未紐づけなら NULL */
  flag_kinds: string | null;
  /** [{type, result, createdAt}] の JSON。行が無ければ '[]' */
  notifications_json: string | null;
  diagnosis_id: string | null;
  diagnosis_taken_at: string | null;
  diagnosis_payload: string | null;
  diagnosis_link_kind: string | null;
  /** 過去分を含む受診回数 */
  diagnosis_total: number;
}

/**
 * 選考ボードの母集団。期 (+ 任意で募集ラウンド) 単位で 1 本の集約にする
 * (判断 #10: ページングなし・数百件規模)。
 *
 * 重複(旧) の除外・回答由来のフィルタ (特記・希望クラス等) は呼び出し側が
 * 適用する。SQL に 9 フィルタを畳み込むと WHERE が読めなくなるうえ、
 * 「全体の件数」と「絞り込み後の件数」の 2 つの分母 (screens §1-3) を
 * 1 本のクエリでは同時に出せないため。
 *
 * 最新診断は部分 UNIQUE (application_id) WHERE superseded=0 に守られるので
 * LEFT JOIN で 1 行に収まる。通知は 1 応募に最大 4 種あるため JSON 集約する。
 */
export async function listJukuApplications(
  db: D1Database,
  input: { cohort?: string; round?: number | null; id?: string },
): Promise<JukuApplicationListRow[]> {
  const conditions: string[] = [];
  const binds: unknown[] = [];
  // 詳細パネルは 1 行だけを同じ射影で引く (期の全件を読んで 1 件を拾わない)
  if (input.id) {
    conditions.push('a.id = ?');
    binds.push(input.id);
  }
  if (input.cohort) {
    conditions.push('a.cohort = ?');
    binds.push(input.cohort);
  }
  if (input.round != null) {
    conditions.push('a.round = ?');
    binds.push(input.round);
  }
  if (conditions.length === 0) throw new Error('listJukuApplications requires cohort or id');

  const result = await db
    .prepare(
      `SELECT
         a.*,
         fs.data AS answers,
         fs.created_at AS submitted_at,
         f.display_name AS friend_display_name,
         f.line_user_id AS friend_line_user_id,
         f.is_following AS friend_is_following,
         (SELECT GROUP_CONCAT(kind) FROM friend_selection_flags
           WHERE friend_id = a.friend_id) AS flag_kinds,
         (SELECT json_group_array(
                   json_object('type', n.type, 'result', n.result, 'createdAt', n.created_at))
            FROM juku_notifications n WHERE n.application_id = a.id) AS notifications_json,
         d.id AS diagnosis_id,
         d.taken_at AS diagnosis_taken_at,
         d.payload AS diagnosis_payload,
         d.link_kind AS diagnosis_link_kind,
         (SELECT COUNT(*) FROM juku_diagnosis_results
           WHERE application_id = a.id) AS diagnosis_total
       FROM juku_applications a
       JOIN form_submissions fs ON fs.id = a.form_submission_id
       LEFT JOIN friends f ON f.id = a.friend_id
       LEFT JOIN juku_diagnosis_results d
              ON d.application_id = a.id AND d.superseded = 0
      WHERE ${conditions.join(' AND ')}
      ORDER BY fs.created_at DESC, a.id DESC`,
    )
    .bind(...binds)
    .all<JukuApplicationListRow>();
  return result.results;
}

export interface JukuActivityLogRow {
  id: string;
  application_id: string;
  kind: string;
  detail: string | null;
  actor_staff_id: string | null;
  actor_name: string | null;
  reason: string | null;
  created_at: string;
}

export async function listJukuActivityLog(
  db: D1Database,
  applicationId: string,
): Promise<JukuActivityLogRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM juku_activity_log
        WHERE application_id = ?
        ORDER BY created_at DESC, id DESC`,
    )
    .bind(applicationId)
    .all<JukuActivityLogRow>();
  return result.results;
}

export interface JukuNotificationRow {
  id: string;
  application_id: string;
  type: string;
  result: string;
  run_id: string | null;
  template_id: string | null;
  sent_friend_id: string | null;
  sent_line_user_id: string | null;
  rendered_content: string | null;
  rendered_message_type: string | null;
  actor_staff_id: string | null;
  actor_name: string | null;
  application_status_at_send: string | null;
  failure_reason: string | null;
  alt_contact_at: string | null;
  messages_log_id: string | null;
  rev: string;
  created_at: string;
  updated_at: string;
}

export async function listJukuNotificationsForApplication(
  db: D1Database,
  applicationId: string,
): Promise<JukuNotificationRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM juku_notifications WHERE application_id = ? ORDER BY created_at ASC`,
    )
    .bind(applicationId)
    .all<JukuNotificationRow>();
  return result.results;
}

export interface JukuDiagnosisRow {
  id: string;
  external_id: string;
  line_user_id: string | null;
  application_id: string | null;
  taken_at: string | null;
  payload: string | null;
  received_at: string;
  link_kind: string | null;
  superseded: number;
  archived: number;
  created_at: string;
  // ─── 封筒メタデータ 7 項目 (056・決済実装要件定義書 §11-6) ───
  cohort: string | null;
  schema_version: number | null;
  engine_version: string | null;
  dataset_version: string | null;
  respondent_display_name: string | null;
  child_gender: string | null;
  result_url: string | null;
  /** 封筒が主張する応募 ID。突合不成立でも原文を残す (§11-2) */
  envelope_application_id: string | null;
  // ─── C6a: 結果 URL の本人送信 (§11-6) ───
  result_url_send_state: 'sending' | 'sent' | 'failed' | null;
  result_url_sent_at: string | null;
  result_url_send_attempts: number;
  result_url_claimed_at: string | null;
  /** 未突合事由・内容差分・lineUserId 不一致 (生文字列・CAS 解消) */
  integrity_error: string | null;
}

/** 応募に紐づく診断結果 (最新 + 過去分)。M2 の取り込み経路は未開通なので通常は空 */
export async function listJukuDiagnosisForApplication(
  db: D1Database,
  applicationId: string,
): Promise<JukuDiagnosisRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM juku_diagnosis_results
        WHERE application_id = ?
        ORDER BY superseded ASC, taken_at DESC`,
    )
    .bind(applicationId)
    .all<JukuDiagnosisRow>();
  return result.results;
}

// =============================================================================
// 書き込み (PATCH・紐づけ・重複解除)。すべて expectedRev の CAS + 履歴を単一
// バッチで書く。条件化規則は applyJukuTransition と同じ (§4.2)
// =============================================================================

/** 履歴 1 件分。付随して書く行を呼び出し側が組み立てる */
export interface JukuActivityLogInput {
  kind:
    | 'status'
    | 'seat'
    | 'rank'
    | 'memo'
    | 'flag'
    | 'link'
    | 'duplicate_clear'
    | 'intake_retry'
    | 'notification';
  detail?: string | null;
  reason?: string | null;
}

export interface JukuActorInput {
  actorStaffId: string | null;
  actorName: string | null;
}

/**
 * 履歴 INSERT を「先頭の CAS が刻んだ rev」に連動させる。INSERT に WHERE は
 * 書けないので SELECT ... WHERE EXISTS で条件化する (§4.2)。
 */
function guardedLogStatement(
  db: D1Database,
  input: {
    applicationId: string;
    newRev: string;
    now: string;
    log: JukuActivityLogInput;
    actor: JukuActorInput;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO juku_activity_log
         (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.applicationId,
      input.log.kind,
      input.log.detail ?? null,
      input.actor.actorStaffId,
      input.actor.actorName,
      input.log.reason ?? null,
      input.now,
      input.applicationId,
      input.newRev,
    );
}

export interface PatchJukuApplicationInput {
  id: string;
  expectedRev: string;
  /** 期。順位の詰めスコープ (部分 UNIQUE (cohort, waitlist_rank) と同じ単位) */
  cohort: string;
  /** 指定されたキーだけを書き換える (undefined = 変更しない) */
  note?: string | null;
  classCode?: string | null;
  rejectionReason?: string | null;
  /** 補欠順位の移動。from は現在値、to は詰め直し後の目標順位 */
  rankMove?: { from: number; to: number } | null;
  actor: JukuActorInput;
  logs: JukuActivityLogInput[];
}

/**
 * 応募の部分更新。先頭の CAS に単純列をまとめ、順位の詰め直しと履歴を
 * 同じバッチに連ねる。先頭が楽観条件で弾かれれば newRev はどこにも存在せず、
 * 後続はすべて 0 行になる。
 *
 * 順位の移動は負数退避の 2 段 UPDATE で行う。SQLite の行更新順によっては
 * ±1 した順位が既存順位と一時的に衝突し、部分 UNIQUE でバッチ全体が落ちる。
 */
export async function patchJukuApplication(
  db: D1Database,
  input: PatchJukuApplicationInput,
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();

  const assignments: string[] = ['rev = ?', 'updated_at = ?'];
  const binds: unknown[] = [newRev, now];
  if (input.note !== undefined) {
    assignments.push('note = ?');
    binds.push(input.note);
  }
  if (input.classCode !== undefined) {
    assignments.push('class_code = ?');
    binds.push(input.classCode);
  }
  if (input.rejectionReason !== undefined) {
    assignments.push('rejection_reason = ?');
    binds.push(input.rejectionReason);
  }
  // 移動元の順位を先に空ける。目標順位が詰め直しの結果と衝突しないようにする
  if (input.rankMove) {
    assignments.push('waitlist_rank = NULL');
  }

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_applications SET ${assignments.join(', ')} WHERE id = ? AND rev = ?`,
      )
      .bind(...binds, input.id, input.expectedRev),
  ];

  const guarded = (sql: string, ...args: unknown[]): D1PreparedStatement =>
    db
      .prepare(`${sql} AND (EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?))`)
      .bind(...args, input.id, newRev);

  if (input.rankMove) {
    const { from, to } = input.rankMove;
    if (to !== from) {
      // 上へ動かすなら間の順位は +1、下へ動かすなら -1
      const [lo, hi, delta] = to < from ? [to, from - 1, 1] : [from + 1, to, -1];
      statements.push(
        guarded(
          `UPDATE juku_applications SET waitlist_rank = -waitlist_rank
            WHERE cohort = ? AND waitlist_rank BETWEEN ? AND ?`,
          input.cohort,
          lo,
          hi,
        ),
      );
      // 順位が動いた行も rev を進める (据え置くと、詰めの前に読んだ古い rev で
      // その行を書けてしまう)。行ごとに違う値が要るので SQL 内で採番する
      statements.push(
        guarded(
          `UPDATE juku_applications
              SET waitlist_rank = -waitlist_rank + ?,
                  rev = lower(hex(randomblob(16))),
                  updated_at = ?
            WHERE cohort = ? AND waitlist_rank < 0`,
          delta,
          now,
          input.cohort,
        ),
      );
    }
    statements.push(
      guarded(`UPDATE juku_applications SET waitlist_rank = ? WHERE id = ?`, to, input.id),
    );
  }

  for (const log of input.logs) {
    statements.push(
      guardedLogStatement(db, {
        applicationId: input.id,
        newRev,
        now,
        log,
        actor: input.actor,
      }),
    );
  }

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

// ─── 受講資格喪失の裁定 (決済実装要件定義書 §10-2) ─────────────────────────────

export interface JukuEntitlementAdjudicationInput {
  applicationId: string;
  expectedRev: string;
  action: 'revoke' | 'restore';
  reason: string;
  actor: JukuActorInput;
}

/**
 * 受講資格の剥奪 / 回復。列の書き換えと台帳 INSERT を同一バッチに載せる
 * (§4.2 の履歴と同じ原則 — 状態だけ変わって記録が残らない / その逆を作らない)。
 *
 * rev の CAS に加えて **現在の状態そのもの**も条件に入れる: 二重 revoke が
 * 通ると最初の裁定時刻と理由が上書きされ、台帳と列が食い違う。
 */
export async function adjudicateJukuEntitlement(
  db: D1Database,
  input: JukuEntitlementAdjudicationInput,
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();
  const revoking = input.action === 'revoke';

  const results = await db.batch([
    db
      .prepare(
        `UPDATE juku_applications
            SET entitlement_revoked_at = ?, entitlement_revoked_reason = ?, rev = ?, updated_at = ?
          WHERE id = ? AND rev = ?
            AND entitlement_revoked_at IS ${revoking ? 'NULL' : 'NOT NULL'}`,
      )
      .bind(
        revoking ? now : null,
        revoking ? input.reason : null,
        newRev,
        now,
        input.applicationId,
        input.expectedRev,
      ),
    db
      .prepare(
        `INSERT INTO juku_entitlement_adjudications
           (id, application_id, action, reason, actor_staff_id, actor_name, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?)`,
      )
      .bind(
        crypto.randomUUID(),
        input.applicationId,
        input.action,
        input.reason,
        input.actor.actorStaffId,
        input.actor.actorName,
        now,
        input.applicationId,
        newRev,
      ),
  ]);

  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/** 期内の補欠順位の最大値。直接入力のクランプに使う */
export async function getJukuMaxWaitlistRank(
  db: D1Database,
  cohort: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(waitlist_rank), 0) AS max_rank
         FROM juku_applications WHERE cohort = ?`,
    )
    .bind(cohort)
    .first<{ max_rank: number }>();
  return row?.max_rank ?? 0;
}

/**
 * 友だちの紐づけ / 解除。friend_id と rev を単一 CAS で書き、履歴を連ねる。
 * 重複マークの再構成は呼び出し側 (routes) が juku-intake の再構成関数で行う
 * — 判定規則を 2 か所に持たないため。
 */
export async function setJukuApplicationFriend(
  db: D1Database,
  input: {
    id: string;
    expectedRev: string;
    friendId: string | null;
    actor: JukuActorInput;
    log: JukuActivityLogInput;
  },
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();

  // 解除では自応募の重複マークも同時に落とす。友だちが外れた応募はどの群にも
  // 属さないので、再構成 (残った群が対象) では書き換えられず古いマークが残る
  const clearMarks = input.friendId === null
    ? ', duplicate_of = NULL, duplicate_kind = NULL'
    : '';

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_applications
            SET friend_id = ?, rev = ?, updated_at = ?${clearMarks}
          WHERE id = ? AND rev = ?`,
      )
      .bind(input.friendId, newRev, now, input.id, input.expectedRev),
    guardedLogStatement(db, {
      applicationId: input.id,
      newRev,
      now,
      log: input.log,
      actor: input.actor,
    }),
  ];

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/**
 * 重複扱いの手動解除。duplicate_cleared=1 にした応募は再構成の対象から外れる
 * ので (getJukuApplicationsForFriendInRound の WHERE)、マーク自体も落とす。
 */
export async function clearJukuDuplicate(
  db: D1Database,
  input: {
    id: string;
    expectedRev: string;
    actor: JukuActorInput;
    reason?: string | null;
  },
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_applications
            SET duplicate_cleared = 1, duplicate_of = NULL, duplicate_kind = NULL,
                rev = ?, updated_at = ?
          WHERE id = ? AND rev = ?`,
      )
      .bind(newRev, now, input.id, input.expectedRev),
    guardedLogStatement(db, {
      applicationId: input.id,
      newRev,
      now,
      log: { kind: 'duplicate_clear', reason: input.reason ?? null },
      actor: input.actor,
    }),
  ];

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/**
 * 受付確認の手動解消 (confirmation_status='sending' の解消)。
 * expectedRev の CAS に加えて 'sending' であることを条件にする。
 */
export async function resolveJukuConfirmationManually(
  db: D1Database,
  input: {
    id: string;
    expectedRev: string;
    result: 'sent' | 'failed';
    actor: JukuActorInput;
  },
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_applications
            SET confirmation_status = ?, rev = ?, updated_at = ?
          WHERE id = ? AND rev = ? AND confirmation_status = 'sending'`,
      )
      .bind(input.result, newRev, now, input.id, input.expectedRev),
    guardedLogStatement(db, {
      applicationId: input.id,
      newRev,
      now,
      log: {
        kind: 'intake_retry',
        detail: JSON.stringify({ confirmationStatus: input.result, manual: true }),
      },
      actor: input.actor,
    }),
  ];

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/** 未紐づけ応募の紐づけ候補。応募と同一 OA の friends だけを対象にする (§4.1) */
export async function searchJukuFriendCandidates(
  db: D1Database,
  input: { lineAccountId: string; query: string; limit?: number },
): Promise<Friend[]> {
  const like = `%${input.query}%`;
  const result = await db
    .prepare(
      `SELECT * FROM friends
        WHERE line_account_id = ?
          AND (display_name LIKE ? OR line_user_id = ?)
        ORDER BY is_following DESC, created_at DESC
        LIMIT ?`,
    )
    .bind(input.lineAccountId, like, input.query, input.limit ?? 30)
    .all<Friend>();
  return result.results;
}

// =============================================================================
// 整合エラー (§4.4 GET /api/juku/integrity)
// =============================================================================

/** 応募レコードが作られなかった受付済み回答 (orphan) */
export interface JukuOrphanSubmissionRow {
  id: string;
  form_id: string;
  data: string;
  created_at: string;
  cohort: string;
  round: number;
}

/**
 * juku フォームの form_submissions のうち juku_applications に対応行が無いもの。
 * 応募が作られていないので一覧には現れず、この anti join でしか検知できない。
 */
export async function listJukuOrphanSubmissions(
  db: D1Database,
  cohort: string,
): Promise<JukuOrphanSubmissionRow[]> {
  const result = await db
    .prepare(
      `SELECT fs.id, fs.form_id, fs.data, fs.created_at, s.cohort, s.round
         FROM form_submissions fs
         JOIN juku_form_settings s ON s.form_id = fs.form_id
        WHERE s.cohort = ?
          AND NOT EXISTS (
            SELECT 1 FROM juku_applications a WHERE a.form_submission_id = fs.id)
        ORDER BY fs.created_at DESC`,
    )
    .bind(cohort)
    .all<JukuOrphanSubmissionRow>();
  return result.results;
}


/** 受講資格の裁定記録 1 件 (§10-2 の専用台帳。運用画面 §12-3 が読む) */
export interface JukuEntitlementAdjudicationRow {
  id: string;
  application_id: string;
  action: 'revoke' | 'restore';
  reason: string;
  actor_staff_id: string | null;
  actor_name: string | null;
  created_at: string;
}

/**
 * 裁定履歴。`applicationId` 指定で 1 応募分、省略時は cohort 全体を新しい順に。
 * 応募の氏名は持たない（台帳は裁定の事実だけを持ち、表示側が応募と突き合わせる）。
 */
export async function listJukuEntitlementAdjudications(
  db: D1Database,
  input: { applicationId?: string; cohort?: string; limit?: number } = {},
): Promise<JukuEntitlementAdjudicationRow[]> {
  const conditions: string[] = [];
  const binds: unknown[] = [];
  if (input.applicationId) {
    conditions.push('j.application_id = ?');
    binds.push(input.applicationId);
  }
  if (input.cohort) {
    conditions.push('a.cohort = ?');
    binds.push(input.cohort);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await db
    .prepare(
      `SELECT j.id, j.application_id, j.action, j.reason, j.actor_staff_id, j.actor_name,
              j.created_at
         FROM juku_entitlement_adjudications j
         JOIN juku_applications a ON a.id = j.application_id
         ${where}
        ORDER BY j.created_at DESC
        LIMIT ?`,
    )
    .bind(...binds, input.limit ?? 200)
    .all<JukuEntitlementAdjudicationRow>();
  return result.results ?? [];
}
