'use client'

import { useState } from 'react'
import type { JukuBoardApplication, JukuUnmatchedDiagnosis } from '@/lib/api'
import { STATUS_LABELS, formatDateTime } from './constants'
import { DiagnosisCard } from './diagnosis-card'
import { readDiagnosisCard } from './diagnosis-logic'
import type { RankedApplicationCandidate, RankedFriendCandidate } from './links-logic'

// 紐づけ解消 UI (screens §5) の部品。左に「解消したいもの」・右に「候補」の
// 2 ペイン構成で、確定は必ず確認ダイアログを経る (自動確定はしない)。

const SELECTED_CLASS = 'border-[#06C755] bg-green-50'
const UNSELECTED_CLASS = 'border-gray-200 bg-white hover:bg-gray-50'

export function LinkResolverTabs({
  tab,
  unlinkedCount,
  unmatchedCount,
  onChange,
}: {
  tab: 'applications' | 'diagnosis'
  unlinkedCount: number
  unmatchedCount: number
  onChange: (tab: 'applications' | 'diagnosis') => void
}) {
  const tabs = [
    { key: 'applications' as const, label: '未紐づけの応募', count: unlinkedCount },
    { key: 'diagnosis' as const, label: '未突合の診断', count: unmatchedCount },
  ]
  return (
    <div className="flex gap-2">
      {tabs.map((item) => (
        <button
          key={item.key}
          type="button"
          onClick={() => onChange(item.key)}
          className={`px-3 py-2 min-h-[44px] rounded-lg text-sm font-medium border ${
            tab === item.key ? 'border-[#06C755] bg-[#06C755] text-white' : UNSELECTED_CLASS
          }`}
        >
          {item.label} {item.count}
        </button>
      ))}
    </div>
  )
}

export function EmptyResolverState() {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-8 text-center">
      <p className="text-sm text-gray-600">解消が必要なものはありません 🎉</p>
    </div>
  )
}

/** タブ 1 の左ペイン。未紐づけの応募 (連絡先つき — LINE で連絡できない相手なので) */
export function UnlinkedApplicationList({
  applications,
  selectedId,
  onSelect,
  onPreview,
}: {
  applications: JukuBoardApplication[]
  selectedId: string | null
  onSelect: (application: JukuBoardApplication) => void
  onPreview: (application: JukuBoardApplication) => void
}) {
  if (applications.length === 0) {
    return <p className="text-xs text-gray-500 p-3">未紐づけの応募はありません</p>
  }
  return (
    <ul className="divide-y divide-gray-100">
      {applications.map((application) => (
        <li key={application.id}>
          <div
            className={`w-full text-left p-2.5 border-l-2 ${
              selectedId === application.id
                ? 'border-l-[#06C755] bg-green-50'
                : 'border-l-transparent'
            }`}
          >
            <button type="button" onClick={() => onSelect(application)} className="w-full text-left">
              <p className="text-sm font-medium text-gray-900">
                {application.applicantName ?? '（氏名なし）'}
              </p>
              <p className="text-[11px] text-gray-500">{application.furigana ?? ''}</p>
              <p className="text-[11px] text-gray-500">{application.email ?? 'メールなし'}</p>
              <p className="text-[11px] text-gray-500">{application.phone ?? '電話なし'}</p>
              <p className="text-[10px] text-gray-400">
                応募 {formatDateTime(application.submittedAt)}
                {application.round > 1 && ` ・第${application.round}次`}
              </p>
            </button>
            <button
              type="button"
              onClick={() => onPreview(application)}
              className="mt-1 text-[11px] underline text-green-800"
            >
              回答を見る
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

/** タブ 1 の右ペイン。⭐ = 氏名かな一致 (自動確定はせず候補提示にとどめる) */
export function FriendCandidateSearch({
  query,
  candidates,
  searching,
  application,
  busy,
  onQueryChange,
  onLink,
}: {
  query: string
  candidates: RankedFriendCandidate[]
  searching: boolean
  application: JukuBoardApplication | null
  busy: boolean
  onQueryChange: (value: string) => void
  onLink: (candidate: RankedFriendCandidate) => void
}) {
  if (!application) {
    return <p className="text-xs text-gray-500 p-3">左の応募を選ぶと候補を検索します</p>
  }
  return (
    <div className="p-2.5 space-y-2">
      <input
        type="search"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="氏名・かなで検索"
        className="w-full px-2 py-2 min-h-[44px] border border-gray-300 rounded text-sm"
      />

      {searching && <p className="text-xs text-gray-400">検索中…</p>}

      {!searching && candidates.length === 0 && (
        <div className="text-xs text-gray-600 space-y-1">
          <p>
            候補が見つかりません。フォームに記載のメール・電話で応募者に連絡し、公式アカウントの友だち追加を依頼してください
          </p>
          <p className="text-gray-500">
            {application.email ?? 'メールなし'} / {application.phone ?? '電話なし'}
          </p>
        </div>
      )}

      <ul className="divide-y divide-gray-100">
        {candidates.map((candidate) => (
          <li key={candidate.id} className="py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm text-gray-900 truncate">
                {candidate.starred && <span className="text-amber-500">⭐ </span>}
                {candidate.displayName ?? '（表示名なし）'}
              </p>
              <p className="text-[10px] text-gray-400">
                {candidate.isFollowing ? '友だち' : 'ブロック中'}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => onLink(candidate)}
              className="shrink-0 px-3 py-2 min-h-[44px] rounded text-xs font-medium text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
            >
              紐づける
            </button>
          </li>
        ))}
      </ul>
      <p className="text-[10px] text-gray-400">⭐ = 氏名かなが一致（候補として上位表示）</p>
    </div>
  )
}

/** タブ 2 の左ペイン。未突合の診断 (対象外は既定で隠し、トグルで戻せる) */
export function UnmatchedDiagnosisList({
  results,
  selectedId,
  busyId,
  showArchived,
  syncStopped,
  onSelect,
  onPreview,
  onArchive,
  onUnarchive,
  onToggleArchived,
}: {
  results: JukuUnmatchedDiagnosis[]
  selectedId: string | null
  busyId: string | null
  showArchived: boolean
  syncStopped: boolean
  onSelect: (result: JukuUnmatchedDiagnosis) => void
  onPreview: (result: JukuUnmatchedDiagnosis) => void
  onArchive: (result: JukuUnmatchedDiagnosis) => void
  onUnarchive: (result: JukuUnmatchedDiagnosis) => void
  onToggleArchived: (value: boolean) => void
}) {
  return (
    <div>
      {syncStopped && (
        <p className="px-2.5 py-1.5 bg-gray-100 text-[11px] text-gray-600">
          診断の連携が停止しています
        </p>
      )}
      <label className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-gray-600">
        <input
          type="checkbox"
          checked={showArchived}
          onChange={(e) => onToggleArchived(e.target.checked)}
          className="w-3.5 h-3.5"
        />
        対象外にした結果を表示
      </label>

      {results.length === 0 ? (
        <p className="text-xs text-gray-500 p-3">
          {showArchived ? '対象外にした結果はありません' : '未突合の診断はありません'}
        </p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {results.map((result) => {
            const card = readDiagnosisCard(result.payload)
            return (
              <li key={result.id}>
                <div
                  className={`p-2.5 border-l-2 ${
                    selectedId === result.id
                      ? 'border-l-[#06C755] bg-green-50'
                      : 'border-l-transparent'
                  }`}
                >
                  <button type="button" onClick={() => onSelect(result)} className="w-full text-left">
                    <p className="text-sm font-medium text-gray-900">
                      {card.typeName ?? '診断結果'}
                    </p>
                    <p className="text-[11px] text-gray-500">
                      実施 {formatDateTime(result.takenAt)}
                    </p>
                    <p className="text-[11px] text-gray-500">
                      {result.friendDisplayName
                        ? `受診者 ${result.friendDisplayName}`
                        : `LINE userId …${(result.lineUserId ?? '').slice(-4)}`}
                    </p>
                  </button>
                  <div className="mt-1 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onPreview(result)}
                      className="text-[11px] underline text-green-800"
                    >
                      診断の内容を見る
                    </button>
                    {showArchived ? (
                      <button
                        type="button"
                        disabled={busyId === result.id}
                        onClick={() => onUnarchive(result)}
                        className="text-[11px] underline text-gray-600 disabled:text-gray-300"
                      >
                        未突合に戻す
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busyId === result.id}
                        onClick={() => onArchive(result)}
                        className="text-[11px] underline text-gray-600 disabled:text-gray-300"
                      >
                        対象外にする
                      </button>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** タブ 2 の右ペイン。別児童・別ラウンドを選び分けられるよう児童情報を併記する */
export function ApplicationCandidateSearch({
  query,
  candidates,
  diagnosis,
  busy,
  onQueryChange,
  onLink,
  onPreview,
}: {
  query: string
  candidates: RankedApplicationCandidate[]
  diagnosis: JukuUnmatchedDiagnosis | null
  busy: boolean
  onQueryChange: (value: string) => void
  onLink: (candidate: RankedApplicationCandidate) => void
  onPreview: (application: JukuBoardApplication) => void
}) {
  if (!diagnosis) {
    return <p className="text-xs text-gray-500 p-3">左の診断結果を選ぶと応募の候補を出します</p>
  }
  return (
    <div className="p-2.5 space-y-2">
      <input
        type="search"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder="氏名・かなで検索"
        className="w-full px-2 py-2 min-h-[44px] border border-gray-300 rounded text-sm"
      />

      {candidates.length === 0 ? (
        <p className="text-xs text-gray-600">候補が見つかりません</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {candidates.map(({ application, starred, willReplace }) => (
            <li key={application.id} className="py-2 space-y-1">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm text-gray-900 truncate">
                    {starred && <span className="text-amber-500">⭐ </span>}
                    {application.applicantName ?? '（氏名なし）'}
                    <span className="ml-1.5 text-[11px] text-gray-500">
                      {STATUS_LABELS[application.status]}
                    </span>
                    {application.round > 1 && (
                      <span className="ml-1 px-1 rounded bg-gray-100 text-[10px] text-gray-600">
                        第{application.round}次
                      </span>
                    )}
                  </p>
                  <p className="text-[11px] text-gray-500">
                    {[application.childEntryYear, application.childAge, application.childGender]
                      .filter(Boolean)
                      .join('・') || '児童情報なし'}
                  </p>
                  <p className="text-[10px] text-gray-400">
                    応募 {formatDateTime(application.submittedAt)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onLink({ application, starred, willReplace })}
                  className="shrink-0 px-3 py-2 min-h-[44px] rounded text-xs font-medium text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                >
                  この応募に紐づける
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onPreview(application)}
                  className="text-[11px] underline text-green-800"
                >
                  回答を見る
                </button>
                <span className="text-[11px] text-gray-500">
                  診断: {application.diagnosis ? '済' : '未'}
                </span>
                {willReplace && (
                  <span className="text-[11px] text-amber-700">⚠ 差し替えになります</span>
                )}
              </div>
              {application.friendId && (
                <a
                  href={`/chats?friend=${encodeURIComponent(application.friendId)}`}
                  className="text-[11px] underline text-gray-600"
                >
                  本人確認する（個別トーク）
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[10px] text-gray-400">
        ⭐ = 診断の LINE 友だちと一致。判別できないときは確定せず、本人に確認してから紐づけてください
      </p>
    </div>
  )
}

/**
 * 紐づけ・解除の確認 (screens §5-2)。差し替えになる場合だけ 2 段目のチェックを
 * 挟む —— 誤って別人の診断を付けるのが最悪のケースなので、上書きは形骸化させない。
 */
export function LinkConfirmDialog({
  title,
  message,
  warning,
  requireAcknowledge = false,
  busy,
  error,
  confirmLabel = '実行する',
  onConfirm,
  onCancel,
}: {
  title: string
  message: string
  warning?: string | null
  requireAcknowledge?: boolean
  busy: boolean
  error: string | null
  confirmLabel?: string
  onConfirm: () => void
  onCancel: () => void
}) {
  const [acknowledged, setAcknowledged] = useState(false)
  const ready = (!requireAcknowledge || acknowledged) && !busy

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-5 space-y-3">
        <p className="text-base font-bold text-gray-900">{title}</p>
        <p className="text-sm text-gray-700">{message}</p>
        {warning && <p className="text-sm text-amber-700">{warning}</p>}

        {requireAcknowledge && (
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="w-4 h-4"
            />
            差し替えになることを確認しました
          </label>
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <div className="flex gap-2 justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-3 py-2 min-h-[44px] rounded border border-gray-300 bg-white text-sm text-gray-700"
          >
            キャンセル
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={onConfirm}
            className="px-4 py-2 min-h-[44px] rounded text-sm font-medium text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
          >
            {busy ? '実行中…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 右側に展開するプレビュー (別画面に飛ばさない — 突合の文脈を失わせない) */
export function ResolverPreview({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <p className="text-xs font-bold text-gray-600">{title}</p>
        <button type="button" onClick={onClose} className="text-xs text-gray-500 underline">
          閉じる
        </button>
      </div>
      {children}
    </div>
  )
}

export function AnswerPreview({ answers }: { answers: Record<string, unknown> }) {
  const entries = Object.entries(answers).filter(([, value]) => value !== null && value !== '')
  if (entries.length === 0) return <p className="text-xs text-gray-500">回答がありません</p>
  return (
    <dl className="space-y-1 max-h-[50vh] overflow-y-auto">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt className="text-[10px] text-gray-400">{key}</dt>
          <dd className="text-[11px] text-gray-800 whitespace-pre-wrap">
            {Array.isArray(value) ? value.join('、') : String(value)}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function DiagnosisPreview({ result }: { result: JukuUnmatchedDiagnosis }) {
  return <DiagnosisCard result={result} />
}
