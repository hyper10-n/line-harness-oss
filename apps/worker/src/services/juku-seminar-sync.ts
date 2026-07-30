/**
 * 集客ファネル — maginavi 説明会申込の定期同期 (実装要件定義書 §4 / Phase 1 §6-4 要件 A〜I)。
 *
 * maginavi 側が正。CRM は読み取り専用のミラーとして取り込み、書き戻さない。
 * env (URL / TOKEN) と `juku_seminar_sync_config` の**両方**が揃った OA だけを
 * 対象にし、どちらか欠け・config 破損は完全 no-op (sync_status キーも作らない —
 * キーがあると画面が「連携停止中」の帯を出す)。
 *
 * 骨格は `juku-diagnosis-sync.ts` と同型 (チェックポイント = 同期開始時刻・
 * 状態記録は read 値 CAS・未開通 no-op)。差分は次の 3 点:
 *   - ページング + 文数予算での**部分完走** (cursor を保存して次 tick が続ける)
 *   - 取り込み境界での日時正規化 (DB 内の TEXT 比較を一貫させる契約)
 *   - integrity 4 事象の検知政策 (行の内容更新と同一文で追記する)
 */

import {
  JUKU_SEMINAR_SYNC_CONFIG_KEY,
  getAccountSetting,
  listJukuSeminarRegistrations,
  observeJukuMilestones,
  rederiveJukuMilestones,
  resolveJukuSeminarFriends,
  toJstString,
  updateJukuSeminarCohorts,
  upsertJukuSeminarRegistrations,
  type JukuMilestoneTarget,
  type JukuSeminarCohortUpdate,
  type JukuSeminarIntegrityEventInput,
  type JukuSeminarRegistrationRow,
  type JukuSeminarStatusCode,
  type JukuSeminarUpsertRow,
} from '@line-crm/db';
import type {
  JukuFunnelStage,
  JukuSeminarCohortWindow,
  JukuSeminarIntegrityEvent,
  JukuSeminarIntegrityEventDetail,
  JukuSeminarSyncConfig,
  JukuSeminarSyncCounts,
  JukuSeminarSyncStatus,
} from '@line-crm/shared';
import {
  createJukuFunnelBudget,
  seminarTagNames,
  type JukuFunnelBudget,
} from './juku-funnel-tags.js';

export const JUKU_SEMINAR_SYNC_STATUS_KEY = 'juku_seminar_sync_status';

/** 前回チェックポイントから戻す幅 (要件 A)。走査中に起きた更新を次回窓に入れる */
const OVERLAP_MS = 60 * 60 * 1000;

const PAGE_LIMIT = 500;

/** fetch 側の暴走安全弁。打ち切りの主役は文数予算 (判断 #8) */
const MAX_PAGES = 60;

/**
 * 1 ページの最悪消費: fetch 1 + 既存行 SELECT 10 (50 id/IN) + tombstone 事実の
 * 一括読み ≤40 (候補 500 件 = 10 チャンク × 4 文) + 書き込み 500 + 余裕。
 * 残余がこれを下回ったら次のページには入らず部分完走にする。
 */
const PAGE_WORST_COST = 560;

const STATUS_CAS_ATTEMPTS = 3;

/** cohort 再導出の read 値 CAS が競合したときの再計算回数 (upsert と同じ規律) */
const COHORT_CAS_RETRIES = 3;

/** export API の応答待ち上限。無応答で invocation 全体を落とさない */
const EXPORT_TIMEOUT_MS = 30_000;

const SEMINAR_STAGES = ['seminar_registered', 'seminar_attended'] as const;

const SEMINAR_STATUSES: readonly JukuSeminarStatusCode[] = ['registered', 'cancelled', 'attended'];

/**
 * milestone の再導出は**帰属の訂正**でのみ走らせる。attended_regression は
 * 状態変化なので参加 milestone は過去のまま維持する (Phase 1 §4-4)。
 */
const ATTRIBUTION_EVENT_TYPES = new Set(['line_user_id_changed', 'tombstone', 'cohort_moved']);

/** worker の Env から必要な 2 つだけを構造的に受ける (index.ts との循環 import を避ける) */
export interface JukuSeminarSyncEnv {
  MAGINAVI_EXPORT_URL?: string;
  MAGINAVI_EXPORT_TOKEN?: string;
}

/** テストが差し替える最小の fetch 面 (Response 全体を組ませない) */
export type JukuSeminarFetcher = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface JukuSeminarSyncOptions {
  now?: Date;
  fetcher?: JukuSeminarFetcher;
  /** juku ブロック共有の文数予算 (§4)。同期 → 自己修復 の順に消費する */
  budget?: JukuFunnelBudget;
}

export interface JukuSeminarSyncResult {
  /** env / config 未設定・config 破損。account_settings へ 1 文も書いていない */
  skipped: boolean;
  /** next=null まで辿って lastSuccessAt を進めた */
  completed: boolean;
  /** 文数予算・ページ上限で打ち切り、cursor を保存して次 tick に続きを渡した */
  partial: boolean;
  lineAccountId: string | null;
  pages: number;
  counts: JukuSeminarSyncCounts;
  /** 予算不足で次 tick に持ち越した cohort 再導出・milestone 観測の件数 */
  deferred: number;
  statements: number;
}

function emptyCounts(): JukuSeminarSyncCounts {
  return { fetched: 0, created: 0, updated: 0, invalid: 0, unassigned: 0, integrity: 0 };
}

// ─── 取り込み境界の正規化 (C2 レビューで確定した契約) ─────────────────────────

/**
 * maginavi 応答の日時を `toJstString` と**同じ表記** (`YYYY-MM-DDTHH:mm:ss.sss+09:00`)
 * に揃える。`aggregateJukuSeminarTagFacts` の不参加判定は `session_start_at < ?` の
 * **TEXT 辞書順**比較なので、`Z` 表記やミリ秒欠けが混ざると時系列と辞書順がずれて
 * 判定を誤る。オフセットが無い入力は契約違反 (Phase 1 §5-3 ①) として null を返す。
 */
export function normalizeJstTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  if (Number.isNaN(ms)) return null;
  return toJstString(new Date(ms));
}

/**
 * `sessionDate` だけは日付 (YYYY-MM-DD)。正規化はしないが、**実在する暦日か**まで
 * 見る (2026-02-31 のような値は形式だけなら通ってしまい、セッション表・日次の
 * 日付キーとして黙って居座る)。
 */
function validSessionDate(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return value;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 応答 1 行の検証 (§4 手順 4)。cohort は呼び出し側が config から埋める */
export function parseSeminarExportRow(
  raw: unknown,
): { row: Omit<JukuSeminarUpsertRow, 'cohort'> } | { error: string } {
  if (typeof raw !== 'object' || raw === null) return { error: 'row is not an object' };
  const source = raw as Record<string, unknown>;
  const id = nonEmptyString(source.id);
  if (!id) return { error: 'id is missing' };

  const lineUserId = nonEmptyString(source.lineUserId);
  const sessionId = nonEmptyString(source.sessionId);
  const sessionDate = validSessionDate(source.sessionDate);
  const sessionStartAt = normalizeJstTimestamp(source.sessionStartAt);
  const registeredAt = normalizeJstTimestamp(source.registeredAt);
  const sourceUpdatedAt = normalizeJstTimestamp(source.updatedAt);
  const status = SEMINAR_STATUSES.includes(source.status as JukuSeminarStatusCode)
    ? (source.status as JukuSeminarStatusCode)
    : null;

  const missing: string[] = [];
  if (!lineUserId) missing.push('lineUserId');
  if (!sessionId) missing.push('sessionId');
  if (!sessionDate) missing.push('sessionDate');
  if (!sessionStartAt) missing.push('sessionStartAt');
  if (!registeredAt) missing.push('registeredAt');
  if (!sourceUpdatedAt) missing.push('updatedAt');
  if (!status) missing.push('status');

  // null 可は attendedAt / deletedAt / cancelledAt の 3 つだけ。非 null なのに
  // 形式が不正なものは素通しせず不正行として扱う
  const attendedAt = source.attendedAt == null ? null : normalizeJstTimestamp(source.attendedAt);
  if (source.attendedAt != null && attendedAt === null) missing.push('attendedAt');
  const deletedAt = source.deletedAt == null ? null : normalizeJstTimestamp(source.deletedAt);
  if (source.deletedAt != null && deletedAt === null) missing.push('deletedAt');

  if (missing.length > 0) return { error: `${id}: invalid ${missing.join(', ')}` };

  return {
    row: {
      externalId: id,
      lineUserId: lineUserId!,
      sessionId: sessionId!,
      sessionDate: sessionDate!,
      sessionStartAt: sessionStartAt!,
      status: status!,
      attendedAt,
      registeredAt: registeredAt!,
      deletedAt,
      sourceUpdatedAt: sourceUpdatedAt!,
    },
  };
}

// ─── 同期設定 (§2.3) ────────────────────────────────────────────────────────

/**
 * 保存済み config の読み取り。**破損は null = 未設定扱い**にする (500 にしない —
 * ダッシュボードは configBroken の警告帯で可視化する)。
 * 保存時の検証 (期間重複の拒否) は PUT 側が持つ。ここは読み取りの防御。
 */
export function parseJukuSeminarSyncConfig(raw: string | null): JukuSeminarSyncConfig | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const cohorts = (parsed as { cohorts?: unknown }).cohorts;
  if (!Array.isArray(cohorts)) return null;

  const windows: JukuSeminarCohortWindow[] = [];
  for (const entry of cohorts) {
    if (typeof entry !== 'object' || entry === null) return null;
    const source = entry as Record<string, unknown>;
    const cohort = nonEmptyString(source.cohort);
    const from = normalizeJstTimestamp(source.from);
    const to = normalizeJstTimestamp(source.to);
    if (!cohort || !from || !to || Date.parse(from) >= Date.parse(to)) return null;
    windows.push({ cohort, from, to });
  }
  return { cohorts: windows };
}

/** JST の半開区間 [from, to) で期を決める (Phase 1 §6-2)。該当なしは NULL */
export function resolveSeminarCohort(
  windows: JukuSeminarCohortWindow[],
  sessionStartAt: string,
): string | null {
  const at = Date.parse(sessionStartAt);
  if (Number.isNaN(at)) return null;
  for (const window of windows) {
    if (at >= Date.parse(window.from) && at < Date.parse(window.to)) return window.cohort;
  }
  return null;
}

// ─── 同期状態 (§2.3 の世代単調 CAS) ──────────────────────────────────────────

export function parseJukuSeminarSyncStatus(raw: string | null): JukuSeminarSyncStatus {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as JukuSeminarSyncStatus) : {};
  } catch {
    return {};
  }
}

/** 未記録・parse 不能は -Infinity (どの世代よりも古い) として比較する */
function generationOf(value: string | null | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const at = Date.parse(value);
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
}

type StatusWriteKind = 'complete' | 'partial' | 'error';

/**
 * 状態の記録 (§2.3)。読んだ値を条件にした CAS + **世代の単調条件**で、古い並行実行が
 * 新しい状態を巻き戻せないようにする:
 *   - 完走: scanStartedAt >= max(保存 lastSuccessAt, 保存 scanStartedAt)
 *   - 部分完走: scanStartedAt >= 保存 scanStartedAt **かつ** > 保存 lastSuccessAt
 *     (等号を許すと、完走が lastSuccessAt を書いた後に同世代の並行継続が部分状態を
 *      再導入できてしまう)
 *   - 失敗記録: 世代条件なし (チェックポイントに影響しない)
 */
async function recordSeminarSyncStatus(
  db: D1Database,
  accountId: string,
  kind: StatusWriteKind,
  patch: JukuSeminarSyncStatus,
  scanStartedAt: string,
): Promise<{ applied: boolean; statements: number }> {
  // 再試行の回数だけ読み書きするので、固定値で計上せず実消費を返す
  let statements = 0;
  for (let attempt = 0; attempt < STATUS_CAS_ATTEMPTS; attempt++) {
    const raw = await getAccountSetting(db, accountId, JUKU_SEMINAR_SYNC_STATUS_KEY);
    statements += 1;
    const stored = parseJukuSeminarSyncStatus(raw);
    const generation = generationOf(scanStartedAt);

    if (kind === 'complete') {
      const floor = Math.max(generationOf(stored.lastSuccessAt), generationOf(stored.scanStartedAt));
      if (generation < floor) return { applied: false, statements };
    } else if (kind === 'partial') {
      if (generation < generationOf(stored.scanStartedAt)) return { applied: false, statements };
      if (generation <= generationOf(stored.lastSuccessAt)) return { applied: false, statements };
    }

    const next = JSON.stringify({ ...stored, ...patch });
    const now = toJstString(new Date());
    const result = await db
      .prepare(
        `INSERT INTO account_settings (id, line_account_id, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (line_account_id, key) DO UPDATE
            SET value = excluded.value, updated_at = excluded.updated_at
          WHERE account_settings.value = ?`,
      )
      .bind(crypto.randomUUID(), accountId, JUKU_SEMINAR_SYNC_STATUS_KEY, next, now, now, raw)
      .run();
    statements += 1;
    if ((result.meta?.changes ?? 0) > 0) return { applied: true, statements };
    // 0 行 = 読んでから書くまでに他の実行が更新した。読み直してやり直す
  }
  return { applied: false, statements };
}

// ─── integrity 事象 (§4 手順 5) ──────────────────────────────────────────────

interface TombstoneFacts {
  /** tombstone 時点でその人が持っていた説明会タグ ((a) の根拠) */
  tags: string[];
  /** その行が milestone の根拠だった ((b) の根拠) */
  wasMilestoneEvidence: boolean;
  /** (b) のとき、tombstone で変化・消失する stage (人が理由を追えるように記録する) */
  milestoneStages: JukuFunnelStage[];
}

function earliest(values: Array<string | null | undefined>): string | null {
  let best: { value: string; at: number } | null = null;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (Number.isNaN(at)) continue;
    if (best === null || at < best.at) best = { value, at };
  }
  return best?.value ?? null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Fisher-Yates。元配列は変更しない (呼び出し元と共有される配列を守る) */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * tombstone 記録の根拠を**取り込みの前に**集める。
 *
 * `deriveEvents` は read 値 CAS の再試行ループの中で呼ばれるので DB を触れない。
 * 判定に必要な「人のタグ」「milestone の根拠性」は事実であって previous に依存
 * しないため、先に集めておけば再試行しても同じ答えになる。
 *
 * **読みは候補ごとではなく一括**にする: 1 件 3 文だと、まとめて取り消された
 * ページ (最大 500 行) だけで予算どころか invocation の subrequest 上限を超える。
 * チャンクは 50 件 (line_account_id 1 個 + 50 = 51 bind で D1 の 100 bind 内)。
 */
async function collectTombstoneFacts(
  db: D1Database,
  accountId: string,
  rows: JukuSeminarUpsertRow[],
  spend: (statements: number) => void,
): Promise<Map<string, TombstoneFacts>> {
  const facts = new Map<string, TombstoneFacts>();
  const candidates = rows.filter((row) => row.deletedAt !== null);
  if (candidates.length === 0) return facts;

  const existing = new Map<string, JukuSeminarRegistrationRow>();
  for (const ids of chunk(
    candidates.map((row) => row.externalId),
    50,
  )) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `SELECT * FROM juku_seminar_registrations
          WHERE line_account_id = ? AND external_id IN (${placeholders})`,
      )
      .bind(accountId, ...ids)
      .all<JukuSeminarRegistrationRow>();
    spend(1);
    for (const row of result.results) existing.set(row.external_id, row);
  }

  // 事象は「deleted_at null → 非 null の出現」。新規行・既に tombstone の行は対象外。
  // cohort が無い行はタグも milestone も持ち得ないのでどちらの根拠にもならない
  const transitions = candidates
    .map((candidate) => existing.get(candidate.externalId))
    .filter(
      (previous): previous is JukuSeminarRegistrationRow =>
        previous !== undefined && previous.deleted_at === null && previous.cohort !== null,
    );
  if (transitions.length === 0) return facts;

  // (a) その人が持つ説明会タグ。期ごとの 4 種との照合は TS 側で行う
  // (期を跨いだ候補が混ざるので、名前を bind で列挙すると 100 bind を超える)
  const tagsByFriend = new Map<string, string[]>();
  const friendIds = [...new Set(transitions.map((row) => row.friend_id).filter(Boolean))] as string[];
  for (const ids of chunk(friendIds, 50)) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `SELECT ft.friend_id, t.name FROM friend_tags ft
           JOIN tags t ON t.id = ft.tag_id
          WHERE ft.friend_id IN (${placeholders}) AND t.name LIKE '説明会%'`,
      )
      .bind(...ids)
      .all<{ friend_id: string; name: string }>();
    spend(1);
    for (const row of result.results) {
      const list = tagsByFriend.get(row.friend_id) ?? [];
      list.push(row.name);
      tagsByFriend.set(row.friend_id, list);
    }
  }

  const lineUserIds = [...new Set(transitions.map((row) => row.line_user_id))];

  // (b) 同じ人 × 期の有効行 (tombstone 反映後の再計算に使う)
  const activeByKey = new Map<
    string,
    Array<{ external_id: string; registered_at: string; attended_at: string | null }>
  >();
  for (const ids of chunk(lineUserIds, 50)) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `SELECT external_id, line_user_id, cohort, registered_at, attended_at
           FROM juku_seminar_registrations
          WHERE line_account_id = ? AND deleted_at IS NULL AND cohort IS NOT NULL
            AND line_user_id IN (${placeholders})`,
      )
      .bind(accountId, ...ids)
      .all<{
        external_id: string;
        line_user_id: string;
        cohort: string;
        registered_at: string;
        attended_at: string | null;
      }>();
    spend(1);
    for (const row of result.results) {
      const key = `${row.line_user_id}\u0000${row.cohort}`;
      const list = activeByKey.get(key) ?? [];
      list.push(row);
      activeByKey.set(key, list);
    }
  }

  // (b) 現在の milestone 値
  const milestoneByKey = new Map<string, string>();
  for (const ids of chunk(lineUserIds, 50)) {
    const placeholders = ids.map(() => '?').join(', ');
    const result = await db
      .prepare(
        `SELECT cohort, stage, subject_key, reached_at FROM juku_funnel_milestones
          WHERE line_account_id = ? AND stage IN ('seminar_registered', 'seminar_attended')
            AND subject_key IN (${placeholders})`,
      )
      .bind(accountId, ...ids)
      .all<{ cohort: string; stage: string; subject_key: string; reached_at: string }>();
    spend(1);
    for (const row of result.results) {
      milestoneByKey.set(`${row.subject_key}\u0000${row.cohort}\u0000${row.stage}`, row.reached_at);
    }
  }

  // **同一バッチで tombstone 化する行はすべて残存から外す**。自分だけを除くと、
  // 同じページで同時に取り消された 2 行が互いをアリバイにして「milestone は動かない」
  // と判定し、根拠喪失を両方とも見逃す
  const tombstoning = new Set(candidates.map((candidate) => candidate.externalId));

  for (const previous of transitions) {
    const cohort = previous.cohort!;
    const names = seminarTagNames(cohort);
    const cohortTags = new Set([names.applied, names.attended, names.notAttended, names.cancelled]);
    const tags = (previous.friend_id ? tagsByFriend.get(previous.friend_id) ?? [] : []).filter(
      (name) => cohortTags.has(name),
    );

    // tombstone 反映後 = 取り消される行を除いた残存有効行からの再計算。
    // 現在の milestone 値が消失・変化するなら、その行が根拠だった
    const remaining = (activeByKey.get(`${previous.line_user_id}\u0000${cohort}`) ?? []).filter(
      (row) => !tombstoning.has(row.external_id),
    );
    const after: Record<string, string | null> = {
      seminar_registered: earliest(remaining.map((row) => row.registered_at)),
      seminar_attended: earliest(remaining.map((row) => row.attended_at)),
    };

    // どの stage が動くかまで記録する — friend 未解決でタグが空の行が「なぜ
    // integrity に出ているか」を人が判断できるようにする
    const milestoneStages: JukuFunnelStage[] = [];
    for (const stage of SEMINAR_STAGES) {
      const current = milestoneByKey.get(`${previous.line_user_id}\u0000${cohort}\u0000${stage}`);
      if (current === undefined) continue;
      const next = after[stage];
      if (next === null || Date.parse(next) !== Date.parse(current)) milestoneStages.push(stage);
    }

    if (tags.length === 0 && milestoneStages.length === 0) continue;
    facts.set(previous.external_id, {
      tags,
      wasMilestoneEvidence: milestoneStages.length > 0,
      milestoneStages,
    });
  }

  return facts;
}

/**
 * 新旧から事象を導出する政策 (同期側が持つ — db 層は JSON として追記するだけ)。
 *
 * detail には**必ず lineUserId と cohort を旧・新の両方**入れる: 手順 8 の再導出
 * target は「未解消イベント全体と現在値に現れる lineUserId × cohort の直積」で
 * 作るため、旧値が欠けると複合訂正 (ID と期が同時に動く) で移送元が残る。
 */
function makeDeriveEvents(
  detectedAt: string,
  tombstoneFacts: Map<string, TombstoneFacts>,
): (
  previous: JukuSeminarRegistrationRow,
  next: JukuSeminarUpsertRow,
) => JukuSeminarIntegrityEventInput[] {
  return (previous, next) => {
    const events: JukuSeminarIntegrityEventInput[] = [];
    // 手順 5 の UPDATE は cohort に触らない (手順 6 が持つ) ので、この時点の
    // 行の cohort は previous のまま
    const base: JukuSeminarIntegrityEventDetail = {
      externalId: next.externalId,
      lineUserId: next.lineUserId,
      previousLineUserId: previous.line_user_id,
      cohort: previous.cohort,
      previousCohort: previous.cohort,
    };

    // 参加後退。参加判定の正は attended_at なので status のみの変化は対象外
    if (previous.attended_at !== null && next.attendedAt === null) {
      events.push({
        type: 'attended_regression',
        detectedAt,
        detail: {
          ...base,
          previousAttendedAt: previous.attended_at,
          previousStatus: previous.status,
          status: next.status,
        },
      });
    }

    if (previous.line_user_id !== next.lineUserId) {
      events.push({
        type: 'line_user_id_changed',
        detectedAt,
        detail: { ...base, previousFriendId: previous.friend_id },
      });
    }

    if (previous.deleted_at === null && next.deletedAt !== null) {
      const facts = tombstoneFacts.get(next.externalId);
      // 「タグまたは milestone の根拠だった」行だけを記録する (Phase 1 §5-3 ⑤)。
      // どちら側の根拠で拾ったかを detail に残す — friend 未解決で tags が空の行が
      // なぜ出ているかを、人が画面だけで判断できるようにする
      if (facts) {
        events.push({
          type: 'tombstone',
          detectedAt,
          detail: {
            ...base,
            tags: facts.tags,
            milestoneEvidence: facts.wasMilestoneEvidence,
            milestoneStages: facts.milestoneStages,
          },
        });
      }
    }

    return events;
  };
}

export function parseSeminarIntegrityEvents(raw: string | null): JukuSeminarIntegrityEvent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is JukuSeminarIntegrityEvent =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as { type?: unknown }).type === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * 未解消の integrity から milestone 再導出の target を作る (§4 手順 8 / §10 で共有)。
 *
 * 直積にするのは、line_user_id と cohort が同時 (または未解消のまま順次) に動いた
 * ときに `旧ID × 旧cohort` の組が和集合から漏れて移送元が残るため。再導出は
 * 決定的・冪等なので過剰生成は無害。cohort の NULL は除外する (milestone の
 * cohort は NOT NULL = 期未割り当ての行は milestone を持たない)。
 */
export function seminarRederiveTargets(row: {
  line_user_id: string;
  cohort: string | null;
  integrity_error: string | null;
}): JukuMilestoneTarget[] {
  const events = parseSeminarIntegrityEvents(row.integrity_error);
  if (!events.some((event) => ATTRIBUTION_EVENT_TYPES.has(event.type))) return [];

  const lineUserIds = new Set<string>([row.line_user_id]);
  const cohorts = new Set<string>();
  if (row.cohort) cohorts.add(row.cohort);

  for (const event of events) {
    const detail = (event.detail ?? {}) as JukuSeminarIntegrityEventDetail;
    for (const value of [detail.lineUserId, detail.previousLineUserId]) {
      if (typeof value === 'string' && value !== '') lineUserIds.add(value);
    }
    for (const value of [detail.cohort, detail.previousCohort]) {
      if (typeof value === 'string' && value !== '') cohorts.add(value);
    }
  }

  const targets: JukuMilestoneTarget[] = [];
  for (const cohort of cohorts) {
    for (const subjectKey of lineUserIds) {
      for (const stage of SEMINAR_STAGES) targets.push({ cohort, stage, subjectKey });
    }
  }
  return targets;
}

// ─── export API の呼び出し ───────────────────────────────────────────────────

interface ExportPage {
  registrations: unknown[];
  next: string | null;
}

function buildExportUrl(
  base: string,
  params: { cursor: string | null; updatedSince: string | null },
): string {
  const url = new URL(base);
  if (params.cursor) {
    // cursor は updated_since と limit を内包する (Phase 1 §5-3 ③)
    url.searchParams.set('cursor', params.cursor);
    return url.toString();
  }
  if (params.updatedSince) url.searchParams.set('updated_since', params.updatedSince);
  url.searchParams.set('limit', String(PAGE_LIMIT));
  return url.toString();
}

function parseExportPage(payload: unknown): ExportPage {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('maginavi export returned a non-object body');
  }
  const source = payload as Record<string, unknown>;
  if (!Array.isArray(source.registrations)) {
    throw new Error('maginavi export returned no registrations array');
  }
  // **欠落を null と同一視しない**: 続きがあるのにフィールドを落とした応答を
  // 「完走」と読むと、その先のページを二度と取らずチェックポイントが進む
  if (!('next' in source)) {
    throw new Error('maginavi export omitted the next cursor');
  }
  const next = source.next;
  if (next !== null && typeof next !== 'string') {
    throw new Error('maginavi export returned an invalid next cursor');
  }
  return { registrations: source.registrations, next };
}

// ─── 同期本体 ────────────────────────────────────────────────────────────────

/**
 * 説明会申込の定期同期 (6h tick)。1 実行 = 1 OA (config キーを持つ OA)。
 *
 * 失敗時は lastError を記録して **throw する** (診断 sync と同じ形。呼び出し元の
 * tick が console.error で拾う)。チェックポイントは進めないので、次回が同じ窓を
 * 取り直す。
 */
export async function syncJukuSeminarRegistrations(
  db: D1Database,
  env: JukuSeminarSyncEnv,
  options: JukuSeminarSyncOptions = {},
): Promise<JukuSeminarSyncResult> {
  const budget = options.budget ?? createJukuFunnelBudget();
  const counts = emptyCounts();
  let statements = 0;
  let deferred = 0;
  const spend = (n: number): void => {
    budget.consume(n);
    statements += n;
  };
  const skippedResult = (): JukuSeminarSyncResult => ({
    skipped: true,
    completed: false,
    partial: false,
    lineAccountId: null,
    pages: 0,
    counts,
    deferred,
    statements,
  });

  const exportUrl = env.MAGINAVI_EXPORT_URL?.trim();
  const token = env.MAGINAVI_EXPORT_TOKEN?.trim();
  // 未設定 = 完全 no-op。sync_status キーも作らない (作ると画面が帯を出す)
  if (!exportUrl || !token) return skippedResult();

  const now = options.now ?? new Date();
  const syncStartedAt = toJstString(now);

  // config キーを持つ OA が取り込み先。1 組の URL/TOKEN は 1 OA に対応する
  const configRows = await db
    .prepare(
      `SELECT line_account_id, value FROM account_settings
        WHERE key = ? ORDER BY line_account_id`,
    )
    .bind(JUKU_SEMINAR_SYNC_CONFIG_KEY)
    .all<{ line_account_id: string; value: string }>();
  spend(1);

  if (configRows.results.length === 0) return skippedResult();

  if (configRows.results.length > 1) {
    // 取り込み先が一意に決まらない設定エラー。どの OA の画面でも気づけるよう
    // config を持つ全 OA に記録し、チェックポイントは据え置く
    const ids = configRows.results.map((row) => row.line_account_id);
    const message = `${JUKU_SEMINAR_SYNC_CONFIG_KEY} が複数の OA に設定されています: ${ids.join(', ')}`;
    for (const accountId of ids) {
      await recordSeminarSyncStatus(
        db,
        accountId,
        'error',
        { lastErrorAt: syncStartedAt, lastError: message },
        syncStartedAt,
      );
      spend(2);
    }
    throw new Error(message);
  }

  const accountId = configRows.results[0].line_account_id;
  const rawConfig = configRows.results[0].value;
  const config = parseJukuSeminarSyncConfig(rawConfig);
  // 破損は未設定と同じ扱い (500 にしない — 画面が configBroken の帯を出す)
  if (!config) return skippedResult();

  const fetcher = options.fetcher ?? ((url, init) => fetch(url, init));
  const stored = parseJukuSeminarSyncStatus(
    await getAccountSetting(db, accountId, JUKU_SEMINAR_SYNC_STATUS_KEY),
  );
  spend(1);

  // 走査世代。継続中は引き継ぐ (完走時に lastSuccessAt へ書く値)
  const resuming = Boolean(stored.partialCursor);
  const scanStartedAt = resuming ? stored.scanStartedAt || syncStartedAt : syncStartedAt;

  // 取得窓 (要件 A)。部分完走の続きは cursor そのもので再開する —
  // 時刻だけの再開だと、同一 updatedAt の行がページ上限を超えたとき毎回同じ
  // 先頭に戻って恒久的に到達不能になる
  // 保存値が読めなければ全量から取り直す (窓を狭める方向に倒すと取りこぼす)
  const lastSuccessMs = generationOf(stored.lastSuccessAt);
  const initialUpdatedSince = resuming
    ? (stored.partialUpdatedSince ?? null)
    : Number.isFinite(lastSuccessMs)
      ? toJstString(new Date(lastSuccessMs - OVERLAP_MS))
      : null;

  let cursor: string | null = stored.partialCursor ?? null;
  let updatedSince = initialUpdatedSince;
  let fallbackUsed = false;
  let pages = 0;
  let partial = false;
  let completed = false;
  /** 今回の要求に使った cursor。config 差し替えでこのページから再開するのに使う */
  let requestCursor: string | null = null;
  /** config 差し替えによる繰り延べ (エラーではない — lastError を立てない) */
  let quietPartial = false;
  let lastProcessedUpdatedAt: string | null = null;
  const invalidRows: string[] = [];

  try {
    for (;;) {
      if (pages >= MAX_PAGES) {
        partial = true;
        break;
      }
      // 1 ページの最悪値を確保できないなら、そこまでを確定して部分完走にする
      if (budget.remaining < PAGE_WORST_COST) {
        partial = true;
        break;
      }

      requestCursor = cursor;
      const response = await fetcher(buildExportUrl(exportUrl, { cursor, updatedSince }), {
        headers: { Authorization: `Bearer ${token}` },
        // 上流が無応答のまま掴み続けると invocation 全体 (同居 cron 群を含む) が死ぬ
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      spend(1);

      if (response.status === 400 && cursor !== null && !fallbackUsed) {
        // cursor 無効 / 期限切れ。cursor を捨てて時刻窓で取り直す (同一実行内 1 回だけ)。
        // 起点は「今回処理できた最後の行の updatedAt」→ 無ければ保存済みの
        // partialUpdatedSince → 無ければ元の窓。既読ページの再走は完全同一の行を
        // 書かない比較で文数をほぼ消費しない
        fallbackUsed = true;
        updatedSince = lastProcessedUpdatedAt ?? initialUpdatedSince;
        cursor = null;
        continue;
      }
      if (!response.ok) {
        throw new Error(`maginavi export responded ${response.status}`);
      }

      const page = parseExportPage(await response.json());
      pages += 1;
      counts.fetched += page.registrations.length;

      const rows: JukuSeminarUpsertRow[] = [];
      for (const raw of page.registrations) {
        const parsed = parseSeminarExportRow(raw);
        if ('error' in parsed) {
          invalidRows.push(parsed.error);
          continue;
        }
        rows.push({
          ...parsed.row,
          // INSERT 時点で cohort を書く (初回割り当てを手順 6 の「変更」と誤検知しない)
          cohort: resolveSeminarCohort(config.cohorts, parsed.row.sessionStartAt),
        });
        lastProcessedUpdatedAt = parsed.row.sourceUpdatedAt;
      }

      if (rows.length > 0) {
        const tombstoneFacts = await collectTombstoneFacts(db, accountId, rows, spend);
        const upserted = await upsertJukuSeminarRegistrations(db, accountId, rows, {
          syncedAt: syncStartedAt,
          deriveEvents: makeDeriveEvents(syncStartedAt, tombstoneFacts),
          // §14-2 Z-1: 旧 config を握った実行が新規行を旧 cohort で挿入しないように
          configGuard: { lineAccountId: accountId, expectedConfigValue: rawConfig },
          // 再試行込みで数百〜数千文になり得るので**逐次**計上する。合計を最後に
          // 引くと、その間は予算を見ないまま走り切ってしまう
          onStatements: spend,
        });
        counts.created += upserted.created;
        // 内容更新と watermark だけの前進はどちらも「行を進めた」ので合算する
        counts.updated += upserted.updated + upserted.watermarkOnly;

        if (upserted.configChanged) {
          // config が差し替わって挿入できなかった (§14-2 Z-1)。次 tick が新 config で
          // 入れるので**エラーにしない** — ただし `page.next` へ進めると未挿入の行が
          // 窓から漏れるので、**このページの要求 cursor で**再開させる
          cursor = requestCursor;
          quietPartial = true;
          partial = true;
          break;
        }
        if (upserted.unresolved.length > 0) {
          // 書けなかった行がある = このままチェックポイントを進めると、source が
          // 再更新されない限り次回窓から漏れて永久に欠落する (要件 A)
          throw new Error(
            `${upserted.unresolved.length} row(s) could not be written: ${upserted.unresolved
              .slice(0, 5)
              .join(', ')}`,
          );
        }
      }

      cursor = page.next;
      if (cursor === null) {
        completed = true;
        break;
      }
    }

    // 失敗経路でも記録できるよう、ここで確定させる (§2.3 の invalid 欄)
    counts.invalid = invalidRows.length;

    // ── 手順 6: cohort の全行再導出 (要件 C) ──
    // 0 行 (read 値 CAS の負け = 先行した実行が行を進めた) は読み直して再計算・
    // 再試行する (upsert と同じ規律)。config 差し替えによる 0 行は再試行しても
    // 通らないので次 tick の新 config 実行に譲る
    let cohortRetry: Set<string> | null = null;
    for (let attempt = 0; attempt <= COHORT_CAS_RETRIES; attempt++) {
      const allRows = await listJukuSeminarRegistrations(db, { lineAccountId: accountId });
      spend(1);
      const cohortUpdates: JukuSeminarCohortUpdate[] = [];
      for (const row of allRows) {
        if (cohortRetry !== null && !cohortRetry.has(row.external_id)) continue;
        const next = resolveSeminarCohort(config.cohorts, row.session_start_at);
        if (next === row.cohort) continue;
        cohortUpdates.push({
          externalId: row.external_id,
          expectedSourceUpdatedAt: row.source_updated_at,
          expectedCohort: row.cohort,
          cohort: next,
          // 初回割り当て (NULL → 値) は事象ではない。値 → 別値 / 値 → NULL だけ
          events:
            row.cohort === null
              ? []
              : [
                  {
                    type: 'cohort_moved',
                    detectedAt: syncStartedAt,
                    detail: {
                      externalId: row.external_id,
                      lineUserId: row.line_user_id,
                      previousLineUserId: row.line_user_id,
                      cohort: next,
                      previousCohort: row.cohort,
                    } satisfies JukuSeminarIntegrityEventDetail,
                  },
                ],
        });
      }
      if (cohortUpdates.length === 0) break;

      // 予算内に収まる分だけ適用する。残りは次 tick の全行再導出が拾う (要件 C は
      // 「次の同期で反映される」契約なので、持ち越しは仕様どおり)
      const applicable = Math.max(0, Math.min(cohortUpdates.length, budget.remaining - 8));
      const truncated = applicable < cohortUpdates.length;
      deferred += cohortUpdates.length - applicable;
      if (applicable === 0) break;

      const applyResult = await updateJukuSeminarCohorts(db, {
        lineAccountId: accountId,
        expectedConfigValue: rawConfig,
        syncedAt: syncStartedAt,
        updates: cohortUpdates.slice(0, applicable),
      });
      spend(applyResult.statements);
      if (truncated || applyResult.conflicted.length === 0) break;

      // config が差し替わっていれば再試行は無駄 (どの文も 0 行になる)
      const currentConfig = await getAccountSetting(db, accountId, JUKU_SEMINAR_SYNC_CONFIG_KEY);
      spend(1);
      if (currentConfig !== rawConfig) {
        deferred += applyResult.conflicted.length;
        break;
      }
      cohortRetry = new Set(applyResult.conflicted);
      if (attempt === COHORT_CAS_RETRIES) deferred += applyResult.conflicted.length;
    }

    // ── 手順 7: 遡及 friend 紐づけ (要件 D) ──
    if (budget.remaining > 0) {
      const resolved = await resolveJukuSeminarFriends(db, accountId);
      spend(resolved.statements);
    }

    // ── 手順 8: milestone 観測 + 訂正追随 (要件 I) ──
    const activeRows = await listJukuSeminarRegistrations(db, {
      lineAccountId: accountId,
      activeOnly: true,
      cohortAssigned: true,
    });
    spend(1);
    const observations = buildSeminarObservations(activeRows);
    if (observations.length > 0) {
      // **差分だけを観測する**: 既存 milestone を 1 文で読み、新規 or より早い値に
      // なる entry だけ渡す。observeJukuMilestones は earlier-only なので結果は同じで、
      // 定常状態の消費が 0 文になる (取り込み済み行数に比例した消費を毎 tick 焼かない)
      const known = await readSeminarMilestoneValues(db, accountId);
      spend(1);
      const changed = observations.filter((entry) => {
        const current = known.get(`${entry.subjectKey}\u0000${entry.cohort}\u0000${entry.stage}`);
        return current === undefined || Date.parse(entry.reachedAt) < Date.parse(current);
      });

      // **残余の半分は下流 (自己修復) に残す**。使い切ると self-heal の着手ゲート
      // (pending 回収 11 文・付与 7 文/件) が毎 tick すべて落ちて修復が止まる。
      // 打ち切る前にシャッフルするのは、観測対象を毎回全行から作り直すため —
      // 安定順のまま前方だけ処理すると尾側が永久に観測されない
      const applicable = Math.min(changed.length, Math.floor(budget.remaining / 2));
      deferred += changed.length - applicable;
      if (applicable > 0) {
        const observed = await observeJukuMilestones(
          db,
          accountId,
          shuffled(changed).slice(0, applicable),
        );
        spend(observed.statements);
      }
    }

    const flagged = await listJukuSeminarRegistrations(db, {
      lineAccountId: accountId,
      withIntegrityError: true,
    });
    spend(1);
    const targets = dedupeMilestoneTargets(flagged.flatMap((row) => seminarRederiveTargets(row)));
    if (targets.length > 0) {
      // **1 target ごとに着手判定する**。all-or-nothing だと、target 数が予算を
      // 超えた tick では 1 件も進まないまま毎回同じ判断を繰り返す。
      // 1 target = 最低 3 文 (現値読み + 根拠計算 + 書き込み) + CAS 再試行の余裕で 4
      let unresolvedTargets = 0;
      for (const [index, target] of shuffled(targets).entries()) {
        if (budget.remaining < 4) {
          deferred += targets.length - index;
          break;
        }
        const rederived = await rederiveJukuMilestones(db, accountId, [target]);
        spend(rederived.statements);
        unresolvedTargets += rederived.unresolved;
      }
      if (unresolvedTargets > 0) {
        console.warn(`[juku-seminar-sync] rederive unresolved: ${unresolvedTargets} target(s)`);
      }
    }

    // ── 手順 9: チェックポイント (要件 H) ──
    counts.unassigned = await countRows(db, accountId, 'cohort IS NULL', spend);
    counts.integrity = await countRows(db, accountId, 'integrity_error IS NOT NULL', spend);

    if (invalidRows.length > 0) {
      // 契約違反の行は 1 件でも同期失敗。正常行の upsert と派生処理は済ませた上で
      // lastSuccessAt は進めない (スキップして進めると、その行は source が再更新
      // されない限り次回窓から漏れて永久に欠落する)
      throw new Error(`invalid rows: ${invalidRows.slice(0, 5).join(' / ')}`);
    }

    if (completed) {
      const recorded = await recordSeminarSyncStatus(
        db,
        accountId,
        'complete',
        {
          lastSuccessAt: scanStartedAt,
          lastError: null,
          lastErrorAt: null,
          lastCounts: counts,
          partialCursor: null,
          partialUpdatedSince: null,
          scanStartedAt: null,
        },
        scanStartedAt,
      );
      spend(recorded.statements);
      // 古い世代の実行だった (新しい成功が既にある)。巻き戻さないのが正しいので
      // 致命ではないが、無言にはしない
      if (!recorded.applied) {
        console.warn('[juku-seminar-sync] checkpoint skipped: newer state already recorded');
      }
    } else {
      // 部分完走: 走査状態 3 欄のみ。lastSuccessAt は据え置く
      // config 差し替えによる繰り延べは失敗ではないので stalled 判定にも掛けない
      const stalled =
        !quietPartial &&
        fallbackUsed &&
        resuming &&
        generationOf(lastProcessedUpdatedAt) <= generationOf(stored.partialUpdatedSince);
      const recorded = await recordSeminarSyncStatus(
        db,
        accountId,
        'partial',
        {
          partialCursor: cursor,
          partialUpdatedSince: lastProcessedUpdatedAt ?? stored.partialUpdatedSince ?? null,
          scanStartedAt,
          lastCounts: counts,
          // fallback の再走が前回から前進していない。これ以上は自動で進めないので
          // 人に渡す (部分チェックポイントの保存とは両立させる)
          ...(stalled
            ? {
                lastErrorAt: syncStartedAt,
                lastError: 'resume stalled: fallback による再走が前進していません',
              }
            : {}),
        },
        scanStartedAt,
      );
      spend(recorded.statements);
      partial = true;
      if (!recorded.applied) {
        console.warn('[juku-seminar-sync] partial checkpoint skipped: newer state already recorded');
      }
    }

    return {
      skipped: false,
      completed,
      partial,
      lineAccountId: accountId,
      pages,
      counts,
      deferred,
      statements,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 失敗記録は世代条件なし。マージなので部分完走の走査状態と lastSuccessAt は保たれる。
    // **取得できた分の件数も残す** — invalid はこの経路でしか観測できない (§2.3)
    const recorded = await recordSeminarSyncStatus(
      db,
      accountId,
      'error',
      {
        lastErrorAt: syncStartedAt,
        lastError: message,
        ...(counts.fetched > 0 ? { lastCounts: counts } : {}),
      },
      scanStartedAt,
    );
    spend(recorded.statements);
    throw err;
  }
}

/**
 * 有効行 (tombstone 除外・cohort 確定) から (line_user_id, cohort) ごとの初到達を作る。
 * **friend 解決は要らない** — 主体は line_user_id なので、未解決者も日次に載る
 * (Phase 1 要件 I)。
 */
export function buildSeminarObservations(
  rows: JukuSeminarRegistrationRow[],
): Array<{ cohort: string; stage: string; subjectKey: string; reachedAt: string }> {
  interface Group {
    cohort: string;
    lineUserId: string;
    registeredAt: string | null;
    attendedAt: string | null;
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (row.cohort === null || row.deleted_at !== null) continue;
    const key = `${row.line_user_id}\u0000${row.cohort}`;
    const group =
      groups.get(key) ??
      ({ cohort: row.cohort, lineUserId: row.line_user_id, registeredAt: null, attendedAt: null } satisfies Group);
    groups.set(key, group);
    group.registeredAt = earliest([group.registeredAt, row.registered_at]);
    group.attendedAt = earliest([group.attendedAt, row.attended_at]);
  }

  const entries: Array<{ cohort: string; stage: string; subjectKey: string; reachedAt: string }> =
    [];
  for (const group of groups.values()) {
    if (group.registeredAt) {
      entries.push({
        cohort: group.cohort,
        stage: 'seminar_registered',
        subjectKey: group.lineUserId,
        reachedAt: group.registeredAt,
      });
    }
    if (group.attendedAt) {
      entries.push({
        cohort: group.cohort,
        stage: 'seminar_attended',
        subjectKey: group.lineUserId,
        reachedAt: group.attendedAt,
      });
    }
  }
  return entries;
}

/**
 * 既存の説明会 milestone を 1 文で読む (差分観測の材料 — 手順 8)。
 * account 単位なのでチャンク不要 (bind は 1 個)。
 */
async function readSeminarMilestoneValues(
  db: D1Database,
  accountId: string,
): Promise<Map<string, string>> {
  const rows = await db
    .prepare(
      `SELECT cohort, stage, subject_key, reached_at FROM juku_funnel_milestones
        WHERE line_account_id = ? AND stage IN ('seminar_registered', 'seminar_attended')`,
    )
    .bind(accountId)
    .all<{ cohort: string; stage: string; subject_key: string; reached_at: string }>();

  const values = new Map<string, string>();
  for (const row of rows.results) {
    values.set(`${row.subject_key}\u0000${row.cohort}\u0000${row.stage}`, row.reached_at);
  }
  return values;
}

/** 直積で作った target は行をまたいで重複する。per-target 処理の前に畳む */
function dedupeMilestoneTargets(targets: JukuMilestoneTarget[]): JukuMilestoneTarget[] {
  const seen = new Set<string>();
  const out: JukuMilestoneTarget[] = [];
  for (const target of targets) {
    const key = `${target.cohort}\u0000${target.stage}\u0000${target.subjectKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

/** lastCounts の 2 欄。ダッシュボード health と同じ述語で数える (§7) */
async function countRows(
  db: D1Database,
  accountId: string,
  predicate: string,
  spend: (statements: number) => void,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count FROM juku_seminar_registrations
        WHERE line_account_id = ? AND ${predicate}`,
    )
    .bind(accountId)
    .first<{ count: number }>();
  spend(1);
  return row?.count ?? 0;
}
