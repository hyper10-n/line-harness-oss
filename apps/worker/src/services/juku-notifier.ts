/**
 * 当落通知 (spec §7.5 / 実装要件定義書 §4.3)。
 *
 * この 1 ファイルが「誰に送れるか」の唯一の定義を持つ。対象抽出・7 種内訳・
 * テストゲートの hash・宛先ループを分けて別々に持つと、画面の件数とサーバーが
 * 実際に送る集合がずれる — 誤送信 0 件の要件はそのずれから破れる。
 *
 * 送信は宛先ごとに claim (条件付き INSERT) → push → 確定 の 3 手。claim が
 * 通らなかった宛先は「テスト時と状態が変わった」= 未消化として次回に回る。
 */

import {
  claimJukuNotificationTarget,
  isJukuNotificationSendable,
  listJukuOverCapacityClasses,
  resolveJukuNotification,
  toJstString,
  type JukuNotificationRow,
  type JukuNotificationTargetSnapshot,
  type JukuNotificationTypeCode,
} from '@line-crm/db';

/** 通知種別と対象状態は 1:1 (spec §7.5.1)。他状態が混ざる経路を作らない */
export const NOTIFICATION_TARGET_STATUS: Record<JukuNotificationTypeCode, string> = {
  accepted: 'accepted',
  rejected: 'rejected',
  waitlisted: 'waitlisted',
  promoted: 'promoted',
};

export const NOTIFICATION_TYPES: JukuNotificationTypeCode[] = [
  'accepted',
  'rejected',
  'waitlisted',
  'promoted',
];

/** 当選系。定員超過があると送信自体をブロックする (spec §7.4.2) */
const SEATED_NOTIFICATION_TYPES: JukuNotificationTypeCode[] = ['accepted', 'promoted'];

/** 繰り上げ当選の入金期限。送信成功時点から起算する (spec §7.5.1) */
export const PROMOTION_DEADLINE_HOURS = 48;

/** 通知の判定に要る応募の射影。回答 JSON の解釈は呼び出し側 (routes) が済ませる */
export interface JukuNotifierApplication {
  id: string;
  round: number;
  status: string;
  classCode: string | null;
  friendId: string | null;
  lineUserId: string | null;
  isFollowing: boolean;
  duplicateKind: 'old' | 'new' | null;
  applicantName: string | null;
}

/** 内訳 1 件。unknown / failed は解消操作に通知行の id が要る */
export interface JukuExcludedTarget {
  application: JukuNotifierApplication;
  notification: JukuNotificationRow | null;
}

/**
 * 除外の 7 種 (screens §4-3)。分類は相互排他で、優先順位は
 * 重複(旧) → 重複(新) → 送信済み → 送信失敗 → 結果不明 → 未紐づけ → ブロック済み。
 * 上位に分類された者は下位に数えないので `対象 − 内訳合計 = 送信できる` が常に成立する。
 */
export interface JukuNotificationBreakdown {
  duplicateOld: JukuExcludedTarget[];
  duplicateNew: JukuExcludedTarget[];
  alreadySent: JukuExcludedTarget[];
  failed: JukuExcludedTarget[];
  unknown: JukuExcludedTarget[];
  unlinked: JukuExcludedTarget[];
  blocked: JukuExcludedTarget[];
}

export interface JukuNotificationTargets {
  type: JukuNotificationTypeCode;
  /** 対象 = 選択ラウンド内で対象状態にある応募者 (重複を含む) */
  targets: JukuNotifierApplication[];
  sendable: JukuNotifierApplication[];
  breakdown: JukuNotificationBreakdown;
}

const emptyBreakdown = (): JukuNotificationBreakdown => ({
  duplicateOld: [],
  duplicateNew: [],
  alreadySent: [],
  failed: [],
  unknown: [],
  unlinked: [],
  blocked: [],
});

/**
 * 対象抽出と 7 種内訳 (spec §7.5.2 手順 1-2)。
 *
 * 母集団に重複応募を含めるのが要点。選考ボードのサマリーは重複(旧) を最初から
 * 除いた件数を出すが、通知は「対象 13 名 − 重複(旧) 1 名 …」と差し引きを見せる
 * 画面なので、除外を数える前に落としてはいけない。
 *
 * 「送信済み」に alt_contact を含める (代替連絡を記録した相手は消化済み)。
 * 「結果不明」に sending を含める (中断で残った送信中は表示・除外とも結果不明と
 * 同一 — spec §7.5.2 ガード⑥)。
 */
export function classifyNotificationTargets(
  applications: JukuNotifierApplication[],
  notifications: JukuNotificationRow[],
  input: { type: JukuNotificationTypeCode; round: number },
): JukuNotificationTargets {
  const byApplication = new Map<string, JukuNotificationRow>();
  for (const row of notifications) {
    if (row.type === input.type) byApplication.set(row.application_id, row);
  }

  const targetStatus = NOTIFICATION_TARGET_STATUS[input.type];
  const targets = applications.filter(
    (app) => app.round === input.round && app.status === targetStatus,
  );

  const breakdown = emptyBreakdown();
  const sendable: JukuNotifierApplication[] = [];

  for (const application of targets) {
    const notification = byApplication.get(application.id) ?? null;
    const entry: JukuExcludedTarget = { application, notification };

    if (application.duplicateKind === 'old') {
      breakdown.duplicateOld.push(entry);
    } else if (application.duplicateKind === 'new') {
      breakdown.duplicateNew.push(entry);
    } else if (notification?.result === 'success' || notification?.result === 'alt_contact') {
      breakdown.alreadySent.push(entry);
    } else if (notification?.result === 'failed') {
      breakdown.failed.push(entry);
    } else if (notification?.result === 'unknown' || notification?.result === 'sending') {
      breakdown.unknown.push(entry);
    } else if (!application.friendId || !application.lineUserId) {
      breakdown.unlinked.push(entry);
    } else if (!application.isFollowing) {
      // push はブロック済みでも 200 を返すので、送ってから気づくことができない
      breakdown.blocked.push(entry);
    } else {
      sendable.push(application);
    }
  }

  return { type: input.type, targets, sendable, breakdown };
}

export function breakdownCounts(breakdown: JukuNotificationBreakdown): Record<string, number> {
  return {
    duplicateOld: breakdown.duplicateOld.length,
    duplicateNew: breakdown.duplicateNew.length,
    alreadySent: breakdown.alreadySent.length,
    failed: breakdown.failed.length,
    unknown: breakdown.unknown.length,
    unlinked: breakdown.unlinked.length,
    blocked: breakdown.blocked.length,
  };
}

/** 当選系は期内に定員超過クラスがある間ブロック (対象外クラスの超過も玉突きになる) */
export function isCapacityBlocked(
  type: JukuNotificationTypeCode,
  overCapacityClasses: string[],
): boolean {
  return SEATED_NOTIFICATION_TYPES.includes(type) && overCapacityClasses.length > 0;
}

// ─── テストゲート (3 hash) ────────────────────────────────────────────────────

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 種別 + 本文。同一本文の text ↔ Flex 切り替えも検出する */
export function hashTemplateContent(messageType: string, content: string): Promise<string> {
  return sha256Hex(JSON.stringify([messageType, content]));
}

/** キー順を固定する。入力順の違いで「テストからやり直し」が出ると復旧できない */
export function hashVariables(variables: Record<string, string>): Promise<string> {
  const sorted = Object.keys(variables)
    .sort()
    .map((key) => [key, variables[key]]);
  return sha256Hex(JSON.stringify(sorted));
}

export function targetSnapshotOf(
  application: JukuNotifierApplication,
): JukuNotificationTargetSnapshot {
  return {
    applicationId: application.id,
    friendId: application.friendId!,
    lineUserId: application.lineUserId!,
    status: application.status,
    classCode: application.classCode,
  };
}

/**
 * 「送信できる」集合 + 除外内訳の件数の hash。紐づけ変更・ブロック・重複扱い・
 * 通知消化・配席のいずれが変わっても値が変わり、テストが無効化される。
 * 並びは applicationId 昇順に固定する (取得順に依存させない)。
 */
export function hashTargets(
  snapshots: JukuNotificationTargetSnapshot[],
  counts: Record<string, number>,
): Promise<string> {
  const sorted = [...snapshots]
    .sort((a, b) => a.applicationId.localeCompare(b.applicationId))
    .map((s) => [s.applicationId, s.friendId, s.lineUserId, s.status, s.classCode]);
  const countPairs = Object.keys(counts)
    .sort()
    .map((key) => [key, counts[key]]);
  return sha256Hex(JSON.stringify([sorted, countPairs]));
}

// ─── 変数の展開 (§4.3 判断 #11) ───────────────────────────────────────────────

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;

/** テンプレートが要求する変数名。手入力欄の生成と未入力チェックに使う */
export function collectPlaceholders(content: string): string[] {
  return [...new Set([...content.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/** 応募から自動で決まる変数。手入力変数 (期限等) は送信実行時に指定する */
export const AUTO_VARIABLE_KEYS = ['name', 'class', 'classTime', 'classSchedule'] as const;

/**
 * 種別ごとの変数の許可規則 (§4.3 判断 #11)。
 *
 * 繰り上げ当選の 48h は「ご連絡から 48 時間以内」の相対表現とし、計時は
 * システムの promotion_deadline が正 — 送信時に人が入れた固定日付が本文に
 * 載ると、送信の遅れや代替連絡の起算とずれた期限が相手に届く。
 */
export const FORBIDDEN_VARIABLE_KEYS: Record<JukuNotificationTypeCode, string[]> = {
  accepted: [],
  rejected: [],
  waitlisted: [],
  promoted: ['deadline'],
};

/** LINE へ送れるテンプレート種別。image・carousel 等は通知では扱わない */
export const SUPPORTED_TEMPLATE_TYPES = ['text', 'flex'] as const;

export function isSupportedTemplateType(messageType: string): messageType is 'text' | 'flex' {
  return (SUPPORTED_TEMPLATE_TYPES as readonly string[]).includes(messageType);
}

/** 本文が使っている、この種別では使えない変数 */
export function forbiddenVariablesIn(
  type: JukuNotificationTypeCode,
  content: string,
): string[] {
  const forbidden = FORBIDDEN_VARIABLE_KEYS[type];
  return collectPlaceholders(content).filter((key) => forbidden.includes(key));
}

/**
 * 手入力が要る変数のうち、値が空 (未入力・空白だけ) のもの。
 *
 * 展開後に `{{...}}` が残るかで見ると、空文字が入っていた場合は「置換に成功した」
 * ことになり、氏名や期限が抜けた本文がそのまま送られてしまう。
 */
export function missingVariableValues(
  content: string,
  variables: Record<string, string>,
): string[] {
  return collectPlaceholders(content)
    .filter((key) => !(AUTO_VARIABLE_KEYS as readonly string[]).includes(key))
    .filter((key) => !(variables[key] ?? '').trim());
}

export function buildAutoVariables(
  application: JukuNotifierApplication,
  classes: Array<{ code: string; weekdayTime: string; schedule: string }>,
): Record<string, string> {
  const cls = classes.find((c) => c.code === application.classCode);
  return {
    name: application.applicantName ?? '',
    class: application.classCode ?? '',
    classTime: cls?.weekdayTime ?? '',
    classSchedule: cls?.schedule ?? '',
  };
}

function replacePlaceholders(text: string, variables: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (match, key: string) =>
    variables[key] !== undefined ? variables[key] : match,
  );
}

/**
 * Flex は JSON.parse してから文字列ノードを走査して置換する。生文字列置換だと
 * 変数値の引用符・改行で JSON 全体が壊れる (§4.3)。
 */
function replaceInJson(node: unknown, variables: Record<string, string>): unknown {
  if (typeof node === 'string') return replacePlaceholders(node, variables);
  if (Array.isArray(node)) return node.map((child) => replaceInJson(child, variables));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = replaceInJson(value, variables);
    }
    return out;
  }
  return node;
}

export interface RenderedMessage {
  messageType: 'text' | 'flex';
  content: string;
  /** 値が埋まらなかった変数名。1 つでもあれば送信させない */
  missing: string[];
}

export type RenderTemplateResult =
  | { ok: true; rendered: RenderedMessage }
  /** LINE が受け付けない種別 (image・carousel 等) */
  | { ok: false; reason: 'unsupported_type' }
  /** Flex テンプレートが JSON として読めない */
  | { ok: false; reason: 'invalid_flex' };

/**
 * 変数の展開。Flex は JSON.parse に失敗したら描画しない — 生文字列置換に
 * 落とすと、壊れた JSON がそのまま可視テキストとして相手に届く経路ができる。
 */
export function renderTemplate(
  messageType: string,
  content: string,
  variables: Record<string, string>,
): RenderTemplateResult {
  if (!isSupportedTemplateType(messageType)) return { ok: false, reason: 'unsupported_type' };

  let rendered: string;
  if (messageType === 'flex') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return { ok: false, reason: 'invalid_flex' };
    }
    rendered = JSON.stringify(replaceInJson(parsed, variables));
  } else {
    rendered = replacePlaceholders(content, variables);
  }
  return {
    ok: true,
    rendered: { messageType, content: rendered, missing: collectPlaceholders(rendered) },
  };
}

// ─── 宛先ループ (§4.3) ───────────────────────────────────────────────────────

export interface JukuNotifierEnv {
  DB: D1Database;
  LINE_CHANNEL_ACCESS_TOKEN: string;
}

/**
 * ループに渡す 1 件分。宛先そのものは渡さない — 送り先は run の
 * expected_targets が正で、呼び出し側が組んだ宛先で push できてしまうと
 * claim の一致条件をすり抜ける経路が復活する。
 */
export interface SendTargetInput {
  application: JukuNotifierApplication;
  rendered: RenderedMessage;
}

export interface SendTargetOutcome {
  applicationId: string;
  applicantName: string | null;
  /** 失敗者の個別トーク導線に使う (screens §4-5)。一括再送は置かない */
  friendId: string;
  /** claim できなかった宛先。テスト後に状態が変わった or 既に消化済み */
  result: 'success' | 'failed' | 'unknown' | 'skipped';
  notificationId: string | null;
  error: string | null;
}

export interface ExecuteSendResult {
  outcomes: SendTargetOutcome[];
  /** 送信中に検知した定員超過クラス。空でなければループを打ち切っている */
  abortedByCapacity: string[];
}

export interface ExecuteSendInput {
  runId: string;
  cohort: string;
  type: JukuNotificationTypeCode;
  templateId: string | null;
  lineAccountId: string;
  accessToken: string;
  actorStaffId: string | null;
  actorName: string | null;
  targets: SendTargetInput[];
}

/**
 * 本送信。宛先ごとに
 *   ① 当選系は定員超過の再評価 (超過を検知したらその場でループを打ち切る)
 *   ② 条件付き INSERT で claim (0 行 = skipped。push しない)
 *   ③ push 直前の再確認 (close 済み・状態変更を検知)
 *   ④ push
 *   ⑤ 単一バッチで結果確定 + messages_log + 48h 期限
 * を回す。④の後で⑤に到達できなかった宛先は 'sending' のまま残り、結果不明
 * として手動確認に回る (自動再送はしない — spec §7.5.2 ガード⑥)。
 */
export async function executeNotificationSend(
  env: JukuNotifierEnv,
  input: ExecuteSendInput,
): Promise<ExecuteSendResult> {
  const { LineClient } = await import('@line-crm/line-sdk');
  const { buildMessage } = await import('./step-delivery.js');
  const lineClient = new LineClient(input.accessToken);
  const outcomes: SendTargetOutcome[] = [];
  const checksCapacity = SEATED_NOTIFICATION_TYPES.includes(input.type);
  let abortedByCapacity: string[] = [];

  for (const target of input.targets) {
    // 表示用の友だち ID。実際に送った宛先は claim した行が持つ (下で上書きする)
    const base = {
      applicationId: target.application.id,
      applicantName: target.application.applicantName,
      friendId: target.application.friendId ?? '',
    };

    // 定員超過の再評価は push ごとに引き直す。別タブでの配席は自分の宛先を
    // 変えないので expected_targets の一致条件には現れず、開始時の 1 回だけの
    // 判定では「送信中に超過した」を検知できない。
    //
    // claim より前に置くのは、claim 済みの行を中止すると「一度も連絡していない
    // 応募者の 1 回きりの枠」を消費してしまうため — ここで止めれば未消化のまま
    // 次回に戻る。判定と push の間の極小の窓は残るが、運用者が 1 人で配席と
    // 送信を同時に触らない前提で受容する (spec §7.4.2 の解消導線が正)。
    if (checksCapacity) {
      const over = await listJukuOverCapacityClasses(env.DB, input.cohort);
      if (over.length > 0) {
        abortedByCapacity = over;
        break;
      }
    }

    const claimed = await claimJukuNotificationTarget(env.DB, {
      runId: input.runId,
      type: input.type,
      applicationId: target.application.id,
      templateId: input.templateId,
      renderedContent: target.rendered.content,
      renderedMessageType: target.rendered.messageType,
      actorStaffId: input.actorStaffId,
      actorName: input.actorName,
    });
    if (!claimed) {
      outcomes.push({ ...base, result: 'skipped', notificationId: null, error: null });
      continue;
    }

    const stillSendable = await isJukuNotificationSendable(env.DB, {
      notificationId: claimed.id,
      runId: input.runId,
    });
    if (!stillSendable) {
      // claim 後に run が閉じられた / 状態が変わった。push せずに failed で確定し、
      // 「送信していない」ことを記録として残す (再送は個別対応 — 一括再送はしない)
      await resolveJukuNotification(env.DB, {
        id: claimed.id,
        runId: input.runId,
        result: 'failed',
        failureReason: '送信直前に対象の状態が変わったため送信を中止しました',
      });
      outcomes.push({
        ...base,
        result: 'failed',
        notificationId: claimed.id,
        error: '送信直前に対象の状態が変わったため送信を中止しました',
      });
      continue;
    }

    // 送り先は claim した行のスナップショット (= run の expected_targets 由来) を
    // 使う。呼び出し側が組んだ宛先で push すると、claim の一致条件をすり抜けた
    // 相手に送れてしまい、DB 側で閉じたはずの穴が復活する
    let pushed = false;
    let failure: string | null = null;
    try {
      const message = buildMessage(target.rendered.messageType, target.rendered.content);
      await lineClient.pushMessage(claimed.sent_line_user_id!, [message]);
      pushed = true;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    const { applied } = await resolveJukuNotification(env.DB, {
      id: claimed.id,
      runId: input.runId,
      result: pushed ? 'success' : 'failed',
      failureReason: failure,
      messagesLog: pushed
        ? {
            friendId: claimed.sent_friend_id!,
            lineAccountId: input.lineAccountId,
            messageType: target.rendered.messageType,
            content: target.rendered.content,
          }
        : null,
      promotionDeadline:
        pushed && input.type === 'promoted'
          ? {
              applicationId: target.application.id,
              deadline: promotionDeadlineFrom(new Date()),
            }
          : null,
    });

    outcomes.push({
      ...base,
      friendId: claimed.sent_friend_id ?? base.friendId,
      // 確定できなかった (手動 resolve 済み・競合) 宛先は結果不明として扱う
      result: applied ? (pushed ? 'success' : 'failed') : 'unknown',
      notificationId: claimed.id,
      error: failure,
    });
  }

  return { outcomes, abortedByCapacity };
}

/** 送信成功 +48h。DB の時刻表現 (JST の ISO 文字列) に合わせる */
export function promotionDeadlineFrom(now: Date): string {
  return toJstString(new Date(now.getTime() + PROMOTION_DEADLINE_HOURS * 60 * 60 * 1000));
}
