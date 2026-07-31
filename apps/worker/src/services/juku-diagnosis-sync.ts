import {
  claimJukuDiagnosisResultUrlSend,
  ensureTagByName,
  getCurrentJukuDiagnosisForApplication,
  getAccountSetting,
  getFriendById,
  getJukuApplicationById,
  getJukuDiagnosisResultUrlTarget,
  getJukuFormSettingsList,
  linkJukuDiagnosis,
  linkJukuDiagnosisAsPast,
  listJukuDiagnosisResultUrlTargets,
  recordJukuDiagnosisIntakeError,
  resolveJukuDiagnosisResultUrlSend,
  saveJukuDiagnosisSnapshot,
  setJukuDiagnosisIntegrityError,
  toJstString,
  wasJukuDiagnosisManuallyUnlinked,
  type JukuDiagnosisResultUrlTarget,
  type JukuDiagnosisRow,
} from '@line-crm/db';
import { DIAGNOSIS_TAG, attachFunnelTag } from './juku-funnel-tags.js';
import type { ImmediatePushContext } from './immediate-first-step.js';

// =============================================================================
// 志望校選び塾 — 診断結果の取り込み (決済実装要件定義書 §11 / docs/50 v3 §5-1)
//
// v3 で骨格が変わった点 (旧実装との差分):
//   - 突合キーが **封筒の `jukuApplicationId` 完全一致**になった (旧: lineUserId
//     集約)。加えて応募の現在 `line_user_id` と封筒 `lineUserId` の照合を通す —
//     本人一致検証 (docs/50 §4-3) があるので不一致の発生自体が異常の信号
//   - スナップショットは**不変**。同一 externalId の再受信は内容を変えず、差分は
//     integrity_error に積む (§11-4)
//   - 再受診は**自動差し替え**。current より古い後着は未突合に落とさず
//     「過去受診として直接紐づけ」る (§11-3 — 落とすと entitlement の
//     basis=result が none になり docs/50 §5-3 の契約に反する)
//   - 取得窓は `from = 前回 to − 5 分` / `to = now − 60 秒`。チェックポイントに
//     保存するのは **実際に照会した `to`**、かつ**全ページ完走時のみ** (§11-5)
// =============================================================================

/** docs/50 §5-1 の 1 件レスポンス。payload の構造はこの層では解釈しない */
export interface JukuDiagnosisEnvelope {
  externalId: string;
  lineUserId: string;
  jukuApplicationId: string;
  cohort: string;
  takenAt: string;
  schemaVersion: number;
  engineVersion: string;
  datasetVersion: string;
  respondentDisplayName: string;
  childGender: string | null;
  resultUrl: string;
  payload: unknown;
}

export interface JukuDiagnosisPage {
  items: unknown[];
  nextCursor: string | null;
}

/**
 * 診断側との接続 (docs/50 §5-1)。
 *   - listByRange   : 期間 + カーソルの一覧 (定期取得)
 *   - fetchByLineUserId: 本人の全結果 (オンデマンド照会 — 窓の制約なし)
 */
export interface JukuDiagnosisAdapter {
  listByRange(input: {
    from: string;
    to: string;
    cursor?: string | null;
    limit?: number;
  }): Promise<JukuDiagnosisPage>;
  fetchByLineUserId(lineUserId: string): Promise<unknown[]>;
}

/** 取得失敗の分類 (§11-1)。retryable=false は設定事故で、再試行しても直らない */
export class JukuDiagnosisFetchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'JukuDiagnosisFetchError';
  }
}

export interface JukuDiagnosisEnv {
  DIAGNOSIS_RESULTS_URL?: string;
  DIAGNOSIS_RESULTS_TOKEN?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  WORKER_URL?: string;
}

const PAGE_LIMIT = 100;

/**
 * env から本番接続を組み立てる。**未設定なら null = 完全 no-op** (現行の縮退を
 * 維持する)。null の間は sync_status キーを作らない — キーが存在すると画面が
 * 「連携停止中」の帯を出す。
 */
export function resolveJukuDiagnosisAdapter(env: unknown): JukuDiagnosisAdapter | null {
  const config = env as JukuDiagnosisEnv | null | undefined;
  const baseUrl = config?.DIAGNOSIS_RESULTS_URL?.trim();
  const token = config?.DIAGNOSIS_RESULTS_TOKEN?.trim();
  if (!baseUrl || !token) return null;

  const request = async (params: URLSearchParams): Promise<unknown> => {
    const url = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${params.toString()}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (err) {
      // 到達自体が失敗。ネットワーク断は再試行で直る
      throw new JukuDiagnosisFetchError(
        `diagnosis fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        0,
        true,
      );
    }
    if (!res.ok) {
      // 401 = トークン設定事故 / 400 = 呼び出し不備。どちらも再試行で直らないので
      // 再試行可否を分けて連携状態に残す (§11-1)
      const retryable = res.status === 429 || res.status >= 500;
      throw new JukuDiagnosisFetchError(
        `diagnosis fetch returned ${res.status}`,
        res.status,
        retryable,
      );
    }
    return res.json();
  };

  return {
    async listByRange({ from, to, cursor, limit }) {
      const params = new URLSearchParams({ from, to, limit: String(limit ?? PAGE_LIMIT) });
      if (cursor) params.set('cursor', cursor);
      const body = (await request(params)) as { items?: unknown; nextCursor?: unknown };
      return {
        items: Array.isArray(body?.items) ? body.items : [],
        nextCursor: typeof body?.nextCursor === 'string' ? body.nextCursor : null,
      };
    },
    async fetchByLineUserId(lineUserId) {
      const body = await request(new URLSearchParams({ lineUserId }));
      // 個別照会は「該当ユーザーの全結果」。配列でも {items} でも受ける
      if (Array.isArray(body)) return body;
      const items = (body as { items?: unknown })?.items;
      return Array.isArray(items) ? items : [];
    },
  };
}

// ─── 封筒検証 (§11-6) ────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHILD_GENDER_VALUES = new Set(['girl', 'boy']);

export type EnvelopeValidation =
  | { ok: true; envelope: JukuDiagnosisEnvelope }
  | { ok: false; reason: string; summary: string };

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 本人性に関わる値を未検証で取り込まない (§11-6)。不備の封筒は**行を作らず**
 * `juku_diagnosis_intake_errors` に積む。
 *
 * `schemaVersion` の完全一致は前方非互換で正しい: 診断側の版上げは docs/50 経由の
 * 契約更改を伴う取り決めなので、未知バージョンは黙って別スキーマを parse せず
 * 契約更改を待つ。
 */
export function validateJukuDiagnosisEnvelope(raw: unknown): EnvelopeValidation {
  const e = (raw ?? {}) as Record<string, unknown>;
  // 要約に payload 本文・氏名は入れない (§2-3)
  const summary = JSON.stringify({
    hasExternalId: nonEmptyString(e.externalId),
    externalId: nonEmptyString(e.externalId) ? e.externalId : null,
    jukuApplicationId: nonEmptyString(e.jukuApplicationId) ? e.jukuApplicationId : null,
    cohort: nonEmptyString(e.cohort) ? e.cohort : null,
    schemaVersion: typeof e.schemaVersion === 'number' ? e.schemaVersion : null,
  });
  const fail = (reason: string): EnvelopeValidation => ({ ok: false, reason, summary });

  if (!nonEmptyString(e.externalId) || !UUID_RE.test(e.externalId)) {
    return fail('external_id_not_uuid');
  }
  if (!nonEmptyString(e.lineUserId)) return fail('line_user_id_missing');
  if (!nonEmptyString(e.jukuApplicationId)) return fail('juku_application_id_missing');
  if (!nonEmptyString(e.cohort)) return fail('cohort_missing');
  if (e.schemaVersion !== 2) return fail('schema_version_mismatch');
  // takenAt は最新選択の判定基準なのでパース可能性まで見る
  if (!nonEmptyString(e.takenAt) || Number.isNaN(Date.parse(e.takenAt))) {
    return fail('taken_at_unparsable');
  }
  if (!nonEmptyString(e.engineVersion)) return fail('engine_version_missing');
  if (!nonEmptyString(e.datasetVersion)) return fail('dataset_version_missing');
  if (!nonEmptyString(e.respondentDisplayName)) return fail('respondent_display_name_missing');
  if (!nonEmptyString(e.resultUrl) || !isHttpUrl(e.resultUrl)) return fail('result_url_invalid');
  if (e.childGender != null && !CHILD_GENDER_VALUES.has(String(e.childGender))) {
    return fail('child_gender_out_of_range');
  }

  return {
    ok: true,
    envelope: {
      externalId: e.externalId,
      lineUserId: e.lineUserId,
      jukuApplicationId: e.jukuApplicationId,
      cohort: e.cohort,
      takenAt: e.takenAt,
      schemaVersion: 2,
      engineVersion: e.engineVersion,
      datasetVersion: e.datasetVersion,
      respondentDisplayName: e.respondentDisplayName,
      childGender: e.childGender == null ? null : String(e.childGender),
      resultUrl: e.resultUrl,
      payload: e.payload,
    },
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// ─── 取得窓とチェックポイント (§11-5) ────────────────────────────────────────

const SYNC_STATUS_KEY = 'juku_diagnosis_sync_status';

/** 前回 `to` に重ねる幅。境界の取りこぼしを吸収する (再受信は externalId 一意で無害) */
const OVERLAP_MS = 5 * 60 * 1000;

/** 上限を現在から少し戻す。書き込み途中の直近レコードを取り逃さないため */
const TO_LAG_MS = 60 * 1000;

/** 初回 (成功記録なし) の取得下限。開通前に溜まった結果を初回で全部拾う */
const INITIAL_FROM = '2020-01-01T00:00:00.000+09:00';

/** システム起点の記録 (§2.1 の actor 規則。DB 行を持たないので staff_id は NULL) */
const SYSTEM_ACTOR = { actorStaffId: null, actorName: 'system' };

interface SyncStatus {
  /**
   * **実際に照会した `to`** (§11-5)。`now` を保存すると重なり窓が契約より
   * 1 分短くなる。全ページ完走時にだけ進める
   */
  lastQueriedTo?: string | null;
  lastSuccessAt?: string | null;
  lastErrorAt?: string | null;
  lastError?: string | null;
  lastErrorRetryable?: boolean | null;
}

function parseSyncStatus(raw: string | null): SyncStatus {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as SyncStatus;
  } catch {
    return {};
  }
}

async function jukuAccountIds(db: D1Database): Promise<string[]> {
  const settings = await getJukuFormSettingsList(db);
  return [...new Set(settings.map((s) => s.line_account_id))];
}

/**
 * 取得窓の下限。**全 OA のうち最も古い `lastQueriedTo`** から 5 分戻す — OA ごとに
 * 記録がずれても取りこぼす側に倒さない (重複取得は externalId 一意が吸収する)。
 */
async function resolveFrom(db: D1Database, accountIds: string[]): Promise<string> {
  let oldest: number | null = null;
  for (const accountId of accountIds) {
    const status = parseSyncStatus(await getAccountSetting(db, accountId, SYNC_STATUS_KEY));
    const at = status.lastQueriedTo ? Date.parse(status.lastQueriedTo) : NaN;
    // 成功記録が 1 つでも無い OA があれば全期間から取り直す
    if (Number.isNaN(at)) return INITIAL_FROM;
    oldest = oldest === null ? at : Math.min(oldest, at);
  }
  if (oldest === null) return INITIAL_FROM;
  return toJstString(new Date(oldest - OVERLAP_MS));
}

/**
 * 連携状態の記録 (§2.3)。応募フォーム設定を持つ OA すべてに同じ値を書く。
 *
 * 読んだ値を条件にした CAS で書く — 素の UPSERT だと、並行実行時に
 * 「成功の記録がエラーの記録を消す (またはその逆)」が起きる。
 */
async function recordSyncStatus(db: D1Database, patch: SyncStatus): Promise<void> {
  for (const accountId of await jukuAccountIds(db)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await getAccountSetting(db, accountId, SYNC_STATUS_KEY);
      const next = JSON.stringify({ ...parseSyncStatus(raw), ...patch });
      const now = toJstString(new Date());

      const result = await db
        .prepare(
          `INSERT INTO account_settings (id, line_account_id, key, value, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (line_account_id, key) DO UPDATE
              SET value = excluded.value, updated_at = excluded.updated_at
            WHERE account_settings.value = ?`,
        )
        .bind(crypto.randomUUID(), accountId, SYNC_STATUS_KEY, next, now, now, raw)
        .run();

      if ((result.meta?.changes ?? 0) > 0) break;
      // 0 行 = 読んでから書くまでに他の実行が更新した。読み直して 1 回だけやり直す
    }
  }
}

// ─── 突合と紐づけ (§11-2 / §11-3) ────────────────────────────────────────────

function pushContextFromEnv(env: unknown): ImmediatePushContext | undefined {
  if (typeof env !== 'object' || env === null) return undefined;
  const token = (env as Record<string, unknown>).LINE_CHANNEL_ACCESS_TOKEN;
  if (typeof token !== 'string') return undefined;
  const workerUrl = (env as Record<string, unknown>).WORKER_URL;
  return {
    defaultAccessToken: token,
    workerUrl: typeof workerUrl === 'string' ? workerUrl : undefined,
  };
}

/**
 * 突合成立時の `診断_受診済み` (ファネル実装要件定義書 §5.3)。
 *
 * **回帰境界 (§17)**: 突合経路の書き換えでこの付与を落とさない。現在結果への
 * 紐づけでも過去受診の直接紐づけでも付ける — タグは経験の記録で受診単位に依らない。
 *
 * タグの失敗で同期を巻き戻さない — 例外を投げるとチェックポイントが据え置かれ、
 * 紐づけ済みの結果を毎回取り直すことになる。付与の完遂は自己修復が保証する。
 */
async function attachDiagnosisTag(
  db: D1Database,
  applicationId: string,
  push: ImmediatePushContext | undefined,
): Promise<void> {
  try {
    const application = await getJukuApplicationById(db, applicationId);
    if (!application?.friend_id) return;

    const tagId = await ensureTagByName(db, DIAGNOSIS_TAG);
    await attachFunnelTag(db, application.friend_id, tagId, { push });
  } catch (err) {
    console.error('juku-diagnosis-sync tag attach error:', err);
  }
}

/**
 * 現在結果と後着結果のどちらが新しいか (§11-3)。
 * tie は `externalId` の辞書順が大きい方を新しいとみなす — バッチ内複数結果・
 * 個別照会・バッチ跨ぎの順序逆転でも判定が実行順に依存しないようにする。
 */
export function isNewerSnapshot(
  candidate: { takenAt: string | null; externalId: string },
  current: { takenAt: string | null; externalId: string },
): boolean {
  const a = candidate.takenAt ? Date.parse(candidate.takenAt) : Number.NaN;
  const b = current.takenAt ? Date.parse(current.takenAt) : Number.NaN;
  // 現在結果の日時が読めないなら後着を新しいとみなす (壊れた行を current に残さない)
  if (Number.isNaN(b)) return true;
  if (Number.isNaN(a)) return false;
  if (a !== b) return a > b;
  return candidate.externalId.localeCompare(current.externalId) > 0;
}

export interface JukuDiagnosisSyncResult {
  /** adapter 未開通。DB も account_settings も一切触っていない */
  skipped: boolean;
  fetched: number;
  /** 新規に取り込んだ結果の件数 */
  created: number;
  /** 自動紐づけできた件数 (現在結果 + 過去受診の直接紐づけ) */
  autoLinked: number;
  /** 封筒検証で弾いた件数 */
  rejected: number;
  /** 突合できず整合記録に載せた件数 */
  unmatched: number;
}

const EMPTY_RESULT: JukuDiagnosisSyncResult = {
  skipped: true,
  fetched: 0,
  created: 0,
  autoLinked: 0,
  rejected: 0,
  unmatched: 0,
};

/**
 * 封筒 1 件の取り込み: 検証 → 保存 → 突合 → 紐づけ。
 * 例外は投げない (1 件の異常で残りの取り込みを止めない)。
 */
async function ingestEnvelope(
  db: D1Database,
  raw: unknown,
  push: ImmediatePushContext | undefined,
  counters: { created: number; autoLinked: number; rejected: number; unmatched: number },
  onMatched: (row: JukuDiagnosisRow, envelope: JukuDiagnosisEnvelope) => Promise<void>,
): Promise<void> {
  const validation = validateJukuDiagnosisEnvelope(raw);
  if (!validation.ok) {
    counters.rejected += 1;
    await recordJukuDiagnosisIntakeError(db, {
      reason: validation.reason,
      envelopeSummary: validation.summary,
    });
    return;
  }
  const envelope = validation.envelope;

  const { row, created } = await saveJukuDiagnosisSnapshot(db, {
    externalId: envelope.externalId,
    lineUserId: envelope.lineUserId,
    takenAt: envelope.takenAt,
    payload: envelope.payload === undefined ? null : JSON.stringify(envelope.payload),
    cohort: envelope.cohort,
    schemaVersion: envelope.schemaVersion,
    engineVersion: envelope.engineVersion,
    datasetVersion: envelope.datasetVersion,
    respondentDisplayName: envelope.respondentDisplayName,
    childGender: envelope.childGender,
    resultUrl: envelope.resultUrl,
    envelopeApplicationId: envelope.jukuApplicationId,
  });
  if (created) counters.created += 1;

  // 既に紐づけ済み・対象外処分済みは触らない (人の判断・過去の突合を上書きしない)
  if (row.application_id || row.archived === 1) return;

  const application = await getJukuApplicationById(db, envelope.jukuApplicationId);
  if (!application) {
    counters.unmatched += 1;
    await setJukuDiagnosisIntegrityError(db, row.id, 'application_not_found');
    return;
  }

  // 応募の**現在の** line_user_id と照合する。本人一致検証 (docs/50 §4-3) を
  // 通っているはずなので、不一致の発生自体が異常の信号
  const friend = application.friend_id ? await getFriendById(db, application.friend_id) : null;
  if (!friend?.line_user_id || friend.line_user_id !== envelope.lineUserId) {
    counters.unmatched += 1;
    await setJukuDiagnosisIntegrityError(db, row.id, 'line_user_id_mismatch');
    return;
  }

  // 人が解除した組み合わせは自動で戻さない
  if (
    await wasJukuDiagnosisManuallyUnlinked(db, {
      diagnosisId: row.id,
      applicationId: application.id,
    })
  ) {
    return;
  }

  const current = await getCurrentJukuDiagnosisForApplication(db, application.id);
  const snapshot = { externalId: row.external_id, takenAt: row.taken_at };

  let linked = false;
  if (!current) {
    linked = (
      await linkJukuDiagnosis(db, {
        diagnosisId: row.id,
        applicationId: application.id,
        linkKind: 'auto',
        expectedCurrentDiagnosisId: null,
        actor: SYSTEM_ACTOR,
        snapshot,
      })
    ).linked;
  } else if (
    isNewerSnapshot(
      { takenAt: row.taken_at, externalId: row.external_id },
      { takenAt: current.taken_at, externalId: current.external_id },
    )
  ) {
    // 再受診の自動差し替え。旧結果は応募参照を維持したまま過去受診へ降格する
    linked = (
      await linkJukuDiagnosis(db, {
        diagnosisId: row.id,
        applicationId: application.id,
        linkKind: 'auto',
        expectedCurrentDiagnosisId: current.id,
        actor: SYSTEM_ACTOR,
        snapshot,
      })
    ).linked;
  } else {
    // current より古い後着。未突合に落とさず過去受診として直接紐づける
    linked = (
      await linkJukuDiagnosisAsPast(db, {
        diagnosisId: row.id,
        applicationId: application.id,
        actor: SYSTEM_ACTOR,
        snapshot,
      })
    ).linked;
  }

  if (!linked) return;

  counters.autoLinked += 1;
  await attachDiagnosisTag(db, application.id, push);
  await onMatched(row, envelope);
}

/**
 * 診断結果の定期取り込み (6h tick — 判断 #18)。
 *
 * ページングを最後まで辿り切ったときにだけチェックポイントを進める (§11-5):
 * 途中で失敗したら部分取得を破棄し、次回同じ窓を再照会する。保存すると未取得
 * ページが恒久的に飛ぶ。
 */
export async function syncJukuDiagnosis(
  db: D1Database,
  env: unknown,
  options: {
    now?: Date;
    adapter?: JukuDiagnosisAdapter | null;
    onMatched?: (row: JukuDiagnosisRow, envelope: JukuDiagnosisEnvelope) => Promise<void>;
  } = {},
): Promise<JukuDiagnosisSyncResult> {
  const adapter =
    options.adapter !== undefined ? options.adapter : resolveJukuDiagnosisAdapter(env);
  if (!adapter) return { ...EMPTY_RESULT };

  const now = options.now ?? new Date();
  const accountIds = await jukuAccountIds(db);
  const push = pushContextFromEnv(env);
  const onMatched = options.onMatched ?? (async () => {});

  const from = await resolveFrom(db, accountIds);
  const to = toJstString(new Date(now.getTime() - TO_LAG_MS));
  const counters = { created: 0, autoLinked: 0, rejected: 0, unmatched: 0 };
  let fetched = 0;

  try {
    let cursor: string | null = null;
    do {
      const page: JukuDiagnosisPage = await adapter.listByRange({
        from,
        to,
        cursor,
        limit: PAGE_LIMIT,
      });
      fetched += page.items.length;
      for (const item of page.items) {
        await ingestEnvelope(db, item, push, counters, onMatched);
      }
      cursor = page.nextCursor;
    } while (cursor);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const retryable = err instanceof JukuDiagnosisFetchError ? err.retryable : true;
    // **チェックポイントは進めない** — 部分取得は破棄し、次回同じ窓を再照会する
    await recordSyncStatus(db, {
      lastErrorAt: toJstString(now),
      lastError: message,
      lastErrorRetryable: retryable,
    });
    throw err;
  }

  await recordSyncStatus(db, {
    lastQueriedTo: to,
    lastSuccessAt: toJstString(now),
    lastError: null,
    lastErrorRetryable: null,
  });
  return { skipped: false, fetched, ...counters };
}

// ─── C6a: 突合成立時の結果 URL 送信 (§11-6) ──────────────────────────────────

export interface JukuDiagnosisPushDeps {
  accessTokenFor(lineAccountId: string): Promise<string>;
}

const RESULT_URL_MESSAGE = (url: string) =>
  `診断結果の詳細版が閲覧できるようになりました。\n以下のリンクからご覧ください。\n${url}`;

/**
 * 結果 URL の本人送信を 1 件。claim → push → resolve の 1 回性は claim CAS が担保する。
 *
 * **送信直前に本人一致を再確認する** (§11-6): 結果の `line_user_id` == 応募の現在の
 * `line_user_id`。不一致は送信せず整合記録へ — 紐づけ訂正後に旧アカウントへ結果 URL を
 * 送ってしまう事故を止める。claim もしない (恒久条件なので attempts を消費させない)。
 */
export async function sendJukuDiagnosisResultUrl(
  db: D1Database,
  target: JukuDiagnosisResultUrlTarget,
  deps: JukuDiagnosisPushDeps,
): Promise<'sent' | 'failed' | 'skipped'> {
  if (
    !target.application_line_user_id ||
    target.application_line_user_id !== target.line_user_id
  ) {
    await setJukuDiagnosisIntegrityError(db, target.id, 'result_url_send_line_user_id_mismatch');
    return 'skipped';
  }

  if (!(await claimJukuDiagnosisResultUrlSend(db, target.id))) return 'skipped';

  try {
    const { LineClient } = await import('@line-crm/line-sdk');
    const { buildMessage } = await import('./step-delivery.js');
    const accessToken = await deps.accessTokenFor(target.line_account_id);
    await new LineClient(accessToken).pushMessage(target.application_line_user_id, [
      buildMessage('text', RESULT_URL_MESSAGE(target.result_url)),
    ]);
  } catch (err) {
    // push 未達の失敗は再送安全。上限 5 回で停止して管理画面へ (判断 #12)
    console.error('juku-diagnosis C6a push failed:', err);
    await resolveJukuDiagnosisResultUrlSend(db, target.id, 'failed');
    return 'failed';
  }

  await resolveJukuDiagnosisResultUrlSend(db, target.id, 'sent');
  return 'sent';
}

/** 突合成立時の inline push (最適化)。欠けても毎分 runner が完遂を保証する */
export async function sendJukuDiagnosisResultUrlFor(
  db: D1Database,
  diagnosisId: string,
  deps: JukuDiagnosisPushDeps,
): Promise<'sent' | 'failed' | 'skipped'> {
  const target = await getJukuDiagnosisResultUrlTarget(db, diagnosisId);
  if (!target) return 'skipped';
  return sendJukuDiagnosisResultUrl(db, target, deps);
}

export interface JukuDiagnosisResultUrlRunResult {
  sent: number;
  failed: number;
  skipped: number;
  budgetDeferred: number;
}

/**
 * C6a の毎分 runner (§11-6 — 走行場所は決済ブロック。6h の診断同期 tick では
 * 配信が遅すぎる)。対象は `state IS NULL` (claim 前停止の回収) と
 * `failed`(attempts<5) の両方 — db 層の述語が唯一の正。
 */
export async function runJukuDiagnosisResultUrlSend(
  db: D1Database,
  deps: JukuDiagnosisPushDeps,
  options: { limit?: number; budget?: { remaining: number; consume(n: number): void } } = {},
): Promise<JukuDiagnosisResultUrlRunResult> {
  const limit = options.limit ?? 5;
  const budget = options.budget;
  const result: JukuDiagnosisResultUrlRunResult = {
    sent: 0,
    failed: 0,
    skipped: 0,
    budgetDeferred: 0,
  };

  const targets = await listJukuDiagnosisResultUrlTargets(db, limit);
  for (const target of targets) {
    if (budget && budget.remaining < RESULT_URL_SEND_COST) {
      result.budgetDeferred += 1;
      continue;
    }
    budget?.consume(RESULT_URL_SEND_COST);
    const outcome = await sendJukuDiagnosisResultUrl(db, target, deps);
    result[outcome] += 1;
  }

  if (result.budgetDeferred > 0) {
    console.warn(`[juku-diagnosis-c6a] budget deferred=${result.budgetDeferred}`);
  }
  return result;
}

/** 1 件あたりの概算文数 (claim + push + resolve)。§9 の共有予算から消費する */
const RESULT_URL_SEND_COST = 3;

/**
 * オンデマンド個別照会 (§11-5 — 窓の制約なし)。選考ビュー表示・手動更新・
 * 「今すぐ同期」から呼ぶ。定期取得のチェックポイントには触らない。
 */
export async function syncJukuDiagnosisForLineUser(
  db: D1Database,
  env: unknown,
  lineUserId: string,
  options: {
    adapter?: JukuDiagnosisAdapter | null;
    onMatched?: (row: JukuDiagnosisRow, envelope: JukuDiagnosisEnvelope) => Promise<void>;
  } = {},
): Promise<JukuDiagnosisSyncResult> {
  const adapter =
    options.adapter !== undefined ? options.adapter : resolveJukuDiagnosisAdapter(env);
  if (!adapter) return { ...EMPTY_RESULT };

  const push = pushContextFromEnv(env);
  const onMatched = options.onMatched ?? (async () => {});
  const counters = { created: 0, autoLinked: 0, rejected: 0, unmatched: 0 };

  const items = await adapter.fetchByLineUserId(lineUserId);
  for (const item of items) {
    await ingestEnvelope(db, item, push, counters, onMatched);
  }

  return { skipped: false, fetched: items.length, ...counters };
}
