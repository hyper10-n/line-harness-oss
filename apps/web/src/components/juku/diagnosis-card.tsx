'use client'

import { useState } from 'react'
import type { JukuDiagnosisResultView } from '@/lib/api'
import { formatDateTime } from './constants'
import {
  readDiagnosisCard,
  type DiagnosisCautionCard,
  type DiagnosisReadingCard,
  type DiagnosisSchool,
} from './diagnosis-logic'

// 学校フィット診断カード (screens §2-3) —— **schemaVersion 2** (docs/50 §5-2)。
//
// 契約は確定済みだが、ブロック単位のオプショナル描画は維持する: 読み解きカードや
// 候補校の件数は受診によって変わるので、来た項目だけでカードが成立すること。
//
// **保存した全量に運営が常に到達できること**が §11-7 の受け入れ条件なので、
// 生回答 80 問は折りたたみで全件出す (判断 #13)。fitScore 数値だけは
// 出さない —— 応募者間の比較に使われるため (§11-7)。

const CAUTION_SUBJECT_LABELS: Record<string, string> = {
  child: 'お子さま',
  family: 'ご家庭',
  neutral: '全体',
}

function QualityBanner({
  quality,
}: {
  quality: { guardPassed: boolean; details: Array<{ label: string; value: string }> }
}) {
  // ガード通過が正常。落ちている結果は診断側で受診が成立しない建前なので、
  // 届いた時点で契約の破れ = 人が見る必要がある
  if (quality.guardPassed) return null
  return (
    <div className="px-2.5 py-1.5 bg-red-50 border-b border-red-200">
      <p className="text-xs font-bold text-red-700">⚠ 回答品質に注意（品質ガード未通過）</p>
      {quality.details.length > 0 && (
        <p className="text-[11px] text-red-700">
          {quality.details.map((d) => `${d.label} ${d.value}`).join('・')}
        </p>
      )}
    </div>
  )
}

function ReadingCardBlock({ card }: { card: DiagnosisReadingCard }) {
  return (
    <li className="text-[11px]">
      {card.title && <p className="font-medium text-gray-700">{card.title}</p>}
      {card.body && <p className="text-gray-600 whitespace-pre-wrap">{card.body}</p>}
      {card.quote && (
        <p className="mt-0.5 pl-2 border-l-2 border-gray-200 text-[10px] text-gray-500">
          {card.quote.questionText ?? ''}
          {card.quote.answerLabel && (
            <span className="text-gray-700">　→ {card.quote.answerLabel}</span>
          )}
        </p>
      )}
    </li>
  )
}

function CautionCardBlock({ card }: { card: DiagnosisCautionCard }) {
  return (
    <li className="text-[11px]">
      <p className="font-medium text-amber-800">
        {card.subject && (
          <span className="mr-1 px-1 py-0.5 rounded bg-amber-100 text-[10px] font-normal text-amber-800">
            {CAUTION_SUBJECT_LABELS[card.subject] ?? card.subject}
          </span>
        )}
        {card.title ?? ''}
      </p>
      {card.body && <p className="text-gray-600 whitespace-pre-wrap">{card.body}</p>}
    </li>
  )
}

function SchoolRow({ school }: { school: DiagnosisSchool }) {
  const [open, setOpen] = useState(false)
  const hasDetail = Boolean(school.reasonText) || school.cautions.length > 0 || school.questions.length > 0

  return (
    <li className="text-[11px]">
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 py-0.5 text-left disabled:cursor-default"
      >
        <span className="text-gray-800 truncate">
          {school.rank !== null && <span className="mr-1 text-gray-400">{school.rank}.</span>}
          {school.name}
        </span>
        <span className="shrink-0 text-gray-500">
          {school.fitLabel ?? ''}
          {hasDetail && <span className="ml-1 text-gray-400">{open ? '▾' : '▸'}</span>}
        </span>
      </button>
      {open && (
        <div className="pl-2 pb-1 space-y-0.5">
          {school.reasonText && (
            <p className="text-gray-700 whitespace-pre-wrap">{school.reasonText}</p>
          )}
          {school.cautions.map((text, i) => (
            <p key={`c${i}`} className="text-amber-700">
              注意: {text}
            </p>
          ))}
          {school.questions.map((text, i) => (
            <p key={`q${i}`} className="text-gray-500">
              確認したいこと: {text}
            </p>
          ))}
        </div>
      )}
    </li>
  )
}

/** 生回答 80 問。設問マスタが無いので素の qid: 値 で全量を出す (判断 #13) */
function RawAnswers({ answers }: { answers: Array<{ questionId: string; value: string }> }) {
  const [open, setOpen] = useState(false)
  if (answers.length === 0) return null
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="text-[10px] text-gray-500 underline"
      >
        生回答 {answers.length} 問を{open ? '閉じる' : '開く'}
      </button>
      {open && (
        <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3">
          {answers.map((answer) => (
            <div key={answer.questionId} className="flex justify-between gap-1 text-[10px]">
              <dt className="text-gray-500 truncate">{answer.questionId}</dt>
              <dd className="shrink-0 text-gray-800">{answer.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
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
  const meta = [
    result.respondentDisplayName,
    result.engineVersion && `engine ${result.engineVersion}`,
    result.datasetVersion && `dataset ${result.datasetVersion}`,
  ].filter(Boolean)

  return (
    <div className="border border-gray-200 rounded overflow-hidden">
      {card.quality && <QualityBanner quality={card.quality} />}

      <div className="px-2.5 py-1.5 flex items-start justify-between gap-2 border-b border-gray-100">
        <div className="min-w-0">
          <p className="text-xs font-bold text-gray-800">
            診断結果
            {result.linkKind === 'manual' && (
              <span className="ml-1.5 px-1 py-0.5 rounded bg-gray-100 text-[10px] font-normal text-gray-600">
                手動で紐づけ
              </span>
            )}
          </p>
          {card.synthesis && (
            <p className="text-[11px] text-gray-600 whitespace-pre-wrap">{card.synthesis}</p>
          )}
          {meta.length > 0 && <p className="text-[10px] text-gray-400">{meta.join('・')}</p>}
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
                const synthesis = readDiagnosisCard(past.payload).synthesis
                return synthesis ? `　${synthesis}` : ''
              })()}
            </li>
          ))}
        </ul>
      )}

      <div className="px-2.5 py-2 space-y-2">
        {card.highlightChoices.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {card.highlightChoices.map((choice) => (
              <span
                key={choice}
                className="px-1.5 py-0.5 rounded-full bg-gray-100 text-[10px] text-gray-700"
              >
                #{choice}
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

        {card.childCards.length > 0 && (
          <div>
            <p className="text-[10px] font-bold text-gray-500">お子さまの読み解き</p>
            <ul className="space-y-1">
              {card.childCards.map((entry, i) => (
                <ReadingCardBlock key={entry.title ?? i} card={entry} />
              ))}
            </ul>
          </div>
        )}

        {card.familyCards.length > 0 && (
          <div>
            <p className="text-[10px] font-bold text-gray-500">ご家庭の読み解き</p>
            <ul className="space-y-1">
              {card.familyCards.map((entry, i) => (
                <ReadingCardBlock key={entry.title ?? i} card={entry} />
              ))}
            </ul>
          </div>
        )}

        {card.cautionCards.length > 0 && (
          <div>
            <p className="text-[10px] font-bold text-gray-500">注意点</p>
            <ul className="space-y-1">
              {card.cautionCards.map((entry, i) => (
                <CautionCardBlock key={entry.title ?? i} card={entry} />
              ))}
            </ul>
          </div>
        )}

        {card.coverage && <p className="text-[10px] text-gray-500">{card.coverage}</p>}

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

        {(card.zipcode || card.maxCommuteMinutes !== null) && (
          <p className="text-[10px] text-gray-500">
            {card.zipcode && `郵便番号 ${card.zipcode}`}
            {card.zipcode && card.maxCommuteMinutes !== null && '・'}
            {card.maxCommuteMinutes !== null && `通学上限 ${card.maxCommuteMinutes} 分`}
          </p>
        )}

        <RawAnswers answers={card.rawAnswers} />

        <div className="flex items-center justify-between gap-2 pt-0.5">
          {result.resultUrl ? (
            <a
              href={result.resultUrl}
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
