import type { JukuDiagnosisResultView } from '@/lib/api'

// 診断カード (screens §2-3) が読む値の取り出し —— **schemaVersion 2** (docs/50 §5-2)。
//
// v2 で payload の骨格が入れ替わった。旧 FamilyPersona 系 (typeName・tags・
// measures「4 つのものさし」・topSchools) は**提供されない**ので読まない。
// 後方互換は不要 (実データ 0 件のうちに更改する — 実装要件定義書 §11-7)。
//
// 読んでいるキー (docs/50 §5-2 の契約と 1:1):
//   reading.childCards[].{title,body,quote.{questionText,answerLabel}}
//   reading.familyCards[]  (同構造)
//   reading.cautionCards[].{title,body,subject}
//   reading.highlightChoices[] / reading.synthesis / reading.tension.{title,body}
//   reading.coverage
//   candidates[].{rank,schoolName,fitScore,fitLabel,reasonText,cautions[],questions[]}
//   rawAnswers.{<question_id>: 1〜5}   — 80 問。折りたたみで**全量**出す (判断 #13)
//   importanceChoiceIds[] / zipcode / maxCommuteMinutes
//   answerQuality.{guardPassed,answeredCount,totalCount}
//
// **fitScore は読み出すが表示しない** (§11-7)。保持はするが運営に数値を見せると
// 応募者間の比較に使われるため。

/** 上位校は 5 件まで (提供件数が 5 未満ならある分だけ — docs/50 §5-2) */
const MAX_SCHOOLS = 5

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function asTextList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 読み解きカード 1 枚 (childCards / familyCards)。引用は任意 */
export type DiagnosisReadingCard = {
  title: string | null
  body: string | null
  quote: { questionText: string | null; answerLabel: string | null } | null
}

/** 注意カード。subject で「お子さま / ご家庭 / どちらでもない」を出し分ける */
export type DiagnosisCautionCard = {
  title: string | null
  body: string | null
  subject: 'child' | 'family' | 'neutral' | null
}

export type DiagnosisSchool = {
  rank: number | null
  name: string
  /** 4 段階の相対ラベル。**fitScore 数値は意図的に持たない** (§11-7) */
  fitLabel: string | null
  reasonText: string | null
  cautions: string[]
  questions: string[]
}

export type DiagnosisQuality = {
  /** 診断側の品質ガード。false = 要確認 (実データは基本 true — docs/50 §5-2) */
  guardPassed: boolean
  details: Array<{ label: string; value: string }>
}

export type DiagnosisCardData = {
  synthesis: string | null
  tension: { title: string | null; body: string | null } | null
  coverage: string | null
  highlightChoices: string[]
  childCards: DiagnosisReadingCard[]
  familyCards: DiagnosisReadingCard[]
  cautionCards: DiagnosisCautionCard[]
  schools: DiagnosisSchool[]
  /** 80 問の生回答を宣言順で。折りたたみに**全量**出す (判断 #13) */
  rawAnswers: Array<{ questionId: string; value: string }>
  importanceChoiceIds: string[]
  zipcode: string | null
  maxCommuteMinutes: number | null
  quality: DiagnosisQuality | null
}

function readReadingCards(value: unknown): DiagnosisReadingCard[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw) => {
    const entry = asRecord(raw)
    if (!entry) return []
    const title = asText(entry.title)
    const body = asText(entry.body)
    if (!title && !body) return []
    const quoteEntry = asRecord(entry.quote)
    const questionText = asText(quoteEntry?.questionText)
    const answerLabel = asText(quoteEntry?.answerLabel)
    return [
      {
        title,
        body,
        quote: questionText || answerLabel ? { questionText, answerLabel } : null,
      },
    ]
  })
}

const CAUTION_SUBJECTS = new Set(['child', 'family', 'neutral'])

function readCautionCards(value: unknown): DiagnosisCautionCard[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw) => {
    const entry = asRecord(raw)
    if (!entry) return []
    const title = asText(entry.title)
    const body = asText(entry.body)
    if (!title && !body) return []
    const subject = asText(entry.subject)
    return [
      {
        title,
        body,
        subject: subject && CAUTION_SUBJECTS.has(subject) ? (subject as 'child') : null,
      },
    ]
  })
}

function readSchools(value: unknown): DiagnosisSchool[] {
  if (!Array.isArray(value)) return []
  return value
    .flatMap((raw) => {
      const entry = asRecord(raw)
      if (!entry) return []
      const name = asText(entry.schoolName)
      if (!name) return []
      return [
        {
          rank: typeof entry.rank === 'number' && Number.isFinite(entry.rank) ? entry.rank : null,
          name,
          // fitScore は**読まない** — 保持はするが表示しない契約 (§11-7)
          fitLabel: asText(entry.fitLabel),
          reasonText: asText(entry.reasonText),
          cautions: asTextList(entry.cautions),
          questions: asTextList(entry.questions),
        },
      ]
    })
    .slice(0, MAX_SCHOOLS)
}

/**
 * 生回答 80 問。**設問マスタは持たない**ので素の `qid: 値` のまま並べる
 * (判断 #13 — 読み解きカードの引用で意味は補える)。値は数値以外が来ても
 * 落とさず文字列化する: 全量到達性 (docs/50 §5-2) が型の綺麗さより優先する。
 */
function readRawAnswers(value: unknown): Array<{ questionId: string; value: string }> {
  const entry = asRecord(value)
  if (!entry) return []
  return Object.entries(entry).map(([questionId, raw]) => ({
    questionId,
    value: raw === null || raw === undefined ? '—' : String(raw),
  }))
}

function readQuality(value: unknown): DiagnosisQuality | null {
  const entry = asRecord(value)
  if (!entry) return null

  const details: Array<{ label: string; value: string }> = []
  const answered = entry.answeredCount
  if (typeof answered === 'number') {
    const total = typeof entry.totalCount === 'number' ? `/${entry.totalCount}` : ''
    details.push({ label: '回答数', value: `${answered}${total}` })
  }

  // guardPassed が来ない payload は「判定不能」= 要確認側に倒す。契約では必須
  return { guardPassed: entry.guardPassed === true, details }
}

export function readDiagnosisCard(payload: Record<string, unknown>): DiagnosisCardData {
  const reading = asRecord(payload.reading) ?? {}
  const tension = asRecord(reading.tension)
  const tensionTitle = asText(tension?.title)
  const tensionBody = asText(tension?.body)
  const commute = payload.maxCommuteMinutes

  return {
    synthesis: asText(reading.synthesis),
    tension: tensionTitle || tensionBody ? { title: tensionTitle, body: tensionBody } : null,
    coverage: asText(reading.coverage),
    highlightChoices: asTextList(reading.highlightChoices),
    childCards: readReadingCards(reading.childCards),
    familyCards: readReadingCards(reading.familyCards),
    cautionCards: readCautionCards(reading.cautionCards),
    schools: readSchools(payload.candidates),
    rawAnswers: readRawAnswers(payload.rawAnswers),
    importanceChoiceIds: asTextList(payload.importanceChoiceIds),
    zipcode: asText(payload.zipcode),
    maxCommuteMinutes:
      typeof commute === 'number' && Number.isFinite(commute) ? commute : null,
    quality: readQuality(payload.answerQuality),
  }
}

/**
 * 一覧・候補リストの 1 行見出し。**`synthesis` は使わない** —— 段落なので狭い行に
 * 入れると生文の切り出しになり、要約として読めないラベルになる。診断側が付けた
 * `tension.title` だけを見出しとして採り、無ければ呼び出し側の既定表記へ委ねる。
 */
export function diagnosisHeadline(payload: Record<string, unknown>): string | null {
  return readDiagnosisCard(payload).tension?.title ?? null
}

/** 連携が止まったとみなすまでの猶予。6h tick なので 24h 途切れれば異常 (§2.3) */
const SYNC_STALE_MS = 24 * 60 * 60 * 1000

/**
 * 診断連携の停止判定 (§2.3)。**キーが未作成 (I/F 未開通) なら帯を出さない** ——
 * 取り込み経路が無いだけの状態を「停止」と誤表示しないため。キーがある場合は
 * 「直近が失敗」または「最後の成功が 24 時間より前」で停止とみなす。
 */
export function isDiagnosisSyncStopped(
  status: { lastSuccessAt?: string; lastErrorAt?: string; lastError?: string } | null,
  now: Date = new Date(),
): boolean {
  if (!status) return false
  const success = status.lastSuccessAt ? Date.parse(status.lastSuccessAt) : NaN
  const error = status.lastErrorAt ? Date.parse(status.lastErrorAt) : NaN
  if (Number.isNaN(success)) return true
  if (!Number.isNaN(error) && error > success) return true
  return now.getTime() - success > SYNC_STALE_MS
}

/**
 * 表示する診断の選び分け。最新 = superseded=false の 1 件で、配列の先頭ではない —
 * 解除すると過去受診だけが残った状態になり、先頭を最新として描くと降格済みの
 * 結果を現行の診断として見せてしまう。
 */
export function splitDiagnosisHistory(results: JukuDiagnosisResultView[]): {
  current: JukuDiagnosisResultView | null
  past: JukuDiagnosisResultView[]
} {
  const current = results.find((result) => !result.superseded) ?? null
  return { current, past: results.filter((result) => result.id !== current?.id) }
}
