import { jstNow, toJstString } from './utils.js';

// =============================================================================
// 集客ファネル — 日次推移の初到達記録 (実装要件定義書 §2.4 / §6)
//
// 段の変化 (取消・参加後退・正本再選定) では過去の日次を動かさない。動くのは
// **帰属の訂正** (line_user_id の訂正・応募の紐づけ変更・期の移動・tombstone) に
// 追随するときだけで、それは rederiveJukuMilestones の 1 操作に畳んである。
//
// 根拠は列に持たない。訂正の影響を受けた (cohort, stage, subject) を現在の有効な
// 根拠から再計算するので、途中でクラッシュしても次回が同じ計算をやり直せる (冪等)。
// =============================================================================

/**
 * DB 側に CHECK を置かない (実装要件定義書 §2.1 / 判断 #2 — 段の追加に SQLite の
 * テーブル再構築を要求しないため)。この配列と下の検証が値域の正になる。
 */
export const JUKU_FUNNEL_STAGES = ['seminar_registered', 'seminar_attended', 'applied'] as const;

export type JukuFunnelStageCode = (typeof JUKU_FUNNEL_STAGES)[number];

export interface JukuFunnelMilestoneRow {
  id: string;
  line_account_id: string;
  cohort: string;
  stage: JukuFunnelStageCode;
  subject_key: string;
  reached_at: string;
  reached_on: string;
  created_at: string;
  updated_at: string;
}

function assertStage(stage: string): JukuFunnelStageCode {
  if (!(JUKU_FUNNEL_STAGES as readonly string[]).includes(stage)) {
    throw new Error(`unknown juku funnel stage: ${stage}`);
  }
  return stage as JukuFunnelStageCode;
}

/** `Z` または `±HH:MM` のタイムゾーンオフセットを持つか */
function hasTimezoneOffset(timestamp: string): boolean {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp);
}

/**
 * 集計キーは JST 日付。オフセット付き ISO を JST の暦日に落とす。
 *
 * オフセット無し (naive) の入力は throw する — `Date.parse` は実行環境の
 * ローカルタイムゾーンとして解釈するため、同じ入力でも Workers (UTC) と
 * 開発機 (JST 等) で reached_on が割れる。呼び出し元は必ずオフセット付き
 * ISO 8601 (maginavi 由来の +09:00 形式など) を渡すこと。
 */
export function jstDateOf(timestamp: string): string {
  if (!hasTimezoneOffset(timestamp)) {
    throw new Error(`timestamp missing timezone offset: ${timestamp}`);
  }
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) throw new Error(`invalid timestamp: ${timestamp}`);
  return toJstString(new Date(ms)).slice(0, 10);
}

export interface JukuMilestoneObservation {
  cohort: string;
  stage: string;
  subjectKey: string;
  /** タイムゾーンオフセット付き ISO 8601 (naive 文字列は jstDateOf が throw する) */
  reachedAt: string;
}

export type JukuMilestoneObserveMode = 'earlier-only' | 'insert-only';

/**
 * 初到達の観測。
 *
 * `earlier-only` (既定): より早い値でのみ更新する (Phase 1 §6-2)。通常の観測経路。
 * `insert-only`: 無ければ作るだけで既存の reached_at は動かさない。自己修復の
 *   全量調整 (§6 (a)) 用 — earlier-only にすると、正本再選定で古い応募が有効へ
 *   切り替わったときに reached_at がその古い提出日へ動き、「状態変化では動かない」
 *   (Phase 1 §4-4) と矛盾する。
 */
export async function observeJukuMilestones(
  db: D1Database,
  accountId: string,
  entries: JukuMilestoneObservation[],
  mode: JukuMilestoneObserveMode = 'earlier-only',
): Promise<{ statements: number }> {
  if (entries.length === 0) return { statements: 0 };

  const now = jstNow();
  const conflictClause =
    mode === 'insert-only'
      ? 'DO NOTHING'
      : `DO UPDATE
            SET reached_at = excluded.reached_at,
                reached_on = excluded.reached_on,
                updated_at = excluded.updated_at
          WHERE excluded.reached_at < juku_funnel_milestones.reached_at`;

  const statements = entries.map((entry) =>
    db
      .prepare(
        `INSERT INTO juku_funnel_milestones
           (id, line_account_id, cohort, stage, subject_key, reached_at, reached_on,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (line_account_id, cohort, stage, subject_key) ${conflictClause}`,
      )
      .bind(
        crypto.randomUUID(),
        accountId,
        entry.cohort,
        assertStage(entry.stage),
        entry.subjectKey,
        entry.reachedAt,
        jstDateOf(entry.reachedAt),
        now,
        now,
      ),
  );

  await db.batch(statements);
  return { statements: statements.length };
}

export interface JukuMilestoneTarget {
  cohort: string;
  stage: string;
  subjectKey: string;
}

/** 現在の根拠から最早の到達日時を求める。根拠が無ければ null */
async function resolveEvidence(
  db: D1Database,
  accountId: string,
  target: { cohort: string; stage: JukuFunnelStageCode; subjectKey: string },
): Promise<{ reachedAt: string | null; statements: number }> {
  if (target.stage === 'applied') {
    const rows = await db
      .prepare(
        `SELECT fs.created_at AS at
           FROM juku_applications a
           JOIN form_submissions fs ON fs.id = a.form_submission_id
          WHERE a.line_account_id = ? AND a.cohort = ? AND a.friend_id = ?
            AND a.duplicate_kind IS NULL`,
      )
      .bind(accountId, target.cohort, target.subjectKey)
      .all<{ at: string }>();
    return { reachedAt: earliest(rows.results.map((row) => row.at)), statements: 1 };
  }

  // 説明会系は tombstone を最初から除外する (Phase 1 §5-2 の対象規則)
  const rows = await db
    .prepare(
      `SELECT registered_at, attended_at
         FROM juku_seminar_registrations
        WHERE line_account_id = ? AND cohort = ? AND line_user_id = ?
          AND deleted_at IS NULL`,
    )
    .bind(accountId, target.cohort, target.subjectKey)
    .all<{ registered_at: string; attended_at: string | null }>();

  const candidates =
    target.stage === 'seminar_registered'
      ? rows.results.map((row) => row.registered_at)
      : rows.results.map((row) => row.attended_at);
  return { reachedAt: earliest(candidates), statements: 1 };
}

/** 文字列比較にしない: オフセット違いの ISO が混ざると辞書順が時系列とずれる */
function earliest(values: Array<string | null>): string | null {
  let best: { value: string; at: number } | null = null;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (Number.isNaN(at)) continue;
    if (best === null || at < best.at) best = { value, at };
  }
  return best?.value ?? null;
}

/** 書き込み直前に読む現在値 (read 値 CAS の比較対象) */
async function readCurrentReachedAt(
  db: D1Database,
  accountId: string,
  target: { cohort: string; stage: JukuFunnelStageCode; subjectKey: string },
): Promise<{ reachedAt: string | null; statements: number }> {
  const row = await db
    .prepare(
      `SELECT reached_at FROM juku_funnel_milestones
        WHERE line_account_id = ? AND cohort = ? AND stage = ? AND subject_key = ?`,
    )
    .bind(accountId, target.cohort, target.stage, target.subjectKey)
    .first<{ reached_at: string }>();
  return { reachedAt: row?.reached_at ?? null, statements: 1 };
}

/** read 値 CAS が競合したときの再計算回数 (初回 + この回数 = 最大試行回数) */
const REDERIVE_CAS_RETRIES = 3;

/**
 * 訂正追随 (§6)。target ごとに現在の根拠から再計算し、根拠なし = DELETE /
 * 根拠あり = reached_at を再計算値へ**上書き**する (遅い方向も可 — 「より早い値の
 * みで更新」規則の明示的な例外。帰属の訂正は経験の剥奪ではない)。
 *
 * 書き込みは **read 値 CAS**: 根拠の再計算より前に読んだ reached_at を
 * WHERE 条件にする。並行する observeJukuMilestones が入れた早い日時を、
 * 根拠計算に時間がかかった stale な再導出が遅い日時で上書き・恒久化する穴を
 * 塞ぐため — 0 行 (他の書き込みが割り込んだ) なら読み直して再計算する。
 *
 * 決定的・冪等なので二重実行は無害。
 */
export async function rederiveJukuMilestones(
  db: D1Database,
  accountId: string,
  targets: JukuMilestoneTarget[],
): Promise<{ deleted: number; written: number; unresolved: number; statements: number }> {
  if (targets.length === 0) return { deleted: 0, written: 0, unresolved: 0, statements: 0 };

  const now = jstNow();
  let deleted = 0;
  let written = 0;
  let unresolved = 0;
  let statements = 0;
  const seen = new Set<string>();

  for (const raw of targets) {
    const stage = assertStage(raw.stage);
    const key = `${raw.cohort}\u0000${stage}\u0000${raw.subjectKey}`;
    if (seen.has(key)) continue;
    seen.add(key);

    let resolved = false;

    // 初回 (attempt=0) + 再試行 REDERIVE_CAS_RETRIES 回
    for (let attempt = 0; attempt <= REDERIVE_CAS_RETRIES; attempt++) {
      const target = { cohort: raw.cohort, stage, subjectKey: raw.subjectKey };
      const current = await readCurrentReachedAt(db, accountId, target);
      statements += current.statements;

      const evidence = await resolveEvidence(db, accountId, target);
      statements += evidence.statements;

      if (evidence.reachedAt === null) {
        if (current.reachedAt === null) {
          resolved = true;
          break; // 消すべき行が無い
        }

        const result = await db
          .prepare(
            `DELETE FROM juku_funnel_milestones
              WHERE line_account_id = ? AND cohort = ? AND stage = ? AND subject_key = ?
                AND reached_at = ?`,
          )
          .bind(accountId, raw.cohort, stage, raw.subjectKey, current.reachedAt)
          .run();
        statements += 1;
        if ((result.meta?.changes ?? 0) > 0) {
          deleted += 1;
          resolved = true;
          break;
        }
        continue; // 競合。読み直して再計算
      }

      const result = await db
        .prepare(
          `INSERT INTO juku_funnel_milestones
             (id, line_account_id, cohort, stage, subject_key, reached_at, reached_on,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (line_account_id, cohort, stage, subject_key) DO UPDATE
              SET reached_at = excluded.reached_at,
                  reached_on = excluded.reached_on,
                  updated_at = excluded.updated_at
            WHERE juku_funnel_milestones.reached_at IS ?`,
        )
        .bind(
          crypto.randomUUID(),
          accountId,
          raw.cohort,
          stage,
          raw.subjectKey,
          evidence.reachedAt,
          jstDateOf(evidence.reachedAt),
          now,
          now,
          current.reachedAt,
        )
        .run();
      statements += 1;
      if ((result.meta?.changes ?? 0) > 0) {
        written += 1;
        resolved = true;
        break;
      }
      // 競合 (reached_at が読取後に変わっていた)。読み直して再計算
    }

    // 最大試行回数まで CAS が通らなかった。無言にせず件数で返す —
    // 呼び出し元がログに出せるようにする (silent cap にしない設計方針)
    if (!resolved) unresolved += 1;
  }

  return { deleted, written, unresolved, statements };
}

/** lineAccountId を省略すると全 OA を返す (自己修復は OA 横断で調整する) */
export async function listJukuMilestones(
  db: D1Database,
  filter: { lineAccountId?: string; stage?: string; cohort?: string } = {},
): Promise<JukuFunnelMilestoneRow[]> {
  const conditions = ['1 = 1'];
  const binds: unknown[] = [];
  if (filter.lineAccountId !== undefined) {
    conditions.push('line_account_id = ?');
    binds.push(filter.lineAccountId);
  }
  if (filter.stage !== undefined) {
    conditions.push('stage = ?');
    binds.push(assertStage(filter.stage));
  }
  if (filter.cohort !== undefined) {
    conditions.push('cohort = ?');
    binds.push(filter.cohort);
  }

  const result = await db
    .prepare(
      `SELECT * FROM juku_funnel_milestones
        WHERE ${conditions.join(' AND ')}
        ORDER BY reached_on ASC, id ASC`,
    )
    .bind(...binds)
    .all<JukuFunnelMilestoneRow>();
  return result.results;
}

export interface JukuDailySeriesRow {
  stage: JukuFunnelStageCode;
  reached_on: string;
  count: number;
}

/** 日次系列 (§7)。範囲は JST 日付の半開区間 [from, to) */
export async function aggregateJukuDailySeries(
  db: D1Database,
  accountId: string,
  cohort: string,
  range: { from: string; to: string },
): Promise<JukuDailySeriesRow[]> {
  const result = await db
    .prepare(
      `SELECT stage, reached_on, COUNT(*) AS count
         FROM juku_funnel_milestones
        WHERE line_account_id = ? AND cohort = ?
          AND reached_on >= ? AND reached_on < ?
        GROUP BY stage, reached_on
        ORDER BY reached_on ASC`,
    )
    .bind(accountId, cohort, range.from, range.to)
    .all<JukuDailySeriesRow>();
  return result.results;
}
