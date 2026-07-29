import type { JukuDiagnosisResultView } from '@/lib/api'

// 診断カード (screens §2-3) が読む値の取り出し。
//
// **payload の JSON スキーマは I/F 合意 (spec §12-2) 待ち**。したがってここでは
// 「あるものだけ読む」= ブロック単位のオプショナル描画に必要な形へ落とすだけで、
// 値域・軸定義・件数を決め打ちしない (screens §2-3 の必須度 3 値と縮退規則):
//   必須     typeName / tags        — 無ければカード自体が成立しないので「診断結果」表記へ
//   強く要求 tension                — 無ければブロックごと落とす
//   要求     title・summary / measures / 上位校
//   任意     理由 3 種 / 品質フラグ内訳 / 結果詳細 URL
//
// 読んでいるキー (I/F 合意時にこの一覧を突き合わせる):
//   typeName, title, summary, tags[], tension.title, tension.body,
//   measures[].{label,leftLabel,rightLabel,readout,position|value+min+max},
//   topSchools[].{name|school.name, fitLabel|fitLabel.label,
//                 matchReasons[], mismatchReasons[], cautionReasons[]},
//   answerQuality.{insincere, answeredCount, totalCount, straightLineRate,
//                  reverseContradiction},
//   resultUrl

const MAX_TAGS = 3
/** 上位校は 5 件まで (提供件数が 5 未満ならある分だけ — screens §2-3) */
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

export type DiagnosisMeasure = {
  label: string | null
  leftLabel: string | null
  rightLabel: string | null
  /** 実語彙の読み (「しっかり探究」等)。バーが引けなくてもこれだけで意味が通る */
  readout: string | null
  /** 0〜1 に正規化できたときだけバーを描く。軸の値域は I/F 未確定なので推測しない */
  position: number | null
}

export type DiagnosisSchool = {
  name: string
  fitLabel: string | null
  matchReasons: string[]
  mismatchReasons: string[]
  cautionReasons: string[]
}

export type DiagnosisQuality = {
  insincere: boolean
  /** 内訳。来なければ空 = ⚠ 判定値のみの表示に縮退する */
  details: Array<{ label: string; value: string }>
}

export type DiagnosisCardData = {
  typeName: string | null
  title: string | null
  summary: string | null
  tags: string[]
  tension: { title: string | null; body: string | null } | null
  measures: DiagnosisMeasure[]
  schools: DiagnosisSchool[]
  quality: DiagnosisQuality | null
  resultUrl: string | null
}

/** value + min + max、または 0〜1 の position が来たときだけ位置を出す */
function measurePosition(entry: Record<string, unknown>): number | null {
  const position = entry.position
  if (typeof position === 'number' && Number.isFinite(position) && position >= 0 && position <= 1) {
    return position
  }
  const { value, min, max } = entry
  if (
    typeof value === 'number' &&
    typeof min === 'number' &&
    typeof max === 'number' &&
    max > min
  ) {
    const ratio = (value - min) / (max - min)
    return Math.min(1, Math.max(0, ratio))
  }
  return null
}

function readMeasures(value: unknown): DiagnosisMeasure[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw) => {
    const entry = asRecord(raw)
    if (!entry) return []
    const measure: DiagnosisMeasure = {
      label: asText(entry.label) ?? asText(entry.name) ?? asText(entry.axis),
      leftLabel: asText(entry.leftLabel),
      rightLabel: asText(entry.rightLabel),
      readout: asText(entry.readout) ?? asText(entry.text),
      position: measurePosition(entry),
    }
    // 軸名も読みも無ければ 4 行のバーとして意味を成さない
    return measure.label || measure.readout ? [measure] : []
  })
}

function readSchools(value: unknown): DiagnosisSchool[] {
  if (!Array.isArray(value)) return []
  return value
    .flatMap((raw) => {
      const entry = asRecord(raw)
      if (!entry) return []
      const name = asText(entry.name) ?? asText(asRecord(entry.school)?.name)
      if (!name) return []
      const fitLabel = asText(entry.fitLabel) ?? asText(asRecord(entry.fitLabel)?.label)
      return [
        {
          name,
          fitLabel,
          matchReasons: asTextList(entry.matchReasons),
          mismatchReasons: asTextList(entry.mismatchReasons),
          cautionReasons: asTextList(entry.cautionReasons),
        },
      ]
    })
    .slice(0, MAX_SCHOOLS)
}

/** 内訳のキー名は診断側現行実装に基づく例示 (screens §2-3)。来た分だけ出す */
const QUALITY_LABELS: Array<{ key: string; label: string; format?: (v: number) => string }> = [
  { key: 'straightLineRate', label: '同一回答率', format: (v) => `${Math.round(v * 100)}%` },
  { key: 'reverseContradiction', label: '逆転項目の矛盾' },
]

function readQuality(value: unknown): DiagnosisQuality | null {
  const entry = asRecord(value)
  if (!entry) return null

  const details: Array<{ label: string; value: string }> = []
  const answered = entry.answeredCount
  if (typeof answered === 'number') {
    const total = typeof entry.totalCount === 'number' ? `/${entry.totalCount}` : ''
    details.push({ label: '回答数', value: `${answered}${total}` })
  }
  for (const { key, label, format } of QUALITY_LABELS) {
    const raw = entry[key]
    if (typeof raw === 'number') {
      details.push({ label, value: format ? format(raw) : String(raw) })
    } else if (typeof raw === 'boolean') {
      details.push({ label, value: raw ? 'あり' : 'なし' })
    } else if (typeof raw === 'string') {
      details.push({ label, value: raw })
    }
  }

  return { insincere: entry.insincere === true, details }
}

export function readDiagnosisCard(payload: Record<string, unknown>): DiagnosisCardData {
  const tension = asRecord(payload.tension)
  const tensionTitle = asText(tension?.title)
  const tensionBody = asText(tension?.body)

  return {
    typeName: asText(payload.typeName),
    title: asText(payload.title),
    summary: asText(payload.summary),
    tags: asTextList(payload.tags).slice(0, MAX_TAGS),
    tension: tensionTitle || tensionBody ? { title: tensionTitle, body: tensionBody } : null,
    measures: readMeasures(payload.measures),
    schools: readSchools(payload.topSchools ?? payload.schools),
    quality: readQuality(payload.answerQuality),
    resultUrl: asText(payload.resultUrl),
  }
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
