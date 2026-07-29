'use client'

import type { JukuBoardResponse, JukuStatus } from '@/lib/api'
import { STATUS_ORDER, STATUS_SHORT_LABELS } from './constants'

/**
 * サマリーバー (screens §1-7)。各数値はフィルタの入口を兼ねる。
 * クラス n/4 と空席は当選系 3 状態の配席だけを数えた値をサーバーから受け取る
 * (仮置きは枠外 — spec §7.4.2)。
 */
export default function SelectionSummaryBar({
  board,
  canManage = false,
  onFilterStatus,
  onFilterUnlinked,
  onFilterClass,
  onOpenIntegrity,
}: {
  board: JukuBoardResponse
  /** 紐づけ解消は owner / admin 限定。staff には件数だけ出す */
  canManage?: boolean
  onFilterStatus: (status: JukuStatus) => void
  onFilterUnlinked: () => void
  onFilterClass: (code: string) => void
  onOpenIntegrity: () => void
}) {
  const { summary, classes } = board

  return (
    <div className="sticky top-0 z-20 bg-white border border-gray-200 rounded-lg px-4 py-3 mb-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        {STATUS_ORDER.map((status) => (
          <button
            key={status}
            onClick={() => onFilterStatus(status)}
            className="text-gray-600 hover:text-green-800 hover:underline"
          >
            {STATUS_SHORT_LABELS[status]}{' '}
            <span className="font-bold tabular-nums text-gray-900">
              {summary.statuses[status] ?? 0}
            </span>
          </button>
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {classes.map((cls) => (
          <button
            key={cls.code}
            onClick={() => onFilterClass(cls.code)}
            title={`${cls.weekdayTime} / ${cls.schedule}${cls.provisional > 0 ? ` ・仮置き ${cls.provisional}` : ''}`}
            className={`tabular-nums hover:underline ${
              cls.isOver ? 'text-red-600 font-bold' : 'text-gray-500'
            }`}
          >
            {cls.code} {cls.filled}/{cls.capacity}
            {cls.isOver && ' ⚠'}
          </button>
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
        <span>
          空席 <span className="font-bold tabular-nums text-gray-800">{summary.emptySeats}</span>
        </span>
        <span>
          補欠 <span className="font-bold tabular-nums text-gray-800">{summary.waitlistCount}</span>{' '}
          名
        </span>
        {summary.unlinkedCount > 0 && (
          <button onClick={onFilterUnlinked} className="text-amber-700 hover:underline">
            ⚠ 未紐づけ {summary.unlinkedCount}
          </button>
        )}
        {/* 解消は §5 の紐づけ画面。staff は開けないのでリンクにしない */}
        {summary.unmatchedDiagnosisCount > 0 &&
          (canManage ? (
            <a
              href={`/juku/links?cohort=${encodeURIComponent(board.cohort)}&tab=diagnosis`}
              className="text-amber-700 hover:underline"
            >
              ⚠ 診断未突合 {summary.unmatchedDiagnosisCount}
            </a>
          ) : (
            <span className="text-amber-700">⚠ 診断未突合 {summary.unmatchedDiagnosisCount}</span>
          ))}
        {summary.integrityCount > 0 && (
          <button onClick={onOpenIntegrity} className="text-red-600 font-medium hover:underline">
            ⚠ 整合エラー {summary.integrityCount}
          </button>
        )}
        {summary.integrityCount === 0 && (
          <button onClick={onOpenIntegrity} className="text-gray-400 hover:underline">
            整合エラーを確認
          </button>
        )}
      </div>

      <p className="mt-2 text-[10px] text-gray-400">
        クラス n/4 と空席は当選・繰り上げ当選・受講確定の配席のみを数えます（仮置きは枠外）。
      </p>
    </div>
  )
}
