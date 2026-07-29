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
