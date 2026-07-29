'use client'

import { useState } from 'react'
import type {
  JukuBoardApplication,
  JukuRejectionReasonCode,
  JukuTransitionAction,
} from '@/lib/api'
import { REJECTION_REASONS, REJECTION_REASON_LABELS } from './constants'

/** 一括で扱うのは T2 / T4 / T5 のみ。当選 (T3) は配席が必須なので置かない */
const BULK_ACTIONS: Array<{ action: JukuTransitionAction; label: string }> = [
  { action: 'screen', label: '選考中にする' },
  { action: 'reject', label: '落選にする' },
  { action: 'waitlist', label: '補欠にする（順位を末尾に採番）' },
]

/** ボタンごとの遷移可否。1 件でも対象外があれば実行させない (全件拒否モデル) */
function ineligibleFor(
  action: JukuTransitionAction,
  applications: JukuBoardApplication[],
): JukuBoardApplication[] {
  return applications.filter((application) => {
    if (application.duplicateKind) return true
    switch (action) {
      case 'screen':
        return application.status !== 'applied'
      case 'reject':
        return application.status !== 'screening' && application.status !== 'waitlisted'
      case 'waitlist':
        return application.status !== 'screening' || application.waitlistOpt === '希望しない'
      default:
        return true
    }
  })
}

export default function BulkActionBar({
  selected,
  running,
  failureNote,
  onRun,
  onClear,
  onShowIneligible,
}: {
  selected: JukuBoardApplication[]
  running: boolean
  failureNote: string | null
  onRun: (action: JukuTransitionAction, rejectionReason?: JukuRejectionReasonCode) => void
  onClear: () => void
  onShowIneligible: (ids: string[]) => void
}) {
  const [rejectionReason, setRejectionReason] = useState<JukuRejectionReasonCode>('slot')

  if (selected.length === 0) return null

  return (
    <div className="sticky bottom-0 z-30 bg-white border border-gray-200 rounded-lg shadow-lg px-4 py-3 mt-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-gray-800 tabular-nums">
          {selected.length} 件を選択中
        </span>

        {BULK_ACTIONS.map(({ action, label }) => {
          const ineligible = ineligibleFor(action, selected)
          const blocked = ineligible.length > 0
          return (
            <div key={action} className="flex flex-col items-start">
              <div className="flex items-center gap-1.5">
                {action === 'reject' && (
                  <select
                    value={rejectionReason}
                    onChange={(e) =>
                      setRejectionReason(e.target.value as JukuRejectionReasonCode)
                    }
                    className="text-xs border border-gray-300 rounded px-1.5 py-1"
                  >
                    {REJECTION_REASONS.map((code) => (
                      <option key={code} value={code}>
                        {REJECTION_REASON_LABELS[code]}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  disabled={blocked || running}
                  onClick={() =>
                    onRun(action, action === 'reject' ? rejectionReason : undefined)
                  }
                  className="px-3 py-1.5 text-xs font-medium rounded text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
                >
                  {label}
                </button>
              </div>
              {blocked && (
                <button
                  onClick={() => onShowIneligible(ineligible.map((a) => a.id))}
                  className="mt-0.5 text-[10px] text-amber-700 hover:underline"
                >
                  {selected.length} 件中 {ineligible.length} 件が対象外
                </button>
              )}
            </div>
          )
        })}

        <button
          onClick={onClear}
          className="ml-auto text-xs text-gray-500 hover:text-gray-800 hover:underline"
        >
          選択解除
        </button>
      </div>

      {failureNote && <p className="mt-2 text-xs text-red-600">{failureNote}</p>}

      <p className="mt-1 text-[10px] text-gray-400">
        一括の当選は置いていません（配席が必須のため、当選は 1 件ずつ配席と同時に確定します）。
      </p>
    </div>
  )
}
