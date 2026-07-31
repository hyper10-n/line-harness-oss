/**
 * 集客ファネルのタグ基盤 (実装要件定義書 §5 / Phase 1 §5-2 の契約 1〜3)。
 *
 * タグは「現在の状態」ではなく「その人がその期に経験したこと」を表す。剥奪しない
 * ので、このファイルには DELETE FROM friend_tags を書かない。
 *
 * 契約 1 (冪等): 同じ状態で何度実行してもタグ集合と副作用の発火回数が変わらない
 * 契約 2 (完了保証): タグ行の付与と副作用 (tag_change 発火・シナリオ登録) の完了を
 *   それぞれ独立に保証する。attachTagAndFireSideEffects は INSERT と発火の間で
 *   落ちると再実行が added=false で終わり副作用が永久に欠落するため、
 *   juku_tag_effect_pending の台帳で包む
 * 契約 3 (適用範囲): 説明会同期・応募 intake・状態遷移・診断同期のすべての経路
 */

import {
  aggregateJukuSeminarTagFacts,
  enrollFriendInScenario,
  ensureTagByName,
  jstNow,
  listJukuApplicationsWithSubmissions,
  listJukuMilestones,
  observeJukuMilestones,
  rederiveJukuMilestones,
  toJstString,
  type JukuApplicationStatusCode,
  type JukuApplicationWithSubmission,
  type JukuMilestoneTarget,
} from '@line-crm/db';
import { attachTagAndFireSideEffects } from './friend-tag-attach.js';
import { fireEvent } from './event-bus.js';
import type { ImmediatePushContext } from './immediate-first-step.js';

// ─── 名前導出 (§5.1) ─────────────────────────────────────────────────────────
// 設定で変更可能にしない。運用者が名前を変えると同期が別タグを作ってしまう
// (Phase 1 §5-2「タグ名の管理」)。

export interface SeminarTagNames {
  applied: string;
  attended: string;
  notAttended: string;
  cancelled: string;
}

export function seminarTagNames(cohort: string): SeminarTagNames {
  return {
    applied: `説明会${cohort}_申込`,
    attended: `説明会${cohort}_参加`,
    notAttended: `説明会${cohort}_不参加`,
    cancelled: `説明会${cohort}_キャンセル`,
  };
}

export type JukuFunnelTagStage =
  | 'applied'
  | 'accepted'
  | 'waitlisted'
  | 'confirmed'
  | 'withdrawn'
  | 'rejected'
  | 'paid';

const JUKU_TAG_SUFFIX: Record<JukuFunnelTagStage, string> = {
  applied: '応募',
  accepted: '当選',
  waitlisted: '補欠',
  confirmed: '受講確定',
  withdrawn: '辞退',
  rejected: '落選',
  // 付与は決済実装フェーズ。名前導出だけ本書で確定する (決済仕様書 §6-4 が呼ぶ)
  paid: '入金済み',
};

export function jukuTagName(cohort: string, stage: JukuFunnelTagStage): string {
  return `塾${cohort}_${JUKU_TAG_SUFFIX[stage]}`;
}

/** cohort 非依存 */
export const DIAGNOSIS_TAG = '診断_受診済み';

/**
 * 遷移先ベースのマッピング。confirmed へ直接任意遷移した場合に `_当選` は付けない
 * (到達集合に accepted / promoted が無い confirmed 直行では当選を導出しない)。
 */
const STATUS_TAG_STAGE: Partial<Record<JukuApplicationStatusCode, JukuFunnelTagStage>> = {
  accepted: 'accepted',
  promoted: 'accepted',
  waitlisted: 'waitlisted',
  confirmed: 'confirmed',
  withdrawn: 'withdrawn',
  rejected: 'rejected',
};

/** 遷移先の status に対応するタグ名。段タグを持たない状態では null */
export function jukuStatusTagName(cohort: string, status: string): string | null {
  const stage = STATUS_TAG_STAGE[status as JukuApplicationStatusCode];
  return stage ? jukuTagName(cohort, stage) : null;
}

/**
 * 到達済み段のタグ名 (§5.4 手順 3 / §5.3 遡及紐づけ)。
 * `_応募` + 到達集合 (現在 status ∪ activity_log の遷移履歴) から導く段タグ。
 */
export function reachedStageTagNames(cohort: string, statuses: Iterable<string>): string[] {
  const names = new Set<string>([jukuTagName(cohort, 'applied')]);
  for (const status of statuses) {
    const name = jukuStatusTagName(cohort, status);
    if (name) names.add(name);
  }
  return [...names];
}

// ─── 共有予算 (§4 / 判断 #8) ──────────────────────────────────────────────────

/**
 * juku ブロック全体で共有する文数予算。同一 scheduled invocation には既存 cron 群
 * (配信・booking expirer・診断 sync・draft purge) が同居するので、そちらに 300 残す。
 * 同期 (C3) → 自己修復 の順に 1 つのカウンタから消費する。
 */
export const JUKU_FUNNEL_STATEMENT_BUDGET = 700;

/**
 * attachFunnelTag 1 回の概算消費: claim (pending INSERT) 1 + attachTagAndFireSideEffects
 * 内部 (friend_tags INSERT + シナリオ enrollment 確認/INSERT + tag_change 発火) 4 以上 +
 * pending DELETE 1。実消費は 6 文以上のため、5 では過小に見積もっていた
 */
const ATTACH_STATEMENT_COST = 7;

/**
 * stale pending 1 件あたりの最悪消費: attach (attachTagAndFireSideEffects 単体。
 * claim は既に pending が握っているので二重に見積もらない) + 補償 3
 * (refireTagChange + ensureTagScenarioEnrollment) + DELETE 1。
 * ATTACH_STATEMENT_COST だけで着手判定すると、補償・DELETE 分の予算が
 * 無いまま処理を始めてしまう
 */
const PENDING_RECOVERY_COST = ATTACH_STATEMENT_COST + 3 + 1;

/** 1 tick の新規付与の上限 (§5.4 手順 6) */
const ATTACH_CAP = 100;

export interface JukuFunnelBudget {
  readonly remaining: number;
  consume(statements: number): void;
}

/**
 * **必ず invocation ごとに作る**。モジュール変数に持つと warm isolate 間で
 * 残余が持ち越され、2 回目以降の tick で自己修復が恒久的に no-op になる。
 */
export function createJukuFunnelBudget(
  total: number = JUKU_FUNNEL_STATEMENT_BUDGET,
): JukuFunnelBudget {
  let used = 0;
  return {
    get remaining() {
      return Math.max(0, total - used);
    },
    consume(statements: number) {
      used += Math.max(0, statements);
    },
  };
}

// ─── 完了保証付き付与 (§5.2 / 契約 2) ────────────────────────────────────────

/** stale と判定するまでの猶予。処理中の並行実行を誤って補償しないための閾値 */
const PENDING_STALE_MS = 30 * 60 * 1000;

export interface AttachFunnelTagOptions {
  push?: ImmediatePushContext;
  /**
   * 事前 claim モード。遷移経路は pending INSERT を遷移バッチに同梱するので手順 1 を
   * 再実行せず、バッチの当該文の meta.changes から得た結果を受け取る。
   * この区別をしないと常に existedBefore=true 判定になり、既存タグへの再遷移が
   * pending を残して自己修復の refire (契約 1 違反) を再発させる。
   */
  claimed?: { existedBefore: boolean };
}

/**
 * pending 台帳で包んだタグ付与。
 *
 * 残余リスク (受容): 発火直後・pending の DELETE 前に落ちると、自己修復の refire で
 * `tag_change` が 2 回発火し得る (at-least-once)。厳密 1 回は外部発火の取消不能性
 * ゆえ構造的に不可能で、v1 の intake tag_event 補償が受容したのと同じ水準。
 * シナリオ登録は ensureTagScenarioEnrollment の存在チェックで二重にならない。
 */
export async function attachFunnelTag(
  db: D1Database,
  friendId: string,
  tagId: string,
  options: AttachFunnelTagOptions = {},
): Promise<{ added: boolean }> {
  const existedBefore = options.claimed
    ? options.claimed.existedBefore
    : !(await claimTagEffectPending(db, friendId, tagId));

  const { added } = await attachTagAndFireSideEffects(db, friendId, tagId, options.push);

  if (added || !existedBefore) {
    // added=true: 発火まで完走した
    // added=false かつ existedBefore=false: タグは別経路で付与済みで、自分が作った
    //   pending に保証すべき残作業は無い。**静かに消す** — 残すと定常状態への再付与
    //   (再遷移・bulk 等) が残した pending を自己修復が refire し、同一状態で
    //   tag_change が再発火して契約 1 が破れる
    await deleteTagEffectPending(db, friendId, tagId);
    return { added };
  }

  // added=false かつ existedBefore=true: 前回実行の未完了の可能性。pending を残す。
  // 補償はシングルランナーの自己修復だけが行う (インライン refire は同時呼び出しの
  // 処理中 pending を誤補償し得る)
  return { added };
}

/** claim できた (= 自分が pending を作った) とき true */
async function claimTagEffectPending(
  db: D1Database,
  friendId: string,
  tagId: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO juku_tag_effect_pending
         (friend_id, tag_id, tag_preexisted, created_at)
       SELECT ?, ?, EXISTS (SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?), ?`,
    )
    .bind(friendId, tagId, friendId, tagId, jstNow())
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

async function deleteTagEffectPending(
  db: D1Database,
  friendId: string,
  tagId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM juku_tag_effect_pending WHERE friend_id = ? AND tag_id = ?`)
    .bind(friendId, tagId)
    .run();
}

// ─── intake から抽出した副作用の補償 (§1 の流用マップ) ───────────────────────

/** friend_tags に行があるか = タグ INSERT が完了しているか */
export async function isTagAttached(
  db: D1Database,
  friendId: string,
  tagId: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM friend_tags WHERE friend_id = ? AND tag_id = ?`)
    .bind(friendId, tagId)
    .first<{ ok: number }>();
  return Boolean(row);
}

/**
 * tag_change の再発火。helper 内で発火に到達できなかった分を補う。
 *
 * タグ行が実在するときだけ発火する (INSERT 自体が失敗していた場合に、付いて
 * いないタグのイベントを automation / webhook / scoring へ流さないため)。
 */
export async function refireTagChange(
  db: D1Database,
  friendId: string,
  tagId: string,
): Promise<void> {
  if (!(await isTagAttached(db, friendId, tagId))) return;

  await fireEvent(db, 'tag_change', { friendId, eventData: { tagId, action: 'add' } });
}

/**
 * tag_added シナリオの登録を保証する。attachTagAndFireSideEffects の内部処理と
 * 同じ規則だが、そちらの `added` フラグに依存しないので、タグ付与後に落ちた
 * 処理を再実行で復旧できる。
 *
 * enrollFriendInScenario の INSERT OR IGNORE は部分 UNIQUE
 * (friend_id, scenario_id) WHERE status != 'completed' に守られるが、完了済み
 * 登録は素通しするため、状態を問わない既登録チェックを添えて二重登録を防ぐ。
 */
export async function ensureTagScenarioEnrollment(
  db: D1Database,
  friendId: string,
  tagId: string,
): Promise<void> {
  const scenarios = await db
    .prepare(
      `SELECT id FROM scenarios
        WHERE trigger_type = 'tag_added' AND trigger_tag_id = ? AND is_active = 1`,
    )
    .bind(tagId)
    .all<{ id: string }>();

  for (const scenario of scenarios.results) {
    const existing = await db
      .prepare(`SELECT id FROM friend_scenarios WHERE friend_id = ? AND scenario_id = ?`)
      .bind(friendId, scenario.id)
      .first<{ id: string }>();
    if (existing) continue;
    await enrollFriendInScenario(db, friendId, scenario.id);
  }
}

// ─── 応募の到達段タグ (§5.3 遡及紐づけ) ──────────────────────────────────────

/** 当該応募の遷移履歴に現れた status。activity_log は遷移バッチと同一トランザクション */
export async function reachedStatusesOf(
  db: D1Database,
  applicationId: string,
  currentStatus: string,
): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT detail FROM juku_activity_log WHERE application_id = ? AND kind = 'status'`,
    )
    .bind(applicationId)
    .all<{ detail: string | null }>();

  const statuses = new Set<string>([currentStatus]);
  for (const row of rows.results) {
    const to = statusFromLogDetail(row.detail);
    if (to) statuses.add(to);
  }
  return [...statuses];
}

function statusFromLogDetail(detail: string | null): string | null {
  if (!detail) return null;
  try {
    const parsed = JSON.parse(detail) as { to?: unknown };
    return typeof parsed.to === 'string' ? parsed.to : null;
  } catch {
    return null;
  }
}

/**
 * 紐づいた応募に「到達済みの全段」のタグを付ける (遡及紐づけ)。
 * 現在状態だけでは未紐づけのまま当選 → 辞退が済んだ応募の `_当選` を導出できない
 * ため、activity_log の履歴も到達集合に混ぜる。
 */
export async function attachJukuApplicationStageTags(
  db: D1Database,
  application: { id: string; cohort: string; friend_id: string | null; status: string },
  options: { push?: ImmediatePushContext } = {},
): Promise<{ attached: number }> {
  if (!application.friend_id) return { attached: 0 };

  const statuses = await reachedStatusesOf(db, application.id, application.status);
  let attached = 0;

  for (const name of reachedStageTagNames(application.cohort, statuses)) {
    const tagId = await ensureTagByName(db, name);
    const { added } = await attachFunnelTag(db, application.friend_id, tagId, {
      push: options.push,
    });
    if (added) attached += 1;
  }

  return { attached };
}

// ─── 自己修復 (§5.4) ─────────────────────────────────────────────────────────

export interface JukuFunnelSelfHealOptions {
  push?: ImmediatePushContext;
  budget?: JukuFunnelBudget;
  now?: Date;
}

export interface JukuFunnelSelfHealResult {
  /** 意図の完遂 (タグ INSERT 前に落ちた pending) */
  pendingCompleted: number;
  /** 副作用だけ補償した pending */
  pendingRefired: number;
  /** tag_preexisted=1 で refire せず消した pending */
  pendingDiscarded: number;
  /** 計算分類と保存値が食い違って reconcile した応募群 */
  reconciled: number;
  attached: number;
  /** 予算・上限で次回に持ち越した付与件数 */
  deferred: number;
  /** 予算切れで次回に持ち越した走査・milestone 調整の件数 (silent cap にしない) */
  deferredScans: number;
  milestonesRederived: number;
  statements: number;
}

interface DerivedTag {
  lineAccountId: string;
  friendId: string;
  name: string;
}

interface ScannedApplication extends JukuApplicationWithSubmission {
  /** 計算分類での重複種別 (保存値ではない) */
  computedKind: 'old' | 'new' | null;
}

/**
 * 現在状態から導出できるタグを全量再導出して不足分だけ付与する (剥奪はしない)。
 *
 * 6h tick が **同期とは独立に毎回**呼ぶ (判断 #15) — 説明会同期の env / config が
 * 未設定でも、応募・診断由来のタグ修復と pending 回収は動く。
 */
export async function runJukuFunnelTagSelfHeal(
  db: D1Database,
  options: JukuFunnelSelfHealOptions = {},
): Promise<JukuFunnelSelfHealResult> {
  const budget = options.budget ?? createJukuFunnelBudget();
  const now = options.now ?? new Date();
  const result: JukuFunnelSelfHealResult = {
    pendingCompleted: 0,
    pendingRefired: 0,
    pendingDiscarded: 0,
    reconciled: 0,
    attached: 0,
    deferred: 0,
    deferredScans: 0,
    milestonesRederived: 0,
    statements: 0,
  };

  const spend = (statements: number): void => {
    budget.consume(statements);
    result.statements += statements;
  };

  // 手順 1: stale pending の回収
  if (budget.remaining >= PENDING_RECOVERY_COST) {
    await recoverStalePending(db, now, budget, spend, result, options.push);
  }

  const derived: DerivedTag[] = [];

  // 手順 2: 説明会ミラー → 説明会 4 種
  if (budget.remaining > 0) {
    spend(1);
    derived.push(...(await deriveSeminarTags(db, now)));
  }

  // 手順 3: 応募 → `_応募` + 到達済み段
  const scanned = budget.remaining > 0 ? await scanApplications(db, spend) : [];
  const applicationTags = await deriveApplicationTags(db, scanned, budget, spend);
  derived.push(...applicationTags.tags);
  result.deferredScans += applicationTags.skipped;
  const unresolvedDuplicateGroups = await repairStoredDuplicateMarks(
    db,
    scanned,
    budget,
    spend,
    result,
  );

  // 手順 4: 診断結果 → 診断_受診済み
  if (budget.remaining > 0) {
    spend(1);
    derived.push(...(await deriveDiagnosisTags(db)));
  }

  // 手順 4.5: payments → `塾<期>_入金済み` (決済実装要件定義書 §8-3)
  if (budget.remaining > 0) {
    spend(1);
    derived.push(...(await derivePaidTags(db)));
  }

  // 手順 5: applied milestone の全量調整。groups/submissions (帰属チェックの
  // 提出日時集合) は scanned 全体 (フィルタ前) から作る — round 粒度で scanned
  // 自体を絞ると、同じ friend×cohort の他 round の提出日時が集合から漏れ、
  // 帰属チェック (c) が正しい reached_at を「解除済み由来」と誤判定して恒久
  // 上書きしかねない。未解決グループの除外は関数内部で friend×cohort 粒度に
  // 畳んで (i) insert-only 観測 と (ii) 再導出 target 生成 の 2 箇所にだけ適用する
  if (budget.remaining > 0) {
    await adjustAppliedMilestones(db, scanned, budget, spend, result, unresolvedDuplicateGroups);
  }

  // 手順 6: 差分だけ付与
  await attachMissingTags(db, derived, budget, spend, result, options.push);

  return result;
}

interface PendingRow {
  friend_id: string;
  tag_id: string;
  tag_preexisted: number;
}

async function recoverStalePending(
  db: D1Database,
  now: Date,
  budget: JukuFunnelBudget,
  spend: (statements: number) => void,
  result: JukuFunnelSelfHealResult,
  push?: ImmediatePushContext,
): Promise<void> {
  const cutoff = toJstString(new Date(now.getTime() - PENDING_STALE_MS));
  const rows = await db
    .prepare(
      `SELECT friend_id, tag_id, tag_preexisted FROM juku_tag_effect_pending
        WHERE created_at <= ?`,
    )
    .bind(cutoff)
    .all<PendingRow>();
  spend(1);

  for (const row of rows.results) {
    if (budget.remaining < PENDING_RECOVERY_COST) break;

    const { added } = await attachTagAndFireSideEffects(db, row.friend_id, row.tag_id, push);
    spend(ATTACH_STATEMENT_COST);

    if (added) {
      // タグ INSERT 前にクラッシュした意図の完遂。refire だけでは付与漏れが残る
      result.pendingCompleted += 1;
    } else if (row.tag_preexisted === 1) {
      // claim 時点でタグが既にあった = 定常状態への再付与の残骸。無条件 refire だと
      // 同一状態で tag_change を重複発火する (契約 1 違反)
      result.pendingDiscarded += 1;
    } else {
      // 意図の後にタグが生まれた = 自分の付与が途中で落ちた可能性。
      // シナリオ登録前クラッシュもここで回収する
      await refireTagChange(db, row.friend_id, row.tag_id);
      await ensureTagScenarioEnrollment(db, row.friend_id, row.tag_id);
      spend(3);
      result.pendingRefired += 1;
    }

    await deleteTagEffectPending(db, row.friend_id, row.tag_id);
    spend(1);
  }
}

/** 人 × 期 単位で判定する (行単位で付けない — Phase 1 §5-2 規則 1) */
async function deriveSeminarTags(db: D1Database, now: Date): Promise<DerivedTag[]> {
  const rows = await aggregateJukuSeminarTagFacts(db, toJstString(now));

  const derived: DerivedTag[] = [];
  for (const row of rows) {
    const names = seminarTagNames(row.cohort);
    const base = { lineAccountId: row.line_account_id, friendId: row.friend_id };
    // 行があれば申込 (取消の有無を問わない)
    derived.push({ ...base, name: names.applied });
    if (row.attended === 1) derived.push({ ...base, name: names.attended });
    if (row.not_attended === 1) derived.push({ ...base, name: names.notAttended });
    if (row.cancelled === 1) derived.push({ ...base, name: names.cancelled });
  }
  return derived;
}

/**
 * 重複判定グループのキー (friend × 期 × 募集ラウンド)。scanApplications の
 * グルーピング・repairStoredDuplicateMarks の未解決グループ追跡・自己修復
 * 呼び出し元の除外フィルタで同じキー形式を共有する (別形式で計算すると
 * 正しい行でも一致判定が食い違う)
 */
function applicationGroupKey(row: {
  friend_id: string | null;
  cohort: string;
  round: number;
}): string {
  return [row.friend_id, row.cohort, row.round].join('\u0000');
}

/**
 * friend 解決済みの応募を全量読み、reconcile と同じ規則で分類を毎回計算する。
 *
 * 保存済み duplicate_kind を信用しない: intake の応募作成後・reconcile 前に
 * クラッシュした応募は duplicate_kind = NULL の**未分類**であり、保存値をそのまま
 * 有効とみなすと、後で重複と確定する応募へ剥奪不能な段タグと誤った applied
 * milestone を残す。
 */
async function scanApplications(
  db: D1Database,
  spend: (statements: number) => void,
): Promise<ScannedApplication[]> {
  const rows = await listJukuApplicationsWithSubmissions(db);
  spend(1);

  const { classifyJukuDuplicates } = await import('./juku-intake.js');
  const scanned: ScannedApplication[] = [];

  // 分類のスコープは reconcileDuplicates と同一 (friend × 期 × 募集ラウンド、
  // duplicate_cleared = 0 を除外、提出日時の昇順)。違う集合で計算すると、
  // 正しい行でも保存値と食い違って毎 tick reconcile が走り続ける
  for (const group of groupBy(rows, applicationGroupKey).values()) {
    const target = group.filter((row) => row.duplicate_cleared === 0);
    const classification = new Map(
      classifyJukuDuplicates(target).map((entry) => [entry.id, entry.duplicateKind]),
    );
    for (const row of group) {
      scanned.push({
        ...row,
        // 手動解除済みは分類の対象外 = 有効に戻る (Phase 1 §4-2)
        computedKind: row.duplicate_cleared === 1 ? null : classification.get(row.id) ?? null,
      });
    }
  }

  return scanned;
}

async function deriveApplicationTags(
  db: D1Database,
  scanned: ScannedApplication[],
  budget: JukuFunnelBudget,
  spend: (statements: number) => void,
): Promise<{ tags: DerivedTag[]; skipped: number }> {
  const tags: DerivedTag[] = [];
  let skipped = 0;

  // 走査順を毎 tick シャッフルする。安定順のまま予算切れで打ち切ると、常に同じ
  // 尾側の応募だけが飢餓する (skip 件数の記録は維持するので観測可能性は失わない)
  for (const application of shuffled(scanned)) {
    if (application.computedKind !== null || !application.friend_id) continue;
    // 履歴の読み出しも共有予算から引く。足りなくなったら残りは次回 tick が拾う
    // (milestone の調整は scanned 全体から行うので欠けない)。件数は返して記録する
    if (budget.remaining < ATTACH_STATEMENT_COST) {
      skipped += 1;
      continue;
    }

    const statuses = await reachedStatusesOf(db, application.id, application.status);
    spend(1);
    for (const name of reachedStageTagNames(application.cohort, statuses)) {
      tags.push({
        lineAccountId: application.line_account_id,
        friendId: application.friend_id,
        name,
      });
    }
  }

  return { tags, skipped };
}

/**
 * 計算分類と保存値が食い違うグループの保存値を修復する。
 * 計算上の除外だけだと、保存値を参照する KPI・選考ボード・通知対象が未分類の
 * 重複応募を恒久的に有効扱いする。reconcile は冪等・全体再構成型なので追加起動は安全。
 *
 * reconcile が失敗した、または予算不足で未実施のグループのキーを呼び出し元へ
 * 返す。呼び出し元はこれを使って applied milestone の全量調整 (§6) からその
 * グループを除外する — 保存値と食い違ったままの computed 分類を根拠に
 * reached_at を書くと、reconcile 後に変わり得る分類で誤った値を確定させかねない。
 */
async function repairStoredDuplicateMarks(
  db: D1Database,
  scanned: ScannedApplication[],
  budget: JukuFunnelBudget,
  spend: (statements: number) => void,
  result: JukuFunnelSelfHealResult,
): Promise<Set<string>> {
  const unresolved = new Set<string>();
  const stale = scanned.filter(
    (row) => row.duplicate_cleared === 0 && row.duplicate_kind !== row.computedKind,
  );
  if (stale.length === 0) return unresolved;

  const { reconcileDuplicates } = await import('./juku-intake.js');
  // グループ単位でまとめる。予算見積りは「読み (1) + グループ内の不一致行数」
  // (一律 ATTACH_STATEMENT_COST だと、少人数の重複グループでも大人数のグループと
  // 同じ予算を引いてしまい、残余の見積りが実態からずれる)
  const groups = groupBy(stale, applicationGroupKey);

  for (const [key, rows] of groups) {
    const cost = 1 + rows.length;
    if (budget.remaining < cost) {
      unresolved.add(key);
      continue;
    }

    try {
      await reconcileDuplicates(db, rows[0]);
      result.reconciled += 1;
    } catch (err) {
      console.error('juku-funnel-self-heal reconcile error:', err);
      unresolved.add(key);
    }
    spend(cost);
  }

  return unresolved;
}

async function deriveDiagnosisTags(db: D1Database): Promise<DerivedTag[]> {
  // superseded を問わない (経験の記録)
  const rows = await db
    .prepare(
      `SELECT DISTINCT a.line_account_id, a.friend_id
         FROM juku_diagnosis_results d
         JOIN juku_applications a ON a.id = d.application_id
        WHERE d.application_id IS NOT NULL AND a.friend_id IS NOT NULL`,
    )
    .all<{ line_account_id: string; friend_id: string }>();

  return rows.results.map((row) => ({
    lineAccountId: row.line_account_id,
    friendId: row.friend_id,
    name: DIAGNOSIS_TAG,
  }));
}

/**
 * 入金済みタグの導出 (決済実装要件定義書 §8-3)。friend・cohort の正は応募側。
 *
 * `effects_status='held'` を除くのが要点 — 取消済み / 無効化中の行への入金は人の
 * 裁定待ちで、裁定前にタグを先行付与しない。**剥奪はしない**（返金・expired への
 * 転落でもタグは残る。タグは経験の記録で、金額の正は §12-2 の決済記録が持つ）。
 */
async function derivePaidTags(db: D1Database): Promise<DerivedTag[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT a.line_account_id, a.friend_id, a.cohort
         FROM payments p
         JOIN juku_applications a ON a.id = p.target_id
        WHERE p.purpose = 'juku_tuition'
          AND p.status = 'paid'
          AND p.effects_status != 'held'
          AND a.friend_id IS NOT NULL`,
    )
    .all<{ line_account_id: string; friend_id: string; cohort: string }>();

  return rows.results.map((row) => ({
    lineAccountId: row.line_account_id,
    friendId: row.friend_id,
    name: jukuTagName(row.cohort, 'paid'),
  }));
}

/**
 * applied milestone の全量調整 (§6)。
 * (a) 有効応募を friend × cohort で集約した最早提出日を **INSERT 専用**で観測
 *     (導入前応募の backfill を兼ねる。earlier-only にすると正本再選定で
 *      reached_at が古い提出日へ動き「状態変化では動かない」と矛盾する)
 * (b) 当該 cohort に応募を 1 件も持たない milestone は再導出で削除
 * (c) reached_at が現在紐づく応募の提出日時集合に無い = 解除済み応募由来なので
 *     残存する有効応募の最早値へ再導出
 */
async function adjustAppliedMilestones(
  db: D1Database,
  scanned: ScannedApplication[],
  budget: JukuFunnelBudget,
  spend: (statements: number) => void,
  result: JukuFunnelSelfHealResult,
  /**
   * repairStoredDuplicateMarks が返す未解決グループ (friend × cohort × round 粒度)。
   * groups/submissions 自体は scanned 全体 (フィルタ前) から作り、除外は
   * friend×cohort 粒度に畳んで observe と再導出 target 生成の 2 箇所にだけ効かせる
   * (round 粒度で scanned を絞ると、同じ friend×cohort の他 round の提出日時が
   * submissions から漏れ、帰属チェック (c) が誤判定する)
   */
  unresolvedDuplicateGroups: Set<string> = new Set(),
): Promise<void> {
  interface AppliedGroup {
    lineAccountId: string;
    friendId: string;
    cohort: string;
    earliestValid: string | null;
    /** 有効・重複マークを問わない提出日時 */
    submissions: number[];
  }
  const groups = new Map<string, AppliedGroup>();
  /** 未解決 round を 1 件でも含む friend×cohort (groups と同じ key 形式) */
  const unresolvedFriendCohorts = new Set<string>();

  for (const application of scanned) {
    if (!application.friend_id) continue;
    const key = [application.line_account_id, application.friend_id, application.cohort].join(
      '\u0000',
    );
    const group =
      groups.get(key) ??
      ({
        lineAccountId: application.line_account_id,
        friendId: application.friend_id,
        cohort: application.cohort,
        earliestValid: null,
        submissions: [],
      } satisfies AppliedGroup);
    groups.set(key, group);

    const at = Date.parse(application.submission_created_at);
    if (!Number.isNaN(at)) group.submissions.push(at);
    if (unresolvedDuplicateGroups.has(applicationGroupKey(application))) {
      unresolvedFriendCohorts.add(key);
    }
    if (application.computedKind !== null) continue;
    if (
      group.earliestValid === null ||
      at < Date.parse(group.earliestValid)
    ) {
      group.earliestValid = application.submission_created_at;
    }
  }

  // (a) 応募単位で逐次 observe しない。INSERT 専用のため先に処理された応募の日付が
  // 固定され、複数 round を持つ人で後日の応募が先に来ると初到達日を恒久的に誤る。
  // 未解決 round を含む friend×cohort は今回 observe しない (次回 tick へ持ち越す —
  // reconcile 後に変わり得る分類を根拠に確定させない)
  const observations = new Map<string, Array<{ cohort: string; subjectKey: string; reachedAt: string }>>();
  for (const [key, group] of groups) {
    if (!group.earliestValid || unresolvedFriendCohorts.has(key)) continue;
    const list = observations.get(group.lineAccountId) ?? [];
    list.push({ cohort: group.cohort, subjectKey: group.friendId, reachedAt: group.earliestValid });
    observations.set(group.lineAccountId, list);
  }

  for (const [accountId, entries] of observations) {
    if (budget.remaining < entries.length) {
      result.deferredScans += entries.length;
      continue;
    }
    const observed = await observeJukuMilestones(
      db,
      accountId,
      entries.map((entry) => ({ ...entry, stage: 'applied' })),
      'insert-only',
    );
    spend(observed.statements);
  }

  // (b)(c) 帰属の取り残しは再導出だけが直す (milestone の DELETE は再導出経路のみ)
  if (budget.remaining < 1) return;
  const milestones = await listJukuMilestones(db, { stage: 'applied' });
  spend(1);

  const targetsByAccount = new Map<string, JukuMilestoneTarget[]>();
  for (const milestone of milestones) {
    const key = [milestone.line_account_id, milestone.subject_key, milestone.cohort].join('\u0000');
    // 未解決 round を含む friend×cohort は再導出しない (次回 tick へ持ち越す) —
    // reconcile 後に変わり得る分類を根拠に reached_at を確定させかねないため
    if (unresolvedFriendCohorts.has(key)) continue;

    const group = groups.get(key);
    const reachedAt = Date.parse(milestone.reached_at);
    const attributed =
      group !== undefined && group.submissions.some((at) => at === reachedAt);
    if (attributed) continue;

    const list = targetsByAccount.get(milestone.line_account_id) ?? [];
    list.push({ cohort: milestone.cohort, stage: 'applied', subjectKey: milestone.subject_key });
    targetsByAccount.set(milestone.line_account_id, list);
  }

  for (const [accountId, targets] of targetsByAccount) {
    // 1 target あたり最低 3 文 (readCurrentReachedAt + resolveEvidence + write) に
    // CAS リトライの余裕を見て 4 倍で着手判定する (spend は実測値のまま)
    if (budget.remaining < targets.length * 4) {
      result.deferredScans += targets.length;
      continue;
    }
    const rederived = await rederiveJukuMilestones(db, accountId, targets);
    spend(rederived.statements);
    result.milestonesRederived += rederived.deleted + rederived.written;
    if (rederived.unresolved > 0) {
      // CAS が最大試行回数まで通らなかった target。次回 tick が再試行するので
      // 致命ではないが、無言にせずログに残す (silent cap にしない設計方針)
      console.warn(
        `juku-funnel-self-heal rederive unresolved: ${rederived.unresolved} target(s) for account ${accountId}`,
      );
    }
  }
}

async function attachMissingTags(
  db: D1Database,
  derived: DerivedTag[],
  budget: JukuFunnelBudget,
  spend: (statements: number) => void,
  result: JukuFunnelSelfHealResult,
  push?: ImmediatePushContext,
): Promise<void> {
  if (derived.length === 0) return;

  // タグ名解決も 1 件ずつ予算チェックする。all-or-nothing (総額に僅かでも足り
  // なければ全件を次回へ) だと、進められる分まで丸ごと持ち越してしまう
  const names = [...new Set(derived.map((entry) => entry.name))];
  const tagIds = new Map<string, string>();
  for (const name of names) {
    if (budget.remaining < 2) break;
    tagIds.set(name, await ensureTagByName(db, name));
    spend(2);
  }
  if (tagIds.size === 0) {
    result.deferred += derived.length;
    return;
  }

  const resolvable = derived.filter((entry) => tagIds.has(entry.name));
  result.deferred += derived.length - resolvable.length;

  const attachedPairs = new Set<string>();
  for (const ids of chunk([...tagIds.values()], 50)) {
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await db
      .prepare(`SELECT friend_id, tag_id FROM friend_tags WHERE tag_id IN (${placeholders})`)
      .bind(...ids)
      .all<{ friend_id: string; tag_id: string }>();
    spend(1);
    for (const row of rows.results) attachedPairs.add(`${row.friend_id}\u0000${row.tag_id}`);
  }

  const missing: Array<{ friendId: string; tagId: string }> = [];
  const queued = new Set<string>();
  for (const entry of resolvable) {
    const tagId = tagIds.get(entry.name)!;
    const key = `${entry.friendId}\u0000${tagId}`;
    if (attachedPairs.has(key) || queued.has(key)) continue;
    queued.add(key);
    missing.push({ friendId: entry.friendId, tagId });
  }

  // 定常状態では 0 件 = 契約 1。打ち切りは silent cap にせず件数を返す
  const cap = Math.min(ATTACH_CAP, Math.floor(budget.remaining / ATTACH_STATEMENT_COST));
  for (const [index, entry] of missing.entries()) {
    if (index >= cap) {
      result.deferred += missing.length - index;
      break;
    }
    try {
      await attachFunnelTag(db, entry.friendId, entry.tagId, { push });
      result.attached += 1;
    } catch (err) {
      console.error('juku-funnel-self-heal attach error:', err);
    }
    spend(ATTACH_STATEMENT_COST);
  }
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = out.get(key) ?? [];
    list.push(item);
    out.set(key, list);
  }
  return out;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Fisher-Yates。元配列は変更しない (他の呼び出し元と共有される scanned を守る) */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
