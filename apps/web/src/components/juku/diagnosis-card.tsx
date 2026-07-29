'use client'

import { useState } from 'react'
import type { JukuDiagnosisResultView } from '@/lib/api'
import { formatDateTime } from './constants'
import { readDiagnosisCard, type DiagnosisMeasure, type DiagnosisSchool } from './diagnosis-logic'

// 学校フィット診断カード (screens §2-3)。
//
// 診断側 I/F は合意待ちなので、**ブロック単位のオプショナル描画**で組む:
// tension / measures / 上位校 / 品質フラグのどれが欠けても、来た項目だけで
// カードが成立する。品質フラグはカード最上部 (読み終えた後に「実は不誠実回答
// でした」と分かると読む時間が無駄になる)。

function QualityBanner({
  quality,
}: {
  quality: { insincere: boolean; details: Array<{ label: string; value: string }> }
}) {
  if (!quality.insincere) return null
  return (
    <div className="px-2.5 py-1.5 bg-red-50 border-b border-red-200">
      <p className="text-xs font-bold text-red-700">⚠ 回答品質に注意</p>
      {quality.details.length > 0 && (
        <p className="text-[11px] text-red-700">
          {quality.details.map((d) => `${d.label} ${d.value}`).join('・')}
        </p>
      )}
    </div>
  )
}

function MeasureRow({ measure }: { measure: DiagnosisMeasure }) {
  return (
    <div className="flex items-center gap-2 text-[11px]">
      <span className="w-16 shrink-0 text-gray-500">{measure.label ?? ''}</span>
      {measure.position === null ? (
        <span className="flex-1 text-gray-400">—</span>
      ) : (
        <span className="flex-1 flex items-center gap-1">
          <span className="text-gray-400 truncate max-w-[64px]">{measure.leftLabel ?? ''}</span>
          <span className="relative flex-1 h-1 bg-gray-200 rounded">
            <span
              className="absolute -top-[3px] w-1.5 h-1.5 rounded-full bg-[#06C755]"
              style={{ left: `calc(${measure.position * 100}% - 3px)` }}
            />
          </span>
          <span className="text-gray-400 truncate max-w-[64px]">{measure.rightLabel ?? ''}</span>
        </span>
      )}
      <span className="w-24 shrink-0 text-right text-gray-700">{measure.readout ?? ''}</span>
    </div>
  )
}

function SchoolRow({ school }: { school: DiagnosisSchool }) {
  const [open, setOpen] = useState(false)
  const reasons = [
    ...school.matchReasons.map((text) => ({ text, className: 'text-gray-700' })),
    ...school.mismatchReasons.map((text) => ({ text, className: 'text-gray-500' })),
    ...school.cautionReasons.map((text) => ({ text, className: 'text-amber-700' })),
  ]

  return (
    <li className="text-[11px]">
      <button
        type="button"
        disabled={reasons.length === 0}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 py-0.5 text-left disabled:cursor-default"
      >
        <span className="text-gray-800 truncate">{school.name}</span>
        <span className="shrink-0 text-gray-500">
          {school.fitLabel ?? ''}
          {reasons.length > 0 && <span className="ml-1 text-gray-400">{open ? '▾' : '▸'}</span>}
        </span>
      </button>
      {open && (
        <ul className="pl-2 pb-1 space-y-0.5">
          {reasons.map((reason, i) => (
            <li key={i} className={reason.className}>
              {reason.text}
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

export function DiagnosisCard({
  result,
  pastResults = [],
  canUnlink = false,
  onUnlink,
  busy = false,
}: {
  result: JukuDiagnosisResultView
  pastResults?: JukuDiagnosisResultView[]
  /** 解除は owner / admin のみ (screens §2-3) */
  canUnlink?: boolean
  onUnlink?: () => void
  busy?: boolean
}) {
  const [showPast, setShowPast] = useState(false)
  const card = readDiagnosisCard(result.payload)

  return (
    <div className="border border-gray-200 rounded overflow-hidden">
      {card.quality && <QualityBanner quality={card.quality} />}

      <div className="px-2.5 py-1.5 flex items-start justify-between gap-2 border-b border-gray-100">
        <div className="min-w-0">
          <p className="text-xs font-bold text-gray-800">
            {card.typeName ?? '診断結果'}
            {result.linkKind === 'manual' && (
              <span className="ml-1.5 px-1 py-0.5 rounded bg-gray-100 text-[10px] font-normal text-gray-600">
                手動で紐づけ
              </span>
            )}
          </p>
          {card.title && <p className="text-[11px] text-gray-600">{card.title}</p>}
          {card.summary && <p className="text-[11px] text-gray-500">{card.summary}</p>}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] text-gray-400">{formatDateTime(result.takenAt)}</p>
          {pastResults.length > 0 && (
            <button
              type="button"
              onClick={() => setShowPast((v) => !v)}
              className="text-[10px] text-gray-500 underline"
            >
              他 {pastResults.length} 件の受診
            </button>
          )}
        </div>
      </div>

      {showPast && pastResults.length > 0 && (
        <ul className="px-2.5 py-1 bg-gray-50 border-b border-gray-100 space-y-0.5">
          {pastResults.map((past) => (
            <li key={past.id} className="text-[10px] text-gray-500">
              {formatDateTime(past.takenAt)}
              {(() => {
                const name = readDiagnosisCard(past.payload).typeName
                return name ? `　${name}` : ''
              })()}
            </li>
          ))}
        </ul>
      )}

      <div className="px-2.5 py-2 space-y-2">
        {card.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {card.tags.map((tag) => (
              <span
                key={tag}
                className="px-1.5 py-0.5 rounded-full bg-gray-100 text-[10px] text-gray-700"
              >
                #{tag}
              </span>
            ))}
          </div>
        )}

        {card.tension && (
          <div>
            <p className="text-[11px] font-medium text-gray-700">
              ▸ 葛藤: {card.tension.title ?? ''}
            </p>
            {card.tension.body && (
              <p className="text-[11px] text-gray-600 whitespace-pre-wrap">{card.tension.body}</p>
            )}
          </div>
        )}

        {card.measures.length > 0 && (
          <div className="space-y-1">
            <p className="text-[10px] font-bold text-gray-500">4 つのものさし</p>
            {card.measures.map((measure, i) => (
              <MeasureRow key={measure.label ?? i} measure={measure} />
            ))}
          </div>
        )}

        {card.schools.length > 0 && (
          <div>
            <p className="text-[10px] font-bold text-gray-500">
              相性の高い学校（上位 {card.schools.length} 校）
            </p>
            <ul className="divide-y divide-gray-100">
              {card.schools.map((school) => (
                <SchoolRow key={school.name} school={school} />
              ))}
            </ul>
            {/* §0-F: 4 段階はこの方の結果の中の相対評価。応募者間の比較には使えない */}
            <p className="mt-1 text-[10px] text-gray-400">
              ⓘ この評価はこの方の結果の中での相対評価です。応募者どうしの比較には使えません。
            </p>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          {card.resultUrl ? (
            <a
              href={card.resultUrl}
              target="_blank"
              rel="noreferrer"
              className="text-[11px] underline text-green-800"
            >
              診断結果の全文を開く ↗
            </a>
          ) : (
            <span />
          )}
          {canUnlink && onUnlink && (
            <button
              type="button"
              disabled={busy}
              onClick={onUnlink}
              className="px-2 py-1 rounded border border-gray-300 bg-white text-[11px] text-gray-700 hover:bg-gray-50 disabled:text-gray-400"
            >
              紐づけを解除
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
