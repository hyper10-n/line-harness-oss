import { JUKU_SEMINAR_SYNC_CONFIG_KEY } from './juku-seminar.js';

// =============================================================================
// 集客ファネル・ダッシュボードの集計 (実装要件定義書 §7 / KPI 番号は Phase 1 §4-1)
//
// 関数単位に分けてテストから直接叩けるようにする。合成 (段の組み立て・転換率・
// 表示範囲) は routes/juku.ts が持ち、ここは「数え方」だけを持つ。
//
// 共通の数え方の規律:
//   - 説明会系は **人 (line_user_id) の distinct**。行数ではない (Phase 1 §4-3 1)
//   - 参加の判定は **attended_at 非 null** で status に依らない (Phase 1 §5-3 ①)
//   - 「開催済み」は `session_start_at < now`。**SQLite の TEXT 辞書順比較**なので
//     `now` は session_start_at と同じ表記 (`toJstString` = `...+09:00`) で渡すこと。
//     UTC (`Z`) や naive 文字列を混ぜると時系列と辞書順が一致せず判定を誤る
//   - 応募系は有効応募 (`duplicate_kind IS NULL`) の friend distinct + 未紐づけ件数。
//     未紐づけは人単位に畳めないので合算せず分けて返す (Phase 1 §4-2)
//   - ゼロ分母は呼び出し側が null にする (0% と区別 — Phase 1 §4-2)
// =============================================================================

/** 当選系 3 状態。配席の充足・当選カードで共有する */
const SEATED_STATUSES = ['accepted', 'confirmed', 'promoted'] as const;

export interface JukuSeminarKpi {
  /** KPI 1: 申込者数 (取消後に実参加した人も含む) */
  registered: number;
  /** KPI 1': 開催済みセッションへの申込者数 (ファネルバーの起点) */
  registeredHeld: number;
  /** KPI 1' のうち friend 未解決の人数 */
  registeredHeldUnresolved: number;
  /** KPI 2: 参加者数 */
  attended: number;
  /** KPI 2 のうち friend 未解決の人数 */
  attendedUnresolved: number;
  /** カード「一度も参加しなかった申込者」 */
  neverAttended: number;
}

interface SeminarKpiRow {
  registered: number | null;
  registered_held: number | null;
  registered_held_unresolved: number | null;
  attended: number | null;
  attended_unresolved: number | null;
  never_attended: number | null;
}

export function emptyJukuSeminarKpi(): JukuSeminarKpi {
  return {
    registered: 0,
    registeredHeld: 0,
    registeredHeldUnresolved: 0,
    attended: 0,
    attendedUnresolved: 0,
    neverAttended: 0,
  };
}

/**
 * KPI 1 / 1' / 2 と「一度も参加しなかった申込者」を 1 クエリで数える (§7)。
 *
 * KPI 3' (未到来) は返さない — Phase 1 §4-1 が `1 − 1'` の恒等式で定義しており、
 * 別述語で数えると混在ケースで引き算と食い違うため、呼び出し側で引く。
 *
 * friend 未解決は「その人のどの行にも friend_id が入っていない」で判定する
 * (解決途中で行ごとに分かれることがあるため、行単位では数えない)。
 */
export async function aggregateJukuSeminarKpi(
  db: D1Database,
  input: { lineAccountId: string; cohort: string; now: string },
): Promise<JukuSeminarKpi> {
  const row = await db
    .prepare(
      `WITH people AS (
         SELECT line_user_id,
                MAX(CASE WHEN status <> 'cancelled' OR attended_at IS NOT NULL
                         THEN 1 ELSE 0 END) AS eligible,
                MAX(CASE WHEN (status <> 'cancelled' OR attended_at IS NOT NULL)
                              AND session_start_at < ?
                         THEN 1 ELSE 0 END) AS eligible_held,
                MAX(CASE WHEN attended_at IS NOT NULL THEN 1 ELSE 0 END) AS attended,
                MAX(CASE WHEN attended_at IS NULL AND status = 'registered'
                              AND session_start_at < ?
                         THEN 1 ELSE 0 END) AS absent,
                MAX(CASE WHEN friend_id IS NOT NULL THEN 1 ELSE 0 END) AS resolved
           FROM juku_seminar_registrations
          WHERE line_account_id = ? AND cohort = ? AND deleted_at IS NULL
          GROUP BY line_user_id
       )
       SELECT SUM(eligible) AS registered,
              SUM(eligible_held) AS registered_held,
              SUM(CASE WHEN eligible_held = 1 AND resolved = 0 THEN 1 ELSE 0 END)
                AS registered_held_unresolved,
              SUM(attended) AS attended,
              SUM(CASE WHEN attended = 1 AND resolved = 0 THEN 1 ELSE 0 END)
                AS attended_unresolved,
              SUM(CASE WHEN absent = 1 AND attended = 0 THEN 1 ELSE 0 END) AS never_attended
         FROM people`,
    )
    .bind(input.now, input.now, input.lineAccountId, input.cohort)
    .first<SeminarKpiRow>();

  return {
    registered: row?.registered ?? 0,
    registeredHeld: row?.registered_held ?? 0,
    registeredHeldUnresolved: row?.registered_held_unresolved ?? 0,
    attended: row?.attended ?? 0,
    attendedUnresolved: row?.attended_unresolved ?? 0,
    neverAttended: row?.never_attended ?? 0,
  };
}

export interface JukuSeminarSessionStat {
  sessionId: string;
  sessionDate: string;
  /**
   * **参加者を含まない**「申込のみ」の人数 (1 人 1 分類の②)。
   * KPI 1 系の「申込者数」は参加者を含む上位集合なので、名前で区別する。
   * 画面の「申込」列は `registeredOnly + attended` で出す。
   */
  registeredOnly: number;
  attended: number;
  cancelled: number;
}

interface SessionStatRow {
  session_id: string;
  session_date: string;
  registered_only: number;
  attended: number;
  cancelled: number;
}

/**
 * セッション別テーブル (Phase 1 §6-1 4)。
 *
 * `session_id × line_user_id` の行集合を **1 人 1 分類**に畳む。優先順位は
 * ①参加 (attended_at 非 null) ②申込 (`status IN ('registered','attended')`)
 * ③キャンセル。**行の新旧を時刻で判定しない** — `source_updated_at` は申込順序を
 * 表さず、セッション訂正で複数行が同時更新されて順序が壊れる。
 */
export async function listJukuSeminarSessionStats(
  db: D1Database,
  input: { lineAccountId: string; cohort: string },
): Promise<JukuSeminarSessionStat[]> {
  const result = await db
    .prepare(
      `WITH per_person AS (
         SELECT session_id, line_user_id,
                MAX(session_date) AS session_date,
                MAX(CASE WHEN attended_at IS NOT NULL THEN 1 ELSE 0 END) AS attended,
                MAX(CASE WHEN status IN ('registered', 'attended') THEN 1 ELSE 0 END) AS registered
           FROM juku_seminar_registrations
          WHERE line_account_id = ? AND cohort = ? AND deleted_at IS NULL
          GROUP BY session_id, line_user_id
       )
       SELECT session_id,
              MAX(session_date) AS session_date,
              SUM(CASE WHEN attended = 1 THEN 1 ELSE 0 END) AS attended,
              SUM(CASE WHEN attended = 0 AND registered = 1 THEN 1 ELSE 0 END) AS registered_only,
              SUM(CASE WHEN attended = 0 AND registered = 0 THEN 1 ELSE 0 END) AS cancelled
         FROM per_person
        GROUP BY session_id
        ORDER BY session_date ASC, session_id ASC`,
    )
    .bind(input.lineAccountId, input.cohort)
    .all<SessionStatRow>();

  return result.results.map((row) => ({
    sessionId: row.session_id,
    sessionDate: row.session_date,
    registeredOnly: row.registered_only,
    attended: row.attended,
    cancelled: row.cancelled,
  }));
}

export interface JukuApplicationPersonCount {
  /** 有効応募を friend で distinct した人数 */
  friends: number;
  /** friend 未紐づけの応募件数 (人単位に畳めないので別に数える) */
  unlinked: number;
}

/**
 * KPI 4 / 6 / 7 / 補欠 (§7)。`statuses` 未指定は期の有効応募すべて。
 *
 * 母集団は cohort (+ round) で決まる — `juku_applications` は cohort を持ち、
 * 既存の選考ボード (`listJukuApplications`) も OA で絞らないので同じ規律にする。
 */
export async function countJukuApplicationPersons(
  db: D1Database,
  input: { cohort: string; round?: number | null; statuses?: readonly string[] },
): Promise<JukuApplicationPersonCount> {
  const conditions = ['cohort = ?', 'duplicate_kind IS NULL'];
  const binds: unknown[] = [input.cohort];
  if (input.round != null) {
    conditions.push('round = ?');
    binds.push(input.round);
  }
  if (input.statuses && input.statuses.length > 0) {
    conditions.push(`status IN (${input.statuses.map(() => '?').join(', ')})`);
    binds.push(...input.statuses);
  }

  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT friend_id) AS friends,
              SUM(CASE WHEN friend_id IS NULL THEN 1 ELSE 0 END) AS unlinked
         FROM juku_applications
        WHERE ${conditions.join(' AND ')}`,
    )
    .bind(...binds)
    .all<{ friends: number | null; unlinked: number | null }>();

  const first = row.results[0];
  return { friends: first?.friends ?? 0, unlinked: first?.unlinked ?? 0 };
}

/**
 * 空席数 (Phase 1 §6-1 3 / §7)。`Σ(capacity) − Σ(当選系で class_code 非 null)`。
 * **round は適用しない** — 定員・配席は cohort 全体の契約で、round で切ると
 * 既存の定員判定と矛盾する。
 */
export async function countJukuOpenSeats(db: D1Database, cohort: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT (SELECT COALESCE(SUM(capacity), 0) FROM juku_classes WHERE cohort = ?)
            - (SELECT COUNT(*) FROM juku_applications
                WHERE cohort = ? AND duplicate_kind IS NULL AND class_code IS NOT NULL
                  AND status IN (${SEATED_STATUSES.map(() => '?').join(', ')})) AS open_seats`,
    )
    .bind(cohort, cohort, ...SEATED_STATUSES)
    .first<{ open_seats: number | null }>();
  return row?.open_seats ?? 0;
}

export interface JukuSeminarApplicationOverlap {
  /** KPI 5 の分子 = 参加者のうち当該期に応募した人数 (KPI 9 の分子と同一集合) */
  applied: number;
  /** 上の集合のうち当選 (accepted / confirmed / promoted) */
  accepted: number;
  /** 上の集合のうち受講確定 */
  confirmed: number;
}

/**
 * 突合 (KPI 5 / 9 の分子とファネルバーの応募段以降 — §7)。
 *
 * 参加者の `line_user_id` 集合と、friend 解決済みの有効応募の friend を突合する。
 * **friend は説明会側と同じ OA に限る** — `friends.line_user_id` は OA 横断で
 * 一意ではないので、OA を跨いで突合すると誤帰属になる (Phase 1 §6-2)。
 * 未紐づけ応募は `line_user_id` に到達できないため分子に算入しない
 * (転換率は下振れし得る — Phase 1 §4-2。画面に注記する)。
 */
export async function countJukuSeminarApplicationOverlap(
  db: D1Database,
  input: { lineAccountId: string; cohort: string; round?: number | null },
): Promise<JukuSeminarApplicationOverlap> {
  const conditions = ['a.cohort = ?', 'a.duplicate_kind IS NULL'];
  const binds: unknown[] = [input.cohort];
  if (input.round != null) {
    conditions.push('a.round = ?');
    binds.push(input.round);
  }

  const row = await db
    .prepare(
      `SELECT COUNT(*) AS applied,
              SUM(accepted) AS accepted,
              SUM(confirmed) AS confirmed
         FROM (
           SELECT MAX(CASE WHEN a.status IN ('accepted', 'confirmed', 'promoted')
                           THEN 1 ELSE 0 END) AS accepted,
                  MAX(CASE WHEN a.status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed
             FROM juku_applications a
             JOIN friends f ON f.id = a.friend_id
            WHERE ${conditions.join(' AND ')}
              AND f.line_account_id = ?
              AND EXISTS (SELECT 1 FROM juku_seminar_registrations r
                           WHERE r.line_account_id = ? AND r.cohort = ?
                             AND r.deleted_at IS NULL AND r.attended_at IS NOT NULL
                             AND r.line_user_id = f.line_user_id)
            GROUP BY f.id
         )`,
    )
    .bind(...binds, input.lineAccountId, input.lineAccountId, input.cohort)
    .first<{ applied: number | null; accepted: number | null; confirmed: number | null }>();

  return {
    applied: row?.applied ?? 0,
    accepted: row?.accepted ?? 0,
    confirmed: row?.confirmed ?? 0,
  };
}

/**
 * 選択 cohort に**有効な**説明会ミラー行があるか (ゼロ状態の判定 — §7)。
 * tombstone (`deleted_at` 非 null) は KPI・タグ・milestone のどこからも数えないので、
 * 全行が tombstone の期を「連携済み」にすると全段 0 のバーだけが出てしまう。
 */
export async function countJukuSeminarRows(
  db: D1Database,
  input: { lineAccountId: string; cohort: string },
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count FROM juku_seminar_registrations
        WHERE line_account_id = ? AND cohort = ? AND deleted_at IS NULL`,
    )
    .bind(input.lineAccountId, input.cohort)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * 当該 cohort の行を持つ OA。同期設定キーが無い状態 (OA 移管の途中 — §2.3) でも
 * 説明会側 OA を決められるようにする。複数返るのは設定異常。
 */
export async function listJukuSeminarCohortAccounts(
  db: D1Database,
  cohort: string,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT DISTINCT line_account_id FROM juku_seminar_registrations
        WHERE cohort = ? ORDER BY line_account_id`,
    )
    .bind(cohort)
    .all<{ line_account_id: string }>();
  return result.results.map((row) => row.line_account_id);
}

/**
 * 警告帯の 2 件数 (§7 health)。**cohort では絞らない** — 期未割り当て行は
 * そもそも cohort を持たない。
 *
 * `lineAccountId` を渡すと期未割り当ての件数だけその OA に絞る (画面が見ている
 * 説明会側 OA 以外の行を「この期の設定漏れ」として警告しないため)。
 * integrity は常に全件 — `listSeminarIntegrityRows` (routes/juku.ts) と**同じ述語**で
 * 数える必要がある (バッジの件数と一覧の行数が食い違うと運用が信用できなくなる)。
 */
export async function countJukuSeminarHealth(
  db: D1Database,
  input: { lineAccountId?: string | null } = {},
): Promise<{ unassigned: number; integrity: number }> {
  const accountId = input.lineAccountId ?? null;
  const row = await db
    .prepare(
      `SELECT SUM(CASE WHEN cohort IS NULL AND (? IS NULL OR line_account_id = ?)
                       THEN 1 ELSE 0 END) AS unassigned,
              SUM(CASE WHEN integrity_error IS NOT NULL THEN 1 ELSE 0 END) AS integrity
         FROM juku_seminar_registrations`,
    )
    .bind(accountId, accountId)
    .first<{ unassigned: number | null; integrity: number | null }>();
  return { unassigned: row?.unassigned ?? 0, integrity: row?.integrity ?? 0 };
}

/** 日次の表示範囲を決める材料 (§7 の下限・上限規則) */
export async function getJukuMilestoneDateBounds(
  db: D1Database,
  input: { lineAccountIds: string[]; cohort: string },
): Promise<{ min: string | null; max: string | null }> {
  if (input.lineAccountIds.length === 0) return { min: null, max: null };
  const placeholders = input.lineAccountIds.map(() => '?').join(', ');
  const row = await db
    .prepare(
      `SELECT MIN(reached_on) AS min_on, MAX(reached_on) AS max_on
         FROM juku_funnel_milestones
        WHERE line_account_id IN (${placeholders}) AND cohort = ?`,
    )
    .bind(...input.lineAccountIds, input.cohort)
    .first<{ min_on: string | null; max_on: string | null }>();
  return { min: row?.min_on ?? null, max: row?.max_on ?? null };
}

/**
 * 友だち追加の参考系列 (Phase 1 §4-4)。milestone には記録せず `friends.created_at`
 * から直接数える (**OA 全体** — 塾ファネルへの帰属は判定できない)。
 * 範囲は JST 日付の半開区間 [from, to)。
 */
export async function aggregateJukuFriendAddDaily(
  db: D1Database,
  input: { lineAccountId: string; from: string; to: string },
): Promise<Array<{ day: string; count: number }>> {
  const result = await db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count
         FROM friends
        WHERE line_account_id = ?
          AND substr(created_at, 1, 10) >= ? AND substr(created_at, 1, 10) < ?
        GROUP BY day
        ORDER BY day ASC`,
    )
    .bind(input.lineAccountId, input.from, input.to)
    .all<{ day: string; count: number }>();
  return result.results;
}

/**
 * 導線 URL 用のタグ id 解決 (§7 `seminarTagIds`)。
 *
 * **作らない** (`ensureTagByName` を使わない) — 「タグ未作成なら null」が §7 の
 * 契約で、閲覧しただけで期ごとのタグが生えるとタグ一覧が汚れる。付与経路 (C2) が
 * 作ったものだけを引く。
 */
export async function getTagIdsByNames(
  db: D1Database,
  names: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(names)].filter((name) => name !== '');
  if (unique.length === 0) return new Map();
  const result = await db
    .prepare(
      `SELECT id, name FROM tags WHERE name IN (${unique.map(() => '?').join(', ')})`,
    )
    .bind(...unique)
    .all<{ id: string; name: string }>();
  return new Map(result.results.map((row) => [row.name, row.id]));
}

/**
 * 同期設定キーを持つ OA の一覧 (§2.3)。**設定は 1 OA に 1 つ**が契約なので、
 * 複数返るのは設定異常 (画面は configBroken として帯を出す)。
 */
export async function listJukuSeminarSyncConfigRows(
  db: D1Database,
): Promise<Array<{ lineAccountId: string; value: string }>> {
  const result = await db
    .prepare(
      `SELECT line_account_id, value FROM account_settings
        WHERE key = ? ORDER BY line_account_id`,
    )
    .bind(JUKU_SEMINAR_SYNC_CONFIG_KEY)
    .all<{ line_account_id: string; value: string }>();
  return result.results.map((row) => ({ lineAccountId: row.line_account_id, value: row.value }));
}
