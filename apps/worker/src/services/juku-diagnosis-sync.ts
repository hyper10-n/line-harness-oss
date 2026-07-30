import {
  ensureTagByName,
  findJukuAutoLinkTarget,
  getAccountSetting,
  getJukuApplicationById,
  getJukuFormSettingsList,
  linkJukuDiagnosis,
  toJstString,
  upsertJukuDiagnosisResult,
  wasJukuDiagnosisManuallyUnlinked,
} from '@line-crm/db';
import { DIAGNOSIS_TAG, attachFunnelTag } from './juku-funnel-tags.js';
import type { ImmediatePushContext } from './immediate-first-step.js';

// =============================================================================
// 志望校選び塾 — 診断結果の取り込み adapter (実装要件定義書 §3 / §7 判断 #5)
//
// **診断側 I/F は合意待ち (spec §12-2)**。本ファイルは §12-2 の暫定方針どおり
// 「インターフェースの定義 + 差し替えポイントの分離 + 未開通時の no-op」だけを
// 実装する。受け口 (pull / push / webhook) の選定・エンドポイント・認証方式・
// payload の JSON スキーマはいずれも I/F 合意で決める論点なので、ここでは
// **一切決め打ちしない**:
//   - HTTP クライアントも設定値も持たない (resolveJukuDiagnosisAdapter が null)
//   - payload は不透明な JSON として保存し、この層では構造を解釈しない
//     (必須 4 項目 = 識別子・LINE userId・実施日時・サマリー本体 のみ型に持つ。
//      spec §7.3.2 の必須度「必須」に対応)
//
// 未開通の間は取り込み経路が存在しない = 未突合プールは空で、紐づけ UI は空状態
// で動く (spec §11 の「診断なし縮退」と一致)。手動での結果登録機能は作らない。
// =============================================================================

/** 診断側から受け取る結果 1 件。payload の中身は I/F 合意で確定する */
export interface JukuDiagnosisRecord {
  /** 結果の識別子 (spec §7.3.2 必須)。再取得・重複受信の同一判定の基準 */
  externalId: string;
  /** LINE userId (spec §7.3.2 必須)。友だち・応募との自動紐づけキー */
  lineUserId: string | null;
  /** 診断実施日時 (spec §7.3.2 必須) */
  takenAt: string | null;
  /** 受領サマリー一式。構造は解釈せずそのまま保存する */
  payload: unknown;
}

/**
 * 診断側との接続。**この 2 メソッドが I/F 合意の対象**:
 *   - fetchByUserId  : LINE userId 指定の 1 件取得 (spec §7.3.1 の pull 第一候補)
 *   - listByDateRange: 実施日時範囲の列挙 (未突合プールの形成に必須。spec §7.3.2)
 */
export interface JukuDiagnosisAdapter {
  fetchByUserId(lineUserId: string): Promise<JukuDiagnosisRecord | null>;
  listByDateRange(range: { from: string; to: string }): Promise<JukuDiagnosisRecord[]>;
}

/**
 * ★ 差し替えポイント ★
 *
 * I/F 合意 (spec §12-2) の後、ここに adapter の実装を返す分岐を差し込む。
 * 合意前は常に null = 取り込み経路なし。**null の間は sync_status キーを作らない**
 * ことが縮退の要 (§2.3): キーが存在すると画面が「連携停止中」の帯を出してしまう。
 */
export function resolveJukuDiagnosisAdapter(_env: unknown): JukuDiagnosisAdapter | null {
  return null;
}

export interface JukuDiagnosisSyncResult {
  /** adapter 未開通。DB も account_settings も一切触っていない */
  skipped: boolean;
  fetched: number;
  /** 新規に取り込んだ結果の件数 */
  created: number;
  /** 自動紐づけできた件数 (有効応募が 1 件の友だちの結果) */
  autoLinked: number;
}

const SYNC_STATUS_KEY = 'juku_diagnosis_sync_status';

/**
 * 前回成功に少し重ねて取り直す幅。診断側の実施日時と受信の間のずれ・境界の
 * 取りこぼしを吸収する (再受信は external_id の upsert で吸収される)。
 */
const OVERLAP_MS = 60 * 60 * 1000;

/**
 * 初回 (成功記録なし) の取得下限。募集開始より十分前に置き、開通前に溜まった
 * 結果を初回で全部拾う。**I/F 合意時の確認事項**: 診断側の listByDateRange が
 * 広い範囲をページングなしで返せるか (返せないなら分割取得に変える)。
 */
const INITIAL_FROM = '2020-01-01T00:00:00.000+09:00';

/** システム起点の記録 (§2.1 の actor 規則。DB 行を持たないので staff_id は NULL) */
const SYSTEM_ACTOR = { actorStaffId: null, actorName: 'system' };

interface SyncStatus {
  lastSuccessAt?: string | null;
  lastErrorAt?: string | null;
  lastError?: string | null;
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
 * 取得窓の下限。**全 OA のうち最も古い lastSuccessAt** を採る — OA ごとに記録が
 * ずれても、取りこぼす側に倒さない (重複取得は upsert が吸収する)。
 */
async function resolveFrom(db: D1Database, accountIds: string[]): Promise<string> {
  let oldest: number | null = null;
  for (const accountId of accountIds) {
    const status = parseSyncStatus(await getAccountSetting(db, accountId, SYNC_STATUS_KEY));
    const at = status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : NaN;
    // 成功記録が 1 つでも無い OA があれば全期間から取り直す
    if (Number.isNaN(at)) return INITIAL_FROM;
    oldest = oldest === null ? at : Math.min(oldest, at);
  }
  if (oldest === null) return INITIAL_FROM;
  return toJstString(new Date(oldest - OVERLAP_MS));
}

/**
 * 連携状態の記録 (§2.3)。応募フォーム設定を持つ OA すべてに同じ値を書く
 * (一覧 API は期の OA でこのキーを読む)。
 *
 * 読んだ値を条件にした CAS で書く — 素の UPSERT だと、並行実行時に
 * 「成功の記録がエラーの記録を消す (またはその逆)」が起きる。
 *
 * 3 者以上が同時に書くと 1 回のやり直しでは収束せず記録を落とし得るが、起動は
 * 単一の cron tick のみで同時実行は 2 面が上限のため受容する (失う内容も
 * 連携状態の表示値に限られる)。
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

/**
 * env (診断 I/F 合意待ちのため型は unknown) から push context を安全に取り出す。
 * 取り出せなければ undefined を返し、attachFunnelTag は push なしで進む
 * (シナリオ登録自体は行われるが、delay-0 の最初のステップは cron 配信待ちになる)。
 */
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
 * 自動紐づけ成功時の `診断_受診済み` (ファネル実装要件定義書 §5.3)。
 *
 * タグの失敗で同期を巻き戻さない — 例外を投げると lastError が記録されて
 * チェックポイントが据え置かれ、紐づけ済みの結果を毎回取り直すことになる。
 * 付与の完遂は pending 台帳 + 自己修復が保証する。
 *
 * push context を渡す — 手動紐づけ経路 (routes/juku.ts の attachDiagnosisTag) と
 * 挙動を揃え、delay-0 シナリオの最初のステップを cron 待ちにせず即時配信する。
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
 * 診断結果の定期突合 (6h tick。§7 判断 #6)。
 *
 * 自動紐づけの条件は spec §7.3.1 のとおり「LINE userId で解決した友だちの有効応募
 * (重複(旧)・重複(新) を除く) が 1 件」のときだけ。0 件・2 件以上は未突合のまま
 * 残し、UC5 の紐づけ解消 UI で人が判断する (推測で確定しない)。
 */
export async function syncJukuDiagnosis(
  db: D1Database,
  env: unknown,
  options: { now?: Date; adapter?: JukuDiagnosisAdapter | null } = {},
): Promise<JukuDiagnosisSyncResult> {
  const adapter =
    options.adapter !== undefined ? options.adapter : resolveJukuDiagnosisAdapter(env);

  // 未開通。ここで返さないと sync_status キーが作られ、24 時間後に全画面が
  // 「診断結果の連携が停止しています」を出す (I/F はまだ存在しないのに)
  if (!adapter) {
    return { skipped: true, fetched: 0, created: 0, autoLinked: 0 };
  }

  const now = options.now ?? new Date();
  const accountIds = await jukuAccountIds(db);

  try {
    // 固定幅の窓にしない: 障害が窓より長引くと、その間の結果が誰にも気づかれずに
    // 欠落する (前回成功からの差分なら、復旧時にまとめて拾い直せる)
    const records = await adapter.listByDateRange({
      from: await resolveFrom(db, accountIds),
      to: toJstString(now),
    });

    // 取り込みは全件。自動紐づけの判断だけを LINE userId ごとに集約する
    const rows: Array<{ id: string; external_id: string; taken_at: string | null;
                        line_user_id: string | null; application_id: string | null;
                        archived: number }> = [];
    let created = 0;

    for (const record of records) {
      const { row, created: isNew } = await upsertJukuDiagnosisResult(db, {
        externalId: record.externalId,
        lineUserId: record.lineUserId,
        takenAt: record.takenAt,
        payload: record.payload === undefined ? null : JSON.stringify(record.payload),
      });
      if (isNew) created += 1;
      rows.push(row);
    }

    // 受信順に処理すると「古い結果が後から届いて現在診断になる」ため、
    // 人ごとに実施日時の降順で並べ、**最新の 1 件だけ**を自動紐づけの候補にする
    const byUser = new Map<string, typeof rows>();
    for (const row of rows) {
      // 既に紐づいている・対象外処分済みの結果には触らない (人の判断を上書きしない)
      if (row.application_id || row.archived === 1 || !row.line_user_id) continue;
      const list = byUser.get(row.line_user_id) ?? [];
      list.push(row);
      byUser.set(row.line_user_id, list);
    }

    let autoLinked = 0;
    for (const [lineUserId, list] of byUser) {
      // 実施日時が読めない結果は最新判定の候補から外す。NaN を比較に混ぜると
      // Array.sort の結果が未規定になり、受信順で「最新」が決まってしまう。
      // 日時不明の結果は現在診断にせず未突合のまま残し、UC5 の手動突合へ回す
      const dated = list
        .map((row) => ({ row, at: row.taken_at ? Date.parse(row.taken_at) : Number.NaN }))
        .filter((entry) => !Number.isNaN(entry.at));
      if (dated.length === 0) continue;

      // 同時刻は id で決定的に割る (実行ごとに選ばれる結果が変わらないように)
      dated.sort((a, b) => b.at - a.at || a.row.id.localeCompare(b.row.id));
      const latest = dated[0].row;

      const target = await findJukuAutoLinkTarget(db, lineUserId);
      if (!target) continue;

      // 人が解除した組み合わせは自動で戻さない。最新が解除済みなら**この人は
      // 触らない** — 次に新しい結果を代わりに付けると、解除の判断が結局
      // 上書きされ、古い結果が現在診断に居座る。
      // この人の結果は未突合のまま残るので、担当者が /juku/links (UC5) で
      // 手動で突合する運用になる
      if (
        await wasJukuDiagnosisManuallyUnlinked(db, {
          diagnosisId: latest.id,
          applicationId: target.applicationId,
        })
      ) {
        continue;
      }

      // 既に現在診断がある応募は自動で差し替えない (差し替えは手動 + 警告のみ)。
      // expectedCurrentDiagnosisId=null がその CAS になる
      const { linked } = await linkJukuDiagnosis(db, {
        diagnosisId: latest.id,
        applicationId: target.applicationId,
        linkKind: 'auto',
        expectedCurrentDiagnosisId: null,
        actor: SYSTEM_ACTOR,
        snapshot: { externalId: latest.external_id, takenAt: latest.taken_at },
      });
      if (linked) {
        autoLinked += 1;
        await attachDiagnosisTag(db, target.applicationId, pushContextFromEnv(env));
      }
    }

    await recordSyncStatus(db, { lastSuccessAt: toJstString(now), lastError: null });
    return { skipped: false, fetched: records.length, created, autoLinked };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // lastSuccessAt は据え置く: 次回の取得窓が前回成功起点のままなら、
    // 障害中に実施された結果も復旧時に拾える
    await recordSyncStatus(db, { lastErrorAt: toJstString(now), lastError: message });
    throw err;
  }
}
