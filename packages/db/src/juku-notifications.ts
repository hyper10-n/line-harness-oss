import { jstNow } from './utils.js';
import type { JukuNotificationRow } from './juku-applications.js';
// =============================================================================
// 志望校選び塾 — 当落通知 (実装要件定義書 §2.1 / §4.3)
//
// 一回性と排他はすべて DB の制約で担保する:
//   - UNIQUE(application_id, type)  … 1 応募者 × 1 種別は 1 回まで
//   - 部分 UNIQUE (cohort, type) WHERE status='running' … 同時実行は 1 run
// 「存在確認 → INSERT」の 2 手は競合するので採らない。INSERT 自体を claim と
// し、0 行 = 他が先に取った、として扱う。
// =============================================================================

export type JukuNotificationTypeCode = 'accepted' | 'rejected' | 'waitlisted' | 'promoted';

/** 宛先単位の確定状態。この 3 つのどれかになった宛先は run の消化済み */
export const JUKU_SETTLED_NOTIFICATION_RESULTS = ['success', 'failed', 'alt_contact'] as const;

export interface JukuNotificationRunRow {
  id: string;
  cohort: string;
  round: number;
  type: JukuNotificationTypeCode;
  status: 'running' | 'done' | 'failed';
  variable_values: string | null;
  expected_targets: string;
  actor_staff_id: string | null;
  actor_name: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface JukuNotificationTestRow {
  id: string;
  cohort: string;
  round: number;
  type: JukuNotificationTypeCode;
  template_id: string | null;
  template_content_hash: string;
  variables_hash: string;
  targets_hash: string;
  tested_at: string;
  actor_staff_id: string | null;
}

/**
 * 宛先スナップショット。テスト時・run 作成時に保存し、claim の一致条件になる。
 * 1 項目でも現在値と食い違えば claim が 0 行になり、テスト済みと異なる宛先・
 * 内容への送信が起きない (§2.1 runs 行のフェンス)。
 */
export interface JukuNotificationTargetSnapshot {
  applicationId: string;
  friendId: string;
  lineUserId: string;
  status: string;
  classCode: string | null;
}

// ─── run (実行単位) ──────────────────────────────────────────────────────────

export async function getActiveJukuNotificationRun(
  db: D1Database,
  cohort: string,
  type: JukuNotificationTypeCode,
): Promise<JukuNotificationRunRow | null> {
  return db
    .prepare(
      `SELECT * FROM juku_notification_runs
        WHERE cohort = ? AND type = ? AND status = 'running'`,
    )
    .bind(cohort, type)
    .first<JukuNotificationRunRow>();
}

/** 期内の未解消 run。summary が完了評価 (done/failed 確定) をかける対象 */
export async function listActiveJukuNotificationRuns(
  db: D1Database,
  cohort: string,
): Promise<JukuNotificationRunRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM juku_notification_runs
        WHERE cohort = ? AND status = 'running' ORDER BY started_at ASC`,
    )
    .bind(cohort)
    .all<JukuNotificationRunRow>();
  return result.results;
}

export async function getJukuNotificationRunById(
  db: D1Database,
  id: string,
): Promise<JukuNotificationRunRow | null> {
  return db
    .prepare(`SELECT * FROM juku_notification_runs WHERE id = ?`)
    .bind(id)
    .first<JukuNotificationRunRow>();
}

export type ClaimJukuNotificationRunResult =
  | { ok: true; run: JukuNotificationRunRow }
  /** 同一 期 × 種別 の run が running のまま残っている (並走を作らない) */
  | { ok: false; reason: 'running'; run: JukuNotificationRunRow | null };

/**
 * run の claim。部分 UNIQUE (cohort, type) WHERE status='running' があるので
 * INSERT 自体が原子的な排他になる。競合は UNIQUE 違反として捕まえ、409 の
 * 根拠になる running な run を読み直して返す。
 *
 * 排他の単位はラウンドを含まない (index が (cohort, type))。第2次の送信は
 * 第1次の run が未解消の間は始められない — 意図した仕様 (§2.1)。
 */
export async function claimJukuNotificationRun(
  db: D1Database,
  input: {
    cohort: string;
    round: number;
    type: JukuNotificationTypeCode;
    variableValues: string | null;
    expectedTargets: JukuNotificationTargetSnapshot[];
    actorStaffId: string | null;
    actorName: string | null;
  },
): Promise<ClaimJukuNotificationRunResult> {
  const id = crypto.randomUUID();
  try {
    await db
      .prepare(
        `INSERT INTO juku_notification_runs
           (id, cohort, round, type, status, variable_values, expected_targets,
            actor_staff_id, actor_name, started_at)
         VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.cohort,
        input.round,
        input.type,
        input.variableValues,
        JSON.stringify(input.expectedTargets),
        input.actorStaffId,
        input.actorName,
        jstNow(),
      )
      .run();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return {
      ok: false,
      reason: 'running',
      run: await getActiveJukuNotificationRun(db, input.cohort, input.type),
    };
  }
  return { ok: true, run: (await getJukuNotificationRunById(db, id))! };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

export function parseExpectedTargets(run: JukuNotificationRunRow): JukuNotificationTargetSnapshot[] {
  try {
    const parsed = JSON.parse(run.expected_targets) as unknown;
    return Array.isArray(parsed) ? (parsed as JukuNotificationTargetSnapshot[]) : [];
  } catch {
    return [];
  }
}

/** run 配下の宛先行。完了評価と結果パネルが読む */
export async function listJukuNotificationsByRun(
  db: D1Database,
  runId: string,
): Promise<JukuNotificationRow[]> {
  const result = await db
    .prepare(`SELECT * FROM juku_notifications WHERE run_id = ? ORDER BY created_at ASC`)
    .bind(runId)
    .all<JukuNotificationRow>();
  return result.results;
}

/**
 * run の確定。running のときだけ書く (二重確定・close との競合で 0 行)。
 */
export async function finalizeJukuNotificationRun(
  db: D1Database,
  runId: string,
  status: 'done' | 'failed',
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE juku_notification_runs
          SET status = ?, finished_at = ?
        WHERE id = ? AND status = 'running'`,
    )
    .bind(status, jstNow(), runId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export type CloseJukuNotificationRunResult =
  | { ok: true }
  /** 未確定 (sending・unknown) の宛先が残っている。先にそちらを解消する */
  | { ok: false; reason: 'unresolved_targets'; unresolved: JukuNotificationRow[] }
  | { ok: false; reason: 'not_running' };

/**
 * クラッシュした run の手動クローズ (§2.1)。
 *
 * 未確定の宛先行が 1 件も無いことを **UPDATE の条件に入れる**。件数確認と
 * UPDATE を 2 手に分けると、その間に生き残った invocation が新しい宛先を
 * claim して、未確定を残したまま run が閉じてしまう。
 *
 * 宛先行が作られていない expected_targets は「未着手」= 消化されていないので、
 * close 後の次回 send で自然に対象へ戻る。close 後は status='running' の条件で
 * 旧 invocation の新規 claim も 0 行になる。
 */
export async function closeJukuNotificationRun(
  db: D1Database,
  runId: string,
): Promise<CloseJukuNotificationRunResult> {
  const result = await db
    .prepare(
      `UPDATE juku_notification_runs
          SET status = 'failed', finished_at = ?
        WHERE id = ? AND status = 'running'
          AND NOT EXISTS (
            SELECT 1 FROM juku_notifications
             WHERE run_id = ? AND result IN ('sending', 'unknown'))`,
    )
    .bind(jstNow(), runId, runId)
    .run();
  if ((result.meta?.changes ?? 0) > 0) return { ok: true };

  // 0 行の理由を切り分けて返す (未確定が残っているのか、既に終了済みなのか)
  const unresolved = (await listJukuNotificationsByRun(db, runId)).filter(
    (row) => row.result === 'sending' || row.result === 'unknown',
  );
  return unresolved.length > 0
    ? { ok: false, reason: 'unresolved_targets', unresolved }
    : { ok: false, reason: 'not_running' };
}

// ─── 宛先行 (claim → push → 確定) ─────────────────────────────────────────────

export interface ClaimJukuNotificationTargetInput {
  runId: string;
  type: JukuNotificationTypeCode;
  /** 送る相手。宛先の中身は run の expected_targets が正で、呼び出し側は指定しない */
  applicationId: string;
  templateId: string | null;
  /** 展開済み本文。テンプレートが後から編集されても復元できるよう claim 時に固定する */
  renderedContent: string;
  renderedMessageType: 'text' | 'flex';
  actorStaffId: string | null;
  actorName: string | null;
}

/**
 * claim / 再確認の一致条件。run 行の expected_targets(JSON) を SQL 内で開いて
 * 現在値と突き合わせる。呼び出し側が渡すスナップショットを信用しないのが要点で、
 * 「テスト時に保存した宛先」以外へは構造的に送れない。
 *
 * class_code は `IS` で比較する。落選・補欠の宛先は NULL なので `=` だと常に
 * NULL 判定になり、全員が無言で claim 失敗する。
 */
const EXPECTED_TARGET_MATCH = `
      JOIN json_each(r.expected_targets) t
        ON json_extract(t.value, '$.applicationId') = a.id
      JOIN friends f ON f.id = a.friend_id
     WHERE r.status = 'running'
       AND a.status = json_extract(t.value, '$.status')
       AND a.class_code IS json_extract(t.value, '$.classCode')
       AND a.friend_id = json_extract(t.value, '$.friendId')
       AND f.line_user_id = json_extract(t.value, '$.lineUserId')
       AND f.is_following = 1
       AND a.duplicate_kind IS NULL`;

/**
 * 宛先行の排他確保 (§4.3)。
 *
 * `INSERT OR IGNORE ... SELECT ... WHERE` の 1 文で
 *   ① 自 run が依然 running (close 後・旧 invocation のフェンス)
 *   ② その応募が run の expected_targets に載っていて、現在値が保存値と完全一致
 *   ③ UNIQUE(application_id, type) 未消化
 * をまとめて条件にする。どれか 1 つでも崩れれば changes=0 = claim 失敗で、
 * push には進まない。expected_targets に無い応募は json_each の JOIN が
 * 空になるので、呼び出し側が何を渡しても claim できない。
 */
export async function claimJukuNotificationTarget(
  db: D1Database,
  input: ClaimJukuNotificationTargetInput,
): Promise<JukuNotificationRow | null> {
  const id = crypto.randomUUID();
  const now = jstNow();

  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO juku_notifications
         (id, application_id, type, result, run_id, template_id,
          sent_friend_id, sent_line_user_id, rendered_content, rendered_message_type,
          actor_staff_id, actor_name, application_status_at_send, rev, created_at, updated_at)
       SELECT ?, a.id, ?, 'sending', r.id, ?,
              json_extract(t.value, '$.friendId'), json_extract(t.value, '$.lineUserId'),
              ?, ?, ?, ?, json_extract(t.value, '$.status'), ?, ?, ?
         FROM juku_notification_runs r
         JOIN juku_applications a ON a.id = ?
         ${EXPECTED_TARGET_MATCH}
          AND r.id = ?`,
    )
    .bind(
      id,
      input.type,
      input.templateId,
      input.renderedContent,
      input.renderedMessageType,
      input.actorStaffId,
      input.actorName,
      crypto.randomUUID(),
      now,
      now,
      input.applicationId,
      input.runId,
    )
    .run();

  if ((result.meta?.changes ?? 0) === 0) return null;
  return db
    .prepare(`SELECT * FROM juku_notifications WHERE id = ?`)
    .bind(id)
    .first<JukuNotificationRow>();
}

/**
 * push 直前の再確認。claim から push までの間に run が close された・応募の
 * 状態が変わった場合に、停止していた旧 invocation をここで止める。
 * 一致条件は claim と同一 (run の expected_targets が正)。
 *
 * これでも「再確認を通過した直後に無期限停止し、resolve の後に復活する」窓は
 * 残る (外部 push は取消不能)。残余リスクの受容は decision log の裁定事項。
 */
export async function isJukuNotificationSendable(
  db: D1Database,
  input: { notificationId: string; runId: string },
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
         FROM juku_notifications n
         JOIN juku_notification_runs r ON r.id = n.run_id
         JOIN juku_applications a ON a.id = n.application_id
         ${EXPECTED_TARGET_MATCH}
          AND n.id = ? AND n.result = 'sending' AND n.run_id = ?`,
    )
    .bind(input.notificationId, input.runId)
    .first<{ ok: number }>();
  return Boolean(row);
}

/**
 * 席を占有する状態 (spec §7.4.2)。受講確定も席を持ち続けるので含む。
 *
 * 定員超過の判定は選考ボード (TS の充足数) と宛先ループ (この SQL) の 2 か所
 * から出るので、状態の一覧はここ 1 つを両方が参照する。
 */
export const JUKU_SEAT_OCCUPYING_STATUSES = ['accepted', 'promoted', 'confirmed'] as const;

/** 定員超過の判定に数える応募か (重複(旧) は数から外す — screens §0-E) */
export function occupiesSeat(row: {
  status: string;
  class_code: string | null;
  duplicate_kind: string | null;
}): boolean {
  return (
    (JUKU_SEAT_OCCUPYING_STATUSES as readonly string[]).includes(row.status) &&
    row.class_code !== null &&
    row.duplicate_kind !== 'old'
  );
}

/**
 * 定員超過しているクラス (TS 版)。選考ボードの充足数と同じ規則を、既に読み込んだ
 * 行に対して適用する。SQL 版と同じ答えを返すことを db のテストで固定している。
 */
export function overCapacityClassesFrom(
  classes: Array<{ code: string; capacity: number }>,
  rows: Array<{ status: string; class_code: string | null; duplicate_kind: string | null }>,
): string[] {
  return classes
    .filter(
      (cls) =>
        rows.filter((row) => occupiesSeat(row) && row.class_code === cls.code).length >
        cls.capacity,
    )
    .map((cls) => cls.code)
    .sort();
}

/**
 * 定員超過しているクラス (SQL 版・spec §7.4.2)。
 *
 * 宛先ループが push のたびに引き直す。別タブでの配席操作は run の
 * expected_targets には現れない (自分の宛先は変わらないため) ので、
 * 超過はこの独立した問い合わせでしか検知できない。
 */
export async function listJukuOverCapacityClasses(
  db: D1Database,
  cohort: string,
): Promise<string[]> {
  const statuses = JUKU_SEAT_OCCUPYING_STATUSES.map(() => '?').join(', ');
  const result = await db
    .prepare(
      `SELECT c.code
         FROM juku_classes c
        WHERE c.cohort = ?
          AND (SELECT COUNT(*)
                 FROM juku_applications a
                WHERE a.cohort = c.cohort
                  AND a.class_code = c.code
                  AND a.status IN (${statuses})
                  AND (a.duplicate_kind IS NULL OR a.duplicate_kind != 'old')) > c.capacity
        ORDER BY c.code ASC`,
    )
    .bind(cohort, ...JUKU_SEAT_OCCUPYING_STATUSES)
    .all<{ code: string }>();
  return result.results.map((row) => row.code);
}

export interface ResolveJukuNotificationInput {
  id: string;
  result: 'success' | 'failed';
  failureReason?: string | null;
  /** success のときだけ書く messages_log 行 (個別トーク履歴に出す) */
  messagesLog?: {
    friendId: string;
    lineAccountId: string;
    messageType: string;
    content: string;
  } | null;
  /** 繰り上げ当選の 48h 期限。promoted の success のときだけ渡す */
  promotionDeadline?: { applicationId: string; deadline: string } | null;
}

/**
 * 宛先の結果確定 (§4.3)。単一バッチで原子化する。
 *
 * ①結果 UPDATE が刻む一意な rev を、②messages_log INSERT と ③promotion_deadline
 * UPDATE の条件に置く (§4.2 と同じ一意トークン条件化 + success 限定)。①が
 * failed を確定した場合は②③が 0 行になり、未送達の記録や 48h 期限の誤開始が
 * 起きない。①が 0 行 (手動 resolve 済み・競合) なら何も書かれない。
 */
export async function resolveJukuNotification(
  db: D1Database,
  input: ResolveJukuNotificationInput & { runId: string },
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();
  const messagesLogId = input.messagesLog && input.result === 'success' ? crypto.randomUUID() : null;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_notifications
            SET result = ?, failure_reason = ?, messages_log_id = ?, rev = ?, updated_at = ?
          WHERE id = ? AND result = 'sending' AND run_id = ?`,
      )
      .bind(
        input.result,
        input.failureReason ?? null,
        messagesLogId,
        newRev,
        now,
        input.id,
        input.runId,
      ),
  ];

  statements.push(
    ...successGuardedStatements(db, {
      notificationId: input.id,
      newRev,
      now,
      messagesLogId,
      messagesLog: input.messagesLog ?? null,
      promotionDeadline: input.promotionDeadline ?? null,
    }),
  );

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/**
 * 結果不明 (unknown) / 中断で残った sending の手動解消 (§4.3)。
 * 条件が `result IN ('unknown','sending')` である点だけが自動確定と違う。
 */
export async function resolveJukuNotificationManually(
  db: D1Database,
  input: ResolveJukuNotificationInput & { actorStaffId: string | null; actorName: string | null },
): Promise<{ applied: boolean }> {
  const now = jstNow();
  const newRev = crypto.randomUUID();
  const messagesLogId = input.messagesLog && input.result === 'success' ? crypto.randomUUID() : null;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE juku_notifications
            SET result = ?, failure_reason = ?, messages_log_id = ?, rev = ?, updated_at = ?
          WHERE id = ? AND result IN ('unknown', 'sending')`,
      )
      .bind(input.result, input.failureReason ?? null, messagesLogId, newRev, now, input.id),
    ...successGuardedStatements(db, {
      notificationId: input.id,
      newRev,
      now,
      messagesLogId,
      messagesLog: input.messagesLog ?? null,
      promotionDeadline: input.promotionDeadline ?? null,
    }),
    // 履歴。応募のタイムラインに「誰が結果を確定したか」を残す
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, n.application_id, 'notification', ?, ?, ?, NULL, ?
           FROM juku_notifications n
          WHERE n.id = ? AND n.rev = ?`,
      )
      .bind(
        crypto.randomUUID(),
        JSON.stringify({ manual: true, result: input.result }),
        input.actorStaffId,
        input.actorName,
        now,
        input.id,
        newRev,
      ),
  ];

  const results = await db.batch(statements);
  return { applied: (results[0]?.meta?.changes ?? 0) > 0 };
}

/**
 * 確定 UPDATE が刻んだ rev + success を条件にした後続文。①が failed を確定
 * した場合・競合で 0 行だった場合はいずれも書かれない。
 */
function successGuardedStatements(
  db: D1Database,
  input: {
    notificationId: string;
    newRev: string;
    now: string;
    messagesLogId: string | null;
    messagesLog: ResolveJukuNotificationInput['messagesLog'];
    promotionDeadline: ResolveJukuNotificationInput['promotionDeadline'];
  },
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];

  if (input.messagesLog && input.messagesLogId) {
    statements.push(
      db
        .prepare(
          `INSERT INTO messages_log
             (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id,
              delivery_type, source, line_account_id, created_at)
           SELECT ?, ?, 'outgoing', ?, ?, NULL, NULL, 'push', 'juku_notification', ?, ?
            WHERE EXISTS (
              SELECT 1 FROM juku_notifications
               WHERE id = ? AND rev = ? AND result = 'success')`,
        )
        .bind(
          input.messagesLogId,
          input.messagesLog.friendId,
          input.messagesLog.messageType,
          input.messagesLog.content,
          input.messagesLog.lineAccountId,
          input.now,
          input.notificationId,
          input.newRev,
        ),
    );
  }

  if (input.promotionDeadline) {
    statements.push(
      db
        .prepare(
          `UPDATE juku_applications
              SET promotion_deadline = ?, rev = ?, updated_at = ?
            WHERE id = ?
              AND EXISTS (
                SELECT 1 FROM juku_notifications
                 WHERE id = ? AND rev = ? AND result = 'success')`,
        )
        .bind(
          input.promotionDeadline.deadline,
          crypto.randomUUID(),
          input.now,
          input.promotionDeadline.applicationId,
          input.notificationId,
          input.newRev,
        ),
    );
  }

  return statements;
}

// ─── 代替連絡 (§4.1 POST /applications/:id/alt-contact) ───────────────────────

export type RecordJukuAltContactResult =
  | { ok: true }
  /** 既に送達済み (success) or 状態未確定 (sending・unknown) の行がある */
  | { ok: false; reason: 'already_recorded'; current: JukuNotificationRow }
  /** 通知行が無い応募で、種別の対象状態と現在の状態が食い違う */
  | { ok: false; reason: 'status_mismatch'; currentStatus: string }
  /** 応募側の楽観競合 (promoted の期限設定と同時に落ちる) */
  | { ok: false; reason: 'conflict' };

/**
 * 代替連絡の記録 (§4.1)。application ベースなのは、送信前除外 (ブロック・
 * 未紐づけ) の対象には通知行そのものが無いため。
 *
 * 行なし = INSERT / failed 行 = alt_contact へ UPDATE /
 * success・sending・unknown の行は 409 (既に送達済み or 状態未確定)。
 *
 * promoted では 48h 期限がこの記録時点から起算される (spec §7.4.1 T8) ので、
 * 応募の CAS を先頭に置いた単一バッチで原子化する。①が 0 行なら②も 0 行に
 * なり、「通知だけ消化済み」「期限だけ開始」のどちらの部分更新も起きない。
 */
export async function recordJukuAltContact(
  db: D1Database,
  input: {
    applicationId: string;
    type: JukuNotificationTypeCode;
    expectedRev: string;
    /** promoted のときだけ渡す。応募 CAS で期限を開始する */
    promotionDeadline: string | null;
    actorStaffId: string | null;
    actorName: string | null;
    /** 種別に対応する対象状態。新規記録はこの状態の応募にだけ許す */
    requiredStatus: string;
  },
): Promise<RecordJukuAltContactResult> {
  // 新規記録を先に試す。「行の有無を読んでから分岐」は読みと書きの間に送信が
  // 走ると壊れるので、経路の前提はすべて SQL の条件に載せ、UNIQUE 違反も
  // 「既に行がある」の合図として扱う (batch はトランザクションなので、違反で
  // 落ちたときは応募の CAS も巻き戻る)
  try {
    const inserted = await runAltContactBatch(db, input, { mode: 'insert' });
    if (inserted.appChanges > 0) return { ok: true };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }

  // 新規記録が通らなかった = 既存行がある / 状態が違う / rev がずれた のどれか。
  // 追記 (送信失敗の行を alt_contact へ) を試す。前提が崩れていれば 0 行になる
  const updated = await runAltContactBatch(db, input, { mode: 'update' });
  if (updated.appChanges > 0) return { ok: true };

  // どちらも通らなかった理由を読み直して切り分ける (書き込みは既に閉じている
  // ので、ここでの読みは説明のためだけ — 判定の正はすべて SQL 側にある)
  const current = await db
    .prepare(`SELECT * FROM juku_notifications WHERE application_id = ? AND type = ?`)
    .bind(input.applicationId, input.type)
    .first<JukuNotificationRow>();
  if (current && current.result !== 'failed') {
    return { ok: false, reason: 'already_recorded', current };
  }
  const application = await db
    .prepare(`SELECT rev, status FROM juku_applications WHERE id = ?`)
    .bind(input.applicationId)
    .first<{ rev: string; status: string }>();
  if (!application || application.rev !== input.expectedRev) {
    return { ok: false, reason: 'conflict' };
  }
  // rev は合っていて追記対象の行も無い = 種別の対象状態ではなかった
  return { ok: false, reason: 'status_mismatch', currentStatus: application.status };
}

/**
 * 代替連絡の単一バッチ。先頭の応募 CAS が刻む一意な rev を後続の条件に置く
 * (§4.2 と同じ規則)。新規記録の経路では CAS 自体に「種別の対象状態であること」
 * を条件として入れる — 後段の INSERT だけを条件化すると、状態が食い違う応募で
 * 「rev だけ進んで通知は書かれない」部分更新になる。
 */
async function runAltContactBatch(
  db: D1Database,
  input: {
    applicationId: string;
    type: JukuNotificationTypeCode;
    expectedRev: string;
    promotionDeadline: string | null;
    actorStaffId: string | null;
    actorName: string | null;
    requiredStatus: string;
  },
  options: { mode: 'insert' | 'update' },
): Promise<{ appChanges: number }> {
  const now = jstNow();
  const newAppRev = crypto.randomUUID();
  const guardExists = `EXISTS (SELECT 1 FROM juku_applications WHERE id = ? AND rev = ?)`;

  // 応募 CAS 自体に経路の前提を載せる。前提が崩れていれば先頭が 0 行になり、
  // 後続もすべて 0 行 = 「rev だけ進んで通知は書かれない」部分更新が起きない
  const appCas =
    options.mode === 'insert'
      ? db
          .prepare(
            `UPDATE juku_applications
                SET promotion_deadline = COALESCE(?, promotion_deadline), rev = ?, updated_at = ?
              WHERE id = ? AND rev = ? AND status = ?`,
          )
          .bind(
            input.promotionDeadline,
            newAppRev,
            now,
            input.applicationId,
            input.expectedRev,
            input.requiredStatus,
          )
      : db
          .prepare(
            `UPDATE juku_applications
                SET promotion_deadline = COALESCE(?, promotion_deadline), rev = ?, updated_at = ?
              WHERE id = ? AND rev = ?
                AND EXISTS (SELECT 1 FROM juku_notifications
                             WHERE application_id = ? AND type = ? AND result = 'failed')`,
          )
          .bind(
            input.promotionDeadline,
            newAppRev,
            now,
            input.applicationId,
            input.expectedRev,
            input.applicationId,
            input.type,
          );

  const statements: D1PreparedStatement[] = [appCas];

  if (options.mode === 'insert') {
    statements.push(
      db
        .prepare(
          `INSERT INTO juku_notifications
             (id, application_id, type, result, actor_staff_id, actor_name,
              application_status_at_send, alt_contact_at, rev, created_at, updated_at)
           SELECT ?, ?, ?, 'alt_contact', ?, ?, ?, ?, ?, ?, ?
            WHERE ${guardExists}`,
        )
        .bind(
          crypto.randomUUID(),
          input.applicationId,
          input.type,
          input.actorStaffId,
          input.actorName,
          input.requiredStatus,
          now,
          crypto.randomUUID(),
          now,
          now,
          input.applicationId,
          newAppRev,
        ),
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE juku_notifications
              SET result = 'alt_contact', alt_contact_at = ?, actor_staff_id = ?, actor_name = ?,
                  rev = ?, updated_at = ?
            WHERE application_id = ? AND type = ? AND result = 'failed' AND ${guardExists}`,
        )
        .bind(
          now,
          input.actorStaffId,
          input.actorName,
          crypto.randomUUID(),
          now,
          input.applicationId,
          input.type,
          input.applicationId,
          newAppRev,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         SELECT ?, ?, 'notification', ?, ?, ?, NULL, ?
          WHERE ${guardExists}`,
      )
      .bind(
        crypto.randomUUID(),
        input.applicationId,
        JSON.stringify({ altContact: true, type: input.type }),
        input.actorStaffId,
        input.actorName,
        now,
        input.applicationId,
        newAppRev,
      ),
  );

  // 先頭が経路の前提をすべて条件に持つので、後続の changes は見なくてよい
  const results = await db.batch(statements);
  return { appChanges: results[0]?.meta?.changes ?? 0 };
}

// ─── テストゲート (3 hash) ────────────────────────────────────────────────────

export async function saveJukuNotificationTest(
  db: D1Database,
  input: {
    cohort: string;
    round: number;
    type: JukuNotificationTypeCode;
    templateId: string | null;
    templateContentHash: string;
    variablesHash: string;
    targetsHash: string;
    actorStaffId: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO juku_notification_tests
         (id, cohort, round, type, template_id,
          template_content_hash, variables_hash, targets_hash, tested_at, actor_staff_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      input.cohort,
      input.round,
      input.type,
      input.templateId,
      input.templateContentHash,
      input.variablesHash,
      input.targetsHash,
      jstNow(),
      input.actorStaffId,
    )
    .run();
}

/**
 * 直近のテスト成功。send のサーバー側ゲートはこの 3 hash と現在値を突き合わせる。
 *
 * 同着 (同一ミリ秒の 2 回) の並びは rowid で決める。id は UUID なので DESC が
 * 挿入順と一致せず、古いテストの hash でゲートを判定し得る。
 */
export async function getLatestJukuNotificationTest(
  db: D1Database,
  input: { cohort: string; round: number; type: JukuNotificationTypeCode },
): Promise<JukuNotificationTestRow | null> {
  return db
    .prepare(
      `SELECT * FROM juku_notification_tests
        WHERE cohort = ? AND round = ? AND type = ?
        ORDER BY tested_at DESC, rowid DESC
        LIMIT 1`,
    )
    .bind(input.cohort, input.round, input.type)
    .first<JukuNotificationTestRow>();
}

// ─── 集計 (summary) ──────────────────────────────────────────────────────────

/** 期内の通知行。summary の内訳と詳細パネルが読む (数百件規模なので全件で足りる) */
export async function listJukuNotificationsForCohort(
  db: D1Database,
  cohort: string,
): Promise<JukuNotificationRow[]> {
  const result = await db
    .prepare(
      `SELECT n.*
         FROM juku_notifications n
         JOIN juku_applications a ON a.id = n.application_id
        WHERE a.cohort = ?`,
    )
    .bind(cohort)
    .all<JukuNotificationRow>();
  return result.results;
}
