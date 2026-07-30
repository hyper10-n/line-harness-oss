import { jstNow } from './utils.js';

// =============================================================================
// 集客ファネル — maginavi 説明会申込のミラー (実装要件定義書 §2.4 / §4)
//
// maginavi 側が正。CRM は読み取り専用のミラーとして扱い、書き戻さない。
//
// 取り込みの単調性は **read 値 CAS** で守る:
//   WHERE line_account_id = ? AND external_id = ? AND source_updated_at = ?(SELECT で読んだ値)
// `< 入力値` の比較にはしない — 同じ旧値を読んだ並行実行が t1 → t2 と順に成功したとき、
// 後着が t0 → t2 の比較になり、t1 で観測済みの中間状態からの訂正 (参加後退など) を
// 検知しないまま上書きする。0 行 = 別の実行が先に進めたので読み直して再計算する。
//
// integrity 事象の追記は行の内容更新と **同一 UPDATE 文**で行う (SQL 側の json_insert)。
// TS で組んだ配列全体を代入すると、stale read が並行追記を消してしまう。
// =============================================================================

export type JukuSeminarStatusCode = 'registered' | 'cancelled' | 'attended';

/** account_settings のキー。**このキーを持つ OA が同期の取り込み先**になる (§2.3) */
export const JUKU_SEMINAR_SYNC_CONFIG_KEY = 'juku_seminar_sync_config';

export interface JukuSeminarRegistrationRow {
  id: string;
  line_account_id: string;
  external_id: string;
  line_user_id: string;
  friend_id: string | null;
  cohort: string | null;
  session_id: string;
  session_date: string;
  session_start_at: string;
  status: JukuSeminarStatusCode;
  attended_at: string | null;
  registered_at: string;
  deleted_at: string | null;
  source_updated_at: string;
  integrity_error: string | null;
  synced_at: string;
  created_at: string;
}

/** 取り込む 1 行。cohort は同期設定から算出済みの値を渡す (§4 手順 5) */
export interface JukuSeminarUpsertRow {
  externalId: string;
  lineUserId: string;
  cohort: string | null;
  sessionId: string;
  sessionDate: string;
  sessionStartAt: string;
  status: JukuSeminarStatusCode;
  attendedAt: string | null;
  registeredAt: string;
  deletedAt: string | null;
  sourceUpdatedAt: string;
}

/** 事象の中身はこの層では解釈しない (JSON としてそのまま追記する) */
export interface JukuSeminarIntegrityEventInput {
  type: string;
  detail: unknown;
  detectedAt: string;
}

export interface JukuSeminarRowDiff {
  externalId: string;
  /** 新規挿入なら null */
  previous: JukuSeminarRegistrationRow | null;
  next: JukuSeminarUpsertRow;
  /** 実際に行へ追記した事象 */
  events: JukuSeminarIntegrityEventInput[];
}

export interface JukuSeminarUpsertResult {
  created: number;
  updated: number;
  /** 内容は同一で watermark だけ進めた行 */
  watermarkOnly: number;
  /** 単調性ガードで棄却した (入力が読取値以下) 行 */
  rejected: number;
  /** 再試行の上限まで CAS が通らなかった external_id */
  unresolved: string[];
  /**
   * unresolved の原因が **config の差し替え**であること (§14-2 Z-1)。
   * 行 CAS の枯渇 (= 取りこぼし = 同期失敗) と区別するために返す — config 差し替えは
   * 次 tick が新 config で必ず挿入するので、エラーではなく繰り延べとして扱う。
   */
  configChanged: boolean;
  /** 実行した SQL 文数の総計。**incremental な計上は `onStatements` を使う** */
  statements: number;
  diffs: JukuSeminarRowDiff[];
}

export interface JukuSeminarUpsertOptions {
  /** 挿入・更新に刻む synced_at。同期開始時刻を渡す */
  syncedAt?: string;
  /**
   * 新旧から integrity 事象を導出する。**同期側の政策**なのでこの層は持たない
   * (行の内容更新と同一文で追記するため、呼び出し側で先に計算できない)。
   *
   * read 値 CAS の再試行ループの中で呼ばれるので、**DB を触らない同期関数**に
   * すること (判定に DB の事実が必要なら呼び出し側が先に集めて渡す)。
   */
  deriveEvents?: (
    previous: JukuSeminarRegistrationRow,
    next: JukuSeminarUpsertRow,
  ) => JukuSeminarIntegrityEventInput[];
  /**
   * 新規行の INSERT にも同期設定の一致検査を付ける (§14-2 Z-1)。
   * cohort の UPDATE 側 (updateJukuSeminarCohorts) と同型 — これが無いと、
   * 旧 config を握った並行実行が新規行を旧 cohort で挿入できる。
   * 0 行になった行は conflicted 扱いで、config が差し替わっていれば
   * 再試行を打ち切って次 tick の新 config 実行に譲る。
   */
  configGuard?: { lineAccountId: string; expectedConfigValue: string };
  /**
   * 文を実行した時点で**逐次**呼ばれる (最後にまとめてではない)。
   * 再試行を含めると 1 呼び出しで最悪 2000 文を超えるので、戻り値の合計だけを
   * 予算から引くと「予算を見ないまま走り切る」区間ができる。
   */
  onStatements?: (statements: number) => void;
}

/**
 * D1 の 1 クエリ最大 100 bind に収める。line_account_id 1 個 + external_id 50 個 = 51 bind。
 * 100 個/IN は 101 bind で SELECT 自体が失敗する。
 */
const SELECT_CHUNK = 50;

/** 1 バッチに載せる書き込み文数 */
const WRITE_BATCH = 50;

/** read 値 CAS が競合したときの再計算回数 (初回 + この回数 = 最大試行回数) */
const CAS_RETRIES = 3;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 内容の同一判定。cohort は手順 6 が持つので比較・更新の対象にしない */
function sameContent(prev: JukuSeminarRegistrationRow, next: JukuSeminarUpsertRow): boolean {
  return (
    prev.line_user_id === next.lineUserId &&
    prev.session_id === next.sessionId &&
    prev.session_date === next.sessionDate &&
    prev.session_start_at === next.sessionStartAt &&
    prev.status === next.status &&
    prev.attended_at === next.attendedAt &&
    prev.registered_at === next.registeredAt &&
    prev.deleted_at === next.deletedAt
  );
}

/** `'$[#]', json(?)` を事象数ぶん並べる。1 ペア固定にすると複合事象が欠落する */
function appendExpr(column: string, events: JukuSeminarIntegrityEventInput[]): string {
  if (events.length === 0) return column;
  const pairs = events.map(() => `'$[#]', json(?)`).join(', ');
  return `json_insert(COALESCE(${column}, '[]'), ${pairs})`;
}

function eventBinds(events: JukuSeminarIntegrityEventInput[]): string[] {
  return events.map((event) => JSON.stringify(event));
}

async function selectExistingRows(
  db: D1Database,
  accountId: string,
  externalIds: string[],
): Promise<{ rows: Map<string, JukuSeminarRegistrationRow>; statements: number }> {
  const rows = new Map<string, JukuSeminarRegistrationRow>();
  let statements = 0;

  for (const ids of chunk(externalIds, SELECT_CHUNK)) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `SELECT * FROM juku_seminar_registrations
          WHERE line_account_id = ? AND external_id IN (${placeholders})`,
      )
      .bind(accountId, ...ids)
      .all<JukuSeminarRegistrationRow>();
    statements += 1;
    for (const row of result.results) rows.set(row.external_id, row);
  }

  return { rows, statements };
}

/**
 * 単調 upsert (要件 B)。
 *
 * 内容が同一でも `source_updated_at` が進んでいれば **watermark だけは更新する**。
 * 内容同一を理由に watermark を古いまま残すと、後着した中間時刻の payload が
 * read 値 CAS を通って最新状態を上書きし、source 側がそれ以上更新されない場合に
 * 恒久乖離する (要件 B 違反)。完全同一 (watermark も同値) の行だけ無書き込み。
 *
 * `upsertJukuDiagnosisResult` は CONFLICT 時に無条件 UPDATE で単調性ガードを
 * 持たないため流用しない。
 */
export async function upsertJukuSeminarRegistrations(
  db: D1Database,
  accountId: string,
  rows: JukuSeminarUpsertRow[],
  options: JukuSeminarUpsertOptions = {},
): Promise<JukuSeminarUpsertResult> {
  const result: JukuSeminarUpsertResult = {
    created: 0,
    updated: 0,
    watermarkOnly: 0,
    rejected: 0,
    unresolved: [],
    configChanged: false,
    statements: 0,
    diffs: [],
  };
  if (rows.length === 0) return result;

  const syncedAt = options.syncedAt ?? jstNow();
  const guard = options.configGuard;
  const spend = (statements: number): void => {
    result.statements += statements;
    options.onStatements?.(statements);
  };
  let pending = rows;

  // 初回 (attempt=0) + 再試行 CAS_RETRIES 回 = 最大 CAS_RETRIES+1 回試行する
  for (let attempt = 0; attempt <= CAS_RETRIES && pending.length > 0; attempt++) {
    // config ガードで 0 行になった行は再試行しても永遠に通らない。1 回読み直して
    // 差し替わりを確認し、そうなら残りを unresolved として次 tick に譲る
    // (3 回の再試行ぶんの SELECT + INSERT を無駄に焼かない)
    if (attempt > 0 && guard) {
      const current = await db
        .prepare(
          `SELECT value FROM account_settings
            WHERE line_account_id = ? AND key = 'juku_seminar_sync_config'`,
        )
        .bind(guard.lineAccountId)
        .first<{ value: string }>();
      spend(1);
      if ((current?.value ?? null) !== guard.expectedConfigValue) {
        result.configChanged = true;
        break;
      }
    }

    const existing = await selectExistingRows(
      db,
      accountId,
      pending.map((row) => row.externalId),
    );
    spend(existing.statements);

    interface Planned {
      row: JukuSeminarUpsertRow;
      statement: D1PreparedStatement;
      kind: 'insert' | 'update' | 'watermark';
      previous: JukuSeminarRegistrationRow | null;
      events: JukuSeminarIntegrityEventInput[];
    }
    const planned: Planned[] = [];

    for (const row of pending) {
      const previous = existing.rows.get(row.externalId) ?? null;

      if (!previous) {
        planned.push({
          row,
          previous: null,
          events: [],
          kind: 'insert',
          statement: db
            .prepare(
              `INSERT OR IGNORE INTO juku_seminar_registrations
                 (id, line_account_id, external_id, line_user_id, cohort, session_id,
                  session_date, session_start_at, status, attended_at, registered_at,
                  deleted_at, source_updated_at, synced_at)
               ${
                 guard
                   ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                       WHERE (SELECT value FROM account_settings
                               WHERE line_account_id = ? AND key = 'juku_seminar_sync_config') = ?`
                   : `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
               }`,
            )
            .bind(
              crypto.randomUUID(),
              accountId,
              row.externalId,
              row.lineUserId,
              row.cohort,
              row.sessionId,
              row.sessionDate,
              row.sessionStartAt,
              row.status,
              row.attendedAt,
              row.registeredAt,
              row.deletedAt,
              row.sourceUpdatedAt,
              syncedAt,
              ...(guard ? [guard.lineAccountId, guard.expectedConfigValue] : []),
            ),
        });
        continue;
      }

      // 単調性: 入力が読取値以下なら棄却する。ここで弾いた入力は integrity の
      // 判定にも使わない (負けた入力からの偽検知を防ぐ)
      if (Date.parse(row.sourceUpdatedAt) <= Date.parse(previous.source_updated_at)) {
        result.rejected += 1;
        continue;
      }

      const events = options.deriveEvents?.(previous, row) ?? [];

      if (sameContent(previous, row) && events.length === 0) {
        planned.push({
          row,
          previous,
          events,
          kind: 'watermark',
          statement: db
            .prepare(
              `UPDATE juku_seminar_registrations
                  SET source_updated_at = ?, synced_at = ?
                WHERE line_account_id = ? AND external_id = ? AND source_updated_at = ?`,
            )
            .bind(
              row.sourceUpdatedAt,
              syncedAt,
              accountId,
              row.externalId,
              previous.source_updated_at,
            ),
        });
        continue;
      }

      // line_user_id が変わった行は friend を強制的に再解決させる (同一文で NULL 化)。
      // friend_id IS NULL だけを見る通常解決では旧人物に紐づいたまま残る。
      // 変わっていない行では列に触らない — 並行して走った手順 7 の解決結果を
      // stale read で巻き戻さないため
      const resetFriend = previous.line_user_id !== row.lineUserId;

      planned.push({
        row,
        previous,
        events,
        kind: 'update',
        statement: db
          .prepare(
            `UPDATE juku_seminar_registrations
                SET line_user_id = ?, session_id = ?, session_date = ?, session_start_at = ?,
                    status = ?, attended_at = ?, registered_at = ?, deleted_at = ?,
                    source_updated_at = ?, synced_at = ?,
                    ${resetFriend ? 'friend_id = NULL,' : ''}
                    integrity_error = ${appendExpr('integrity_error', events)}
              WHERE line_account_id = ? AND external_id = ? AND source_updated_at = ?`,
          )
          .bind(
            row.lineUserId,
            row.sessionId,
            row.sessionDate,
            row.sessionStartAt,
            row.status,
            row.attendedAt,
            row.registeredAt,
            row.deletedAt,
            row.sourceUpdatedAt,
            syncedAt,
            ...eventBinds(events),
            accountId,
            row.externalId,
            previous.source_updated_at,
          ),
      });
    }

    const conflicted: JukuSeminarUpsertRow[] = [];

    for (const group of chunk(planned, WRITE_BATCH)) {
      const results = await db.batch(group.map((entry) => entry.statement));
      spend(group.length);

      for (let i = 0; i < group.length; i++) {
        const entry = group[i];
        if ((results[i]?.meta?.changes ?? 0) === 0) {
          // 挿入は並行実行が先に作った / 更新は先に進められた。どちらも
          // 読み直して差分を再計算する
          conflicted.push(entry.row);
          continue;
        }
        if (entry.kind === 'insert') result.created += 1;
        else if (entry.kind === 'watermark') result.watermarkOnly += 1;
        else result.updated += 1;
        result.diffs.push({
          externalId: entry.row.externalId,
          previous: entry.previous,
          next: entry.row,
          events: entry.events,
        });
      }
    }

    pending = conflicted;
  }

  result.unresolved = pending.map((row) => row.externalId);
  return result;
}

export interface JukuSeminarListFilter {
  lineAccountId: string;
  /** 指定時は当該 cohort のみ。'__null__' 相当の指定は cohortIsNull を使う */
  cohort?: string;
  cohortIsNull?: boolean;
  /** deleted_at IS NULL の行だけ (タグ・milestone の判定対象) */
  activeOnly?: boolean;
  cohortAssigned?: boolean;
  friendResolved?: boolean;
  friendUnresolved?: boolean;
  withIntegrityError?: boolean;
}

export async function listJukuSeminarRegistrations(
  db: D1Database,
  filter: JukuSeminarListFilter,
): Promise<JukuSeminarRegistrationRow[]> {
  const conditions = ['line_account_id = ?'];
  const binds: unknown[] = [filter.lineAccountId];

  if (filter.cohort !== undefined) {
    conditions.push('cohort = ?');
    binds.push(filter.cohort);
  }
  if (filter.cohortIsNull) conditions.push('cohort IS NULL');
  if (filter.cohortAssigned) conditions.push('cohort IS NOT NULL');
  if (filter.activeOnly) conditions.push('deleted_at IS NULL');
  if (filter.friendResolved) conditions.push('friend_id IS NOT NULL');
  if (filter.friendUnresolved) conditions.push('friend_id IS NULL');
  if (filter.withIntegrityError) conditions.push('integrity_error IS NOT NULL');

  const result = await db
    .prepare(
      `SELECT * FROM juku_seminar_registrations
        WHERE ${conditions.join(' AND ')}
        ORDER BY registered_at ASC, id ASC`,
    )
    .bind(...binds)
    .all<JukuSeminarRegistrationRow>();
  return result.results;
}

export interface JukuSeminarTagFacts {
  line_account_id: string;
  friend_id: string;
  cohort: string;
  /** attended_at 非 null の行がある (参加判定は status に依存しない) */
  attended: number;
  /** 開始済みセッションに registered のまま残った行がある */
  not_attended: number;
  cancelled: number;
}

/**
 * タグ付与の判定材料 (§5.4 手順 2)。**人 × 期**で畳む — 行単位でタグを付けない
 * (Phase 1 §5-2 規則 1)。`deleted_at IS NULL` の行だけを見る (tombstone は対象外)。
 *
 * `_申込` は行があれば真なので、返った行そのものが申込の根拠になる。
 *
 * `session_start_at < ?` は SQLite の TEXT 辞書順比較 (数値変換しない) なので、
 * `now` は `session_start_at`（maginavi 由来・+09:00 形式のオフセット付き ISO）と
 * **同じ表記形式**で渡すこと。UTC (`Z`) や naive 文字列を混ぜると、実際の時系列と
 * 辞書順が一致しなくなり判定を誤る。正規化は C3 の取り込み境界 (upsert 時) の責務で、
 * ここでは呼び出し元の契約として明示するに留める。
 */
export async function aggregateJukuSeminarTagFacts(
  db: D1Database,
  now: string,
): Promise<JukuSeminarTagFacts[]> {
  const result = await db
    .prepare(
      `SELECT line_account_id, friend_id, cohort,
              MAX(CASE WHEN attended_at IS NOT NULL THEN 1 ELSE 0 END) AS attended,
              MAX(CASE WHEN attended_at IS NULL AND status = 'registered'
                            AND session_start_at < ? THEN 1 ELSE 0 END) AS not_attended,
              MAX(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled
         FROM juku_seminar_registrations
        WHERE deleted_at IS NULL AND cohort IS NOT NULL AND friend_id IS NOT NULL
        GROUP BY line_account_id, friend_id, cohort
        ORDER BY line_account_id, friend_id, cohort`,
    )
    .bind(now)
    .all<JukuSeminarTagFacts>();
  return result.results;
}

export async function getJukuSeminarRegistrationById(
  db: D1Database,
  id: string,
): Promise<JukuSeminarRegistrationRow | null> {
  return db
    .prepare(`SELECT * FROM juku_seminar_registrations WHERE id = ?`)
    .bind(id)
    .first<JukuSeminarRegistrationRow>();
}

export interface JukuSeminarCohortUpdate {
  externalId: string;
  /** 読み取り時の値 (read 値 CAS) */
  expectedSourceUpdatedAt: string;
  expectedCohort: string | null;
  cohort: string | null;
  events: JukuSeminarIntegrityEventInput[];
}

export interface JukuSeminarCohortUpdateInput {
  lineAccountId: string;
  /**
   * 同期開始時に読んだ juku_seminar_sync_config の生値。文の WHERE に入れて
   * 文単位で原子的に検査する — 「事前の読み直し確認 → UPDATE」の 2 手だと、
   * その間に PUT と新 config での再導出が完了しても旧 config の上書きが通る。
   */
  expectedConfigValue: string;
  syncedAt?: string;
  updates: JukuSeminarCohortUpdate[];
}

/**
 * cohort の一括再導出 (要件 C)。適用できなかった external_id を返す
 * (0 行 = 先行した実行が行を進めた / config が差し替わった → 次 tick が再導出する)。
 */
export async function updateJukuSeminarCohorts(
  db: D1Database,
  input: JukuSeminarCohortUpdateInput,
): Promise<{ applied: number; conflicted: string[]; statements: number }> {
  if (input.updates.length === 0) return { applied: 0, conflicted: [], statements: 0 };

  const syncedAt = input.syncedAt ?? jstNow();
  let applied = 0;
  let statements = 0;
  const conflicted: string[] = [];

  for (const group of chunk(input.updates, WRITE_BATCH)) {
    const results = await db.batch(
      group.map((update) =>
        db
          .prepare(
            `UPDATE juku_seminar_registrations
                SET cohort = ?, synced_at = ?,
                    integrity_error = ${appendExpr('integrity_error', update.events)}
              WHERE line_account_id = ? AND external_id = ?
                AND source_updated_at = ? AND cohort IS ?
                AND (SELECT value FROM account_settings
                      WHERE line_account_id = ? AND key = 'juku_seminar_sync_config') = ?`,
          )
          .bind(
            update.cohort,
            syncedAt,
            ...eventBinds(update.events),
            input.lineAccountId,
            update.externalId,
            update.expectedSourceUpdatedAt,
            update.expectedCohort,
            input.lineAccountId,
            input.expectedConfigValue,
          ),
      ),
    );
    statements += group.length;

    for (let i = 0; i < group.length; i++) {
      if ((results[i]?.meta?.changes ?? 0) > 0) applied += 1;
      else conflicted.push(group[i].externalId);
    }
  }

  return { applied, conflicted, statements };
}

/**
 * 遡及 friend 紐づけ (要件 D)。`line_user_id` と `line_account_id` の **両方**が
 * 一致する friend にだけ埋める — 片方だけの一致で紐づけると別 OA の friend に
 * タグを付けてしまい、OA 単位の所有・認可契約が破れる。
 */
export async function resolveJukuSeminarFriends(
  db: D1Database,
  accountId: string,
): Promise<{ resolved: number; statements: number }> {
  const result = await db
    .prepare(
      `UPDATE juku_seminar_registrations AS r
          SET friend_id = (SELECT f.id FROM friends f
                            WHERE f.line_user_id = r.line_user_id
                              AND f.line_account_id = r.line_account_id)
        WHERE r.line_account_id = ? AND r.friend_id IS NULL
          AND EXISTS (SELECT 1 FROM friends f
                       WHERE f.line_user_id = r.line_user_id
                         AND f.line_account_id = r.line_account_id)`,
    )
    .bind(accountId)
    .run();
  return { resolved: result.meta?.changes ?? 0, statements: 1 };
}

/** 事象の追記。行の内容更新を伴わない検知 (手順 8 の tombstone 判定など) 用 */
export async function setJukuSeminarIntegrityError(
  db: D1Database,
  id: string,
  events: JukuSeminarIntegrityEventInput[],
): Promise<{ applied: boolean }> {
  if (events.length === 0) return { applied: false };

  const result = await db
    .prepare(
      `UPDATE juku_seminar_registrations
          SET integrity_error = ${appendExpr('integrity_error', events)}
        WHERE id = ?`,
    )
    .bind(...eventBinds(events), id)
    .run();
  return { applied: (result.meta?.changes ?? 0) > 0 };
}

/**
 * 同期設定の保存 (§2.3)。
 *
 * 「1 取り込み元 = 1 OA」を**書き込み自体で原子化する** — SELECT で他 OA の有無を
 * 見てから保存する 2 手だと、並行 PUT が両方成功し得る。同一 OA の更新は
 * `line_account_id != ?` のガードに掛からないので常に通る。
 * 0 行 = 別 OA が既に設定を持っている (呼び出し側は 409 を返す)。
 */
export async function saveJukuSeminarSyncConfig(
  db: D1Database,
  input: { lineAccountId: string; value: string; now?: string },
): Promise<{ applied: boolean }> {
  const now = input.now ?? jstNow();
  const result = await db
    .prepare(
      `INSERT INTO account_settings (id, line_account_id, key, value, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM account_settings
                           WHERE key = ? AND line_account_id != ?)
       ON CONFLICT (line_account_id, key) DO UPDATE
          SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(
      crypto.randomUUID(),
      input.lineAccountId,
      JUKU_SEMINAR_SYNC_CONFIG_KEY,
      input.value,
      now,
      now,
      JUKU_SEMINAR_SYNC_CONFIG_KEY,
      input.lineAccountId,
    )
    .run();
  return { applied: (result.meta?.changes ?? 0) > 0 };
}

/**
 * 「確認済み」マークの CAS クリア (§10)。無条件 NULL 化だと、画面表示後に同期が
 * 追記した未確認イベントまで消え、その差分は取り込み済みで再検知されない。
 */
export async function clearJukuSeminarIntegrityError(
  db: D1Database,
  id: string,
  expectedError: string,
): Promise<{ applied: boolean }> {
  const result = await db
    .prepare(
      `UPDATE juku_seminar_registrations
          SET integrity_error = NULL
        WHERE id = ? AND integrity_error = ?`,
    )
    .bind(id, expectedError)
    .run();
  return { applied: (result.meta?.changes ?? 0) > 0 };
}
