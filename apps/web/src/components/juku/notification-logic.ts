import type { JukuNotificationSummary, JukuNotificationType, JukuNotificationTypeSummary } from '@/lib/api'

// 通知ウィザードの判定ロジック (screens §4-3 / §4-4)。
// 画面から切り離してあるのは、ゲートの条件がそのまま誤送信ガードだから — 描画の
// 都合で条件が動かないよう、判定だけをここに閉じてテストで固定する。

export const NOTIFICATION_TYPE_LABELS: Record<JukuNotificationType, string> = {
  accepted: '当選通知',
  rejected: '落選通知',
  waitlisted: '補欠通知',
  promoted: '繰り上げ当選通知',
}

/** カードに出す「この種別が誰に届くか」 */
export const NOTIFICATION_TARGET_LABELS: Record<JukuNotificationType, string> = {
  accepted: '当選（入金待ち）',
  rejected: '落選',
  waitlisted: '補欠',
  promoted: '繰り上げ当選',
}

export const NOTIFICATION_TYPE_ORDER: JukuNotificationType[] = [
  'accepted',
  'rejected',
  'waitlisted',
  'promoted',
]

/** 内訳の表示順は分類の優先順位と同じにする (screens §4-3 の差し引き表) */
export const BREAKDOWN_ORDER = [
  'duplicateOld',
  'duplicateNew',
  'alreadySent',
  'failed',
  'unknown',
  'unlinked',
  'blocked',
] as const

export type BreakdownKey = (typeof BREAKDOWN_ORDER)[number]

export const BREAKDOWN_LABELS: Record<BreakdownKey, string> = {
  duplicateOld: '重複(旧)のため除外',
  duplicateNew: '重複(新)のため除外',
  alreadySent: '送信済みのため除外',
  failed: '送信失敗のため除外（個別対応・再送しない）',
  unknown: '前回実行の結果不明のため除外',
  unlinked: 'LINE 未紐づけのため送信不可',
  blocked: 'ブロック済みのため送信不可',
}

/** 自動で決まる変数。手入力欄には出さない (§4.3 判断 #11) */
export const AUTO_VARIABLE_KEYS = [
  'name',
  'class',
  'classTime',
  'classSchedule',
  // 決済リンクは宛先ごとに送信時に発行される (決済 §7)。手入力欄に出すと
  // 運用者の値が発行済み URL を上書きしかねない
  'payment_url',
]

/** 通知に使えるテンプレート種別。判定の正はサーバー (juku-notifier) 側にある */
export const SUPPORTED_TEMPLATE_TYPES = ['text', 'flex']

/**
 * 種別ごとに使えない変数。繰り上げ当選の期限はシステムが計時するので、
 * 送信時に人が入れた固定日付を文面に載せない (§4.3 判断 #11)。
 */
export const FORBIDDEN_VARIABLE_KEYS: Record<JukuNotificationType, string[]> = {
  accepted: [],
  rejected: [],
  waitlisted: [],
  promoted: ['deadline'],
}

export const VARIABLE_LABELS: Record<string, string> = {
  name: '氏名',
  class: '配席クラス',
  classTime: '曜日・時間',
  classSchedule: '開催日',
  deadline: '入金期限',
  payment_url: '決済リンク',
}

const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g

/** テンプレート本文が要求する変数名 */
export function collectPlaceholders(content: string): string[] {
  return [...new Set([...content.matchAll(PLACEHOLDER)].map((m) => m[1]))]
}

/** 手入力が要る変数 = テンプレートの変数から自動変数を除いたもの */
export function manualVariableKeys(content: string): string[] {
  return collectPlaceholders(content).filter((key) => !AUTO_VARIABLE_KEYS.includes(key))
}

/**
 * 決済リンクのプレースホルダ。**worker 側 (juku-notifier.ts の
 * PAYMENT_URL_PLACEHOLDER) と同一文字列でなければならない** — プレビューと
 * テスト送信の実物が違って見えると、運用者が「本番でもこの文字列が出る」と
 * 誤解する。実 URL は本送信で宛先ごとに発行される (決済 §7・判断 #9)。
 */
export const PAYMENT_URL_PLACEHOLDER =
  'https://example.com/pay/xxxxxxxx （実際のリンクは送信時に発行されます）'

/** 本文が決済リンクを差し込むか。入金締切の入力が要るかをこれで決める (決済 §7) */
export function usesPaymentUrl(content: string): boolean {
  return collectPlaceholders(content).includes('payment_url')
}

/**
 * 入金締切の日付 (`YYYY-MM-DD`) から `{{deadline}}` の既定文面を作る。
 *
 * 締切の入力を 1 つに絞り、そこから決済行の due_at と本文の日付の**両方**を
 * 導出するのが要点 — 別々に入力させると、本文には 8/26 と書いてあるのに決済は
 * 8/20 で失効する、という食い違いが起こせてしまう (サーバー側は自由文の
 * `{{deadline}}` を解釈できないので検出できない)。
 */
export function formatDeadlineText(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim())
  if (!match) return ''
  return `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日`
}

export function missingVariableKeys(
  manualKeys: string[],
  values: Record<string, string>,
): string[] {
  return manualKeys.filter((key) => !(values[key] ?? '').trim())
}

// ─── プレビューの展開 ───
// 送信の正はサーバー (juku-notifier の renderTemplate)。プレビューも同じ規則で
// 描かないと、画面で見た文面と実際に届く文面がずれる。

function replacePlaceholders(text: string, variables: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (match, key: string) =>
    variables[key] !== undefined && variables[key] !== '' ? variables[key] : match,
  )
}

/** Flex は JSON を読んでから文字列ノードだけ置換する (生文字列置換は JSON を壊す) */
function replaceInJson(node: unknown, variables: Record<string, string>): unknown {
  if (typeof node === 'string') return replacePlaceholders(node, variables)
  if (Array.isArray(node)) return node.map((child) => replaceInJson(child, variables))
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = replaceInJson(value, variables)
    }
    return out
  }
  return node
}

export type PreviewResult =
  | { ok: true; messageType: 'text' | 'flex'; content: string }
  | { ok: false; reason: 'unsupported_type' | 'invalid_flex' }

export function renderPreview(
  messageType: string,
  content: string,
  variables: Record<string, string>,
): PreviewResult {
  if (!SUPPORTED_TEMPLATE_TYPES.includes(messageType)) {
    return { ok: false, reason: 'unsupported_type' }
  }
  if (messageType === 'flex') {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return { ok: false, reason: 'invalid_flex' }
    }
    return { ok: true, messageType: 'flex', content: JSON.stringify(replaceInJson(parsed, variables)) }
  }
  return { ok: true, messageType: 'text', content: replacePlaceholders(content, variables) }
}

/**
 * 件数の恒等式 (screens §4-3)。`対象 − 内訳合計 = 送信できる` が崩れたら
 * 画面は数を信用させられない。表示前にこれで検算する。
 */
export function breakdownTotal(summary: JukuNotificationTypeSummary): number {
  return BREAKDOWN_ORDER.reduce((sum, key) => sum + (summary.counts[key] ?? 0), 0)
}

export function countsBalance(summary: JukuNotificationTypeSummary): boolean {
  return breakdownTotal(summary) + summary.sendableCount === summary.targetCount
}

export interface BreakdownRow {
  key: BreakdownKey
  label: string
  count: number
}

/** 0 件の行も出す (黙って除外しない — screens §4-4 ガード②) */
export function breakdownRows(summary: JukuNotificationTypeSummary): BreakdownRow[] {
  return BREAKDOWN_ORDER.map((key) => ({
    key,
    label: BREAKDOWN_LABELS[key],
    count: summary.counts[key] ?? 0,
  }))
}

/**
 * カードの選択可否 (screens §4-5)。対象 0 名のときだけ選べない。
 * 「送信できる 0 名だが対象あり」は選択可 — ② の内訳から解消導線に入れる必要がある。
 *
 * 未解消の run が残っている種別は対象 0 名でも選択できる。選べないと、中断した
 * 送信の未確定宛先を記録する画面にも実行を終了する操作にも到達できなくなる。
 */
export function isTypeSelectable(summary: JukuNotificationTypeSummary): boolean {
  return summary.targetCount > 0 || summary.activeRun !== null
}

export type WizardStep = 1 | 2 | 3 | 4 | 5

export interface WizardState {
  summary: JukuNotificationTypeSummary | null
  templateContent: string | null
  variables: Record<string, string>
  testPassed: boolean
  /** 決済リンク付きの当選通知で必須 (決済 §7)。`YYYY-MM-DD` */
  paymentDueAt?: string | null
}

export interface StepGate {
  reachable: boolean
  /** 到達できない理由。画面はボタンの下にそのまま出す */
  reason: string | null
}

/**
 * ステップの到達可否。誤送信ガードの ③(テスト必須)・④(定員超過ブロック)・
 * ⑤(送信直前の再抽出) はここで 1 か所に集まる。
 */
export function stepGates(state: WizardState): Record<WizardStep, StepGate> {
  const open: StepGate = { reachable: true, reason: null }
  const closed = (reason: string): StepGate => ({ reachable: false, reason })

  const step2 = state.summary ? open : closed('送る通知の種類を選んでください')

  const step3 = !step2.reachable
    ? step2
    : // 数が合わない画面のまま送らせない。件数の内訳が対象数と一致しないのは
      // 集計と抽出がずれている合図で、そのまま送ると誰に届くかを説明できない
      !countsBalance(state.summary!)
      ? closed('件数の内訳が対象数と一致しません。画面を再読み込みしてください')
      : state.summary!.capacityBlocked
        ? closed('定員を超えているクラスがあります。配席を解消してから進んでください')
        : open

  const manualKeys = state.templateContent ? manualVariableKeys(state.templateContent) : []
  const missing = missingVariableKeys(manualKeys, state.variables)
  // 種別で使えない変数はサーバーが 400 で弾く。テスト送信を押してから知るのでは
  // 遅いので、文面を選んだ ③ の時点で止める
  const forbidden = state.templateContent
    ? collectPlaceholders(state.templateContent).filter((key) =>
        FORBIDDEN_VARIABLE_KEYS[state.summary?.type ?? 'accepted'].includes(key),
      )
    : []
  const step4 = !step3.reachable
    ? step3
    : !state.templateContent
      ? closed('テンプレートを選んでください')
      : forbidden.length > 0
        ? closed(
            `この種別の文面では ${forbidden.map((k) => `{{${k}}}`).join(', ')} を使えません。期限は「ご連絡から 48 時間以内」の相対表現にしてください`,
          )
        : missing.length > 0
          ? closed('差し込み変数を入力すると進めます')
          : // 決済リンク付きの当選通知は入金締切が必須。サーバーも 400 で弾くが、
            // テスト送信を押してから知るのでは遅い
            state.summary?.type === 'accepted' &&
              usesPaymentUrl(state.templateContent!) &&
              !state.paymentDueAt
            ? closed('入金締切を入力すると進めます')
            : open

  const step5 = !step4.reachable
    ? step4
    : !state.testPassed
      ? closed('テスト送信を実行すると送信できます')
      : state.summary!.activeRun
        ? closed('前回の送信が終わっていません。未確定の宛先を解消してください')
        : state.summary!.sendableCount === 0
          ? closed('送信できる相手がいません')
          : open

  return { 1: open, 2: step2, 3: step3, 4: step4, 5: step5 }
}

/** テスト送信の成功判定。API 応答の success だけを見ない (sent=0 を成功にしない) */
export function isTestPassed(result: { sent: number; failed: number }): boolean {
  return result.sent >= 1 && result.failed === 0
}

export function findTypeSummary(
  summary: JukuNotificationSummary | null,
  type: JukuNotificationType | null,
): JukuNotificationTypeSummary | null {
  if (!summary || !type) return null
  return summary.types.find((t) => t.type === type) ?? null
}
