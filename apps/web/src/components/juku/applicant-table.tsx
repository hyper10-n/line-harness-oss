'use client'

import { useState } from 'react'
import type { JukuBoardApplication, JukuClassStat } from '@/lib/api'
import {
  BusTourCell,
  DiagnosisCell,
  PaymentCell,
  FlagBadges,
  NotificationCell,
  SeatSelect,
  StatusBadge,
  StatusChangePopover,
  WaitlistOptCell,
  WaitlistRankCell,
  type StatusChangeRequest,
} from './cells'
import { classCodeOf, formatDateTime } from './constants'

/**
 * 選考ボードの 15 列テーブル (screens §1-2)。行は「読む」だけでなく
 * 状態変更・配席・順位の書き込みコントロールを直接持つ (§0-A)。
 */
export default function ApplicantTable({
  applications,
  classes,
  maxRank,
  selectedIds,
  activeId,
  canAdminOverride,
  savingId,
  errorId,
  showRoundBadge,
  onToggleSelect,
  onToggleSelectAll,
  onSelectRow,
  onStatusChange,
  onSeatChange,
  onRankChange,
  onJumpToDuplicate,
}: {
  applications: JukuBoardApplication[]
  classes: JukuClassStat[]
  maxRank: number
  selectedIds: Set<string>
  activeId: string | null
  canAdminOverride: boolean
  savingId: string | null
  errorId: { id: string; message: string } | null
  showRoundBadge: boolean
  onToggleSelect: (id: string, shiftKey: boolean) => void
  onToggleSelectAll: () => void
  onSelectRow: (id: string) => void
  onStatusChange: (
    application: JukuBoardApplication,
    request: StatusChangeRequest,
  ) => Promise<{ error: string | null }>
  onSeatChange: (application: JukuBoardApplication, classCode: string | null) => void
  onRankChange: (application: JukuBoardApplication, rank: number) => void
  onJumpToDuplicate: (application: JukuBoardApplication) => void
}) {
  const [popoverId, setPopoverId] = useState<string | null>(null)

  const allSelected =
    applications.length > 0 && applications.every((a) => selectedIds.has(a.id))

  if (applications.length === 0) {
    return (
      <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
        条件に一致する応募者がいません
      </div>
    )
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
      <table className="min-w-[1620px] w-full text-xs">
        <thead className="bg-gray-50 sticky top-0 z-10">
          <tr className="text-left text-gray-500">
            <th className="w-10 px-2 py-2 sticky left-0 bg-gray-50 z-10">
              <input type="checkbox" checked={allSelected} onChange={onToggleSelectAll} />
            </th>
            <th className="w-[150px] px-2 py-2 sticky left-10 bg-gray-50 z-10">氏名</th>
            <th className="w-24 px-2 py-2">特記</th>
            <th className="w-[72px] px-2 py-2">入学年度</th>
            <th className="w-[150px] px-2 py-2">準備状況</th>
            <th className="w-[108px] px-2 py-2">希望クラス</th>
            <th className="w-12 px-2 py-2">バス</th>
            <th className="w-12 px-2 py-2">補欠希望</th>
            <th className="w-60 px-2 py-2">応募理由（抜粋）</th>
            <th className="w-[140px] px-2 py-2">診断</th>
            <th className="w-[112px] px-2 py-2">決済</th>
            <th className="w-[132px] px-2 py-2">状態</th>
            <th className="w-[148px] px-2 py-2">配席</th>
            <th className="w-[68px] px-2 py-2">補欠順</th>
            <th className="w-24 px-2 py-2">通知</th>
            <th className="w-24 px-2 py-2">応募日時</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {applications.map((application) => {
            const locked = application.duplicateKind !== null
            const isActive = application.id === activeId
            const rowError = errorId?.id === application.id ? errorId.message : null
            return (
              <tr
                key={application.id}
                onClick={() => onSelectRow(application.id)}
                className={`group align-top cursor-pointer ${
                  isActive ? 'bg-green-50' : 'hover:bg-gray-50'
                }`}
              >
                {/* sticky 列は横スクロール時に下を透かさないため背景が必須。行ホバーの
                    灰色を group-hover で引き継ぐ (選択中の緑はホバーより優先する) */}
                <td
                  className={`px-2 py-2 sticky left-0 z-10 ${
                    isActive ? 'bg-green-50' : 'bg-white group-hover:bg-gray-50'
                  }`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    checked={selectedIds.has(application.id)}
                    onChange={(e) =>
                      onToggleSelect(
                        application.id,
                        (e.nativeEvent as MouseEvent).shiftKey ?? false,
                      )
                    }
                  />
                </td>
                <td
                  className={`px-2 py-2 sticky left-10 z-10 ${
                    isActive ? 'bg-green-50' : 'bg-white group-hover:bg-gray-50'
                  }`}
                >
                  <div className="font-bold text-gray-900 truncate">
                    {application.applicantName ?? '（氏名なし）'}
                  </div>
                  <div className="text-[10px] text-gray-400 truncate">
                    {application.furigana ?? ''}
                  </div>
                  {!application.friendId && (
                    <span className="inline-block mt-0.5 px-1 py-0.5 rounded text-[10px] font-medium bg-red-100 text-red-700 border border-red-200">
                      未紐づけ
                    </span>
                  )}
                  {rowError && (
                    <p className="mt-1 text-[10px] text-red-600 whitespace-normal">{rowError}</p>
                  )}
                </td>
                <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                  {application.duplicateKind ? (
                    <button onClick={() => onJumpToDuplicate(application)} className="text-left">
                      <FlagBadges application={application} />
                    </button>
                  ) : (
                    <FlagBadges application={application} />
                  )}
                </td>
                <td className="px-2 py-2 text-gray-600" title={application.childEntryYear ?? ''}>
                  {application.childEntryYear?.slice(0, 4) ?? '—'}
                </td>
                <td
                  className="px-2 py-2 text-gray-600"
                  title={application.prepStatus.join(' / ')}
                >
                  {application.prepStatus.length === 0 ? (
                    '—'
                  ) : (
                    <>
                      <span className="line-clamp-2">
                        {application.prepStatus.slice(0, 2).join(' / ')}
                      </span>
                      {application.prepStatus.length > 2 && (
                        <span className="text-gray-400"> +{application.prepStatus.length - 2}</span>
                      )}
                    </>
                  )}
                </td>
                <td className="px-2 py-2 font-mono text-gray-700">
                  {application.classChoices
                    .map((choice) => classCodeOf(choice))
                    .filter(Boolean)
                    .map((code, index) => (
                      <span key={`${code}-${index}`}>
                        {index > 0 && ' › '}
                        <span
                          className={
                            code === application.classCode ? 'underline font-bold' : undefined
                          }
                        >
                          {code}
                        </span>
                      </span>
                    ))}
                </td>
                <td className="px-2 py-2 text-center">
                  <BusTourCell value={application.busTour} />
                </td>
                <td className="px-2 py-2 text-center">
                  <WaitlistOptCell value={application.waitlistOpt} />
                </td>
                <td className="px-2 py-2 text-gray-600">
                  <p className="line-clamp-2 whitespace-pre-wrap">
                    {application.motivationExcerpt ?? '—'}
                    {application.motivationTruncated && '…'}
                  </p>
                  <span className="text-[10px] text-gray-400 tabular-nums">
                    計 {application.longAnswerLength} 字
                  </span>
                </td>
                <td className="px-2 py-2">
                  <DiagnosisCell application={application} canManage={canAdminOverride} />
                </td>
                <td className="px-2 py-2">
                  <PaymentCell application={application} />
                </td>
                <td className="px-2 py-2 relative" onClick={(e) => e.stopPropagation()}>
                  <button
                    disabled={locked}
                    onClick={() => setPopoverId(popoverId === application.id ? null : application.id)}
                    className="disabled:opacity-50"
                  >
                    <StatusBadge status={application.status} />
                  </button>
                  {popoverId === application.id && (
                    <StatusChangePopover
                      application={application}
                      classes={classes}
                      canAdminOverride={canAdminOverride}
                      onClose={() => setPopoverId(null)}
                      onSubmit={(request) => onStatusChange(application, request)}
                    />
                  )}
                </td>
                <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                  <SeatSelect
                    application={application}
                    classes={classes}
                    disabled={locked || savingId === application.id}
                    onChange={(code) => onSeatChange(application, code)}
                  />
                </td>
                <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                  <WaitlistRankCell
                    application={application}
                    maxRank={maxRank}
                    disabled={locked || savingId === application.id}
                    onChange={(rank) => onRankChange(application, rank)}
                  />
                </td>
                <td className="px-2 py-2">
                  <NotificationCell application={application} />
                </td>
                <td className="px-2 py-2 text-gray-500 whitespace-nowrap">
                  {formatDateTime(application.submittedAt)}
                  {showRoundBadge && (
                    <div className="text-[10px] text-gray-400">第{application.round}次</div>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
