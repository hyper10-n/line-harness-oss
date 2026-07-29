'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import type {
  JukuNotificationRunView,
  JukuNotificationSendResult,
  JukuNotificationTestResult,
  JukuNotificationType,
} from '@/lib/api'
import { formatDateTime } from './constants'
import { NOTIFICATION_TYPE_LABELS } from './notification-logic'

// ④テスト送信 / ⑤確認して送信 / 送信結果 (screens §4-2・§4-4・§4-5)。

const COOLDOWN_MS = 10_000
const CONFIRM_COUNTDOWN_SEC = 3

export function NotificationTestSend({
  disabled,
  disabledReason,
  sending,
  result,
  onTest,
}: {
  disabled: boolean
  disabledReason: string | null
  sending: boolean
  result: (JukuNotificationTestResult & { at: string }) | null
  onTest: () => void
}) {
  const [cooldown, setCooldown] = useState(false)

  useEffect(() => {
    if (!result) return
    setCooldown(true)
    const timer = setTimeout(() => setCooldown(false), COOLDOWN_MS)
    return () => clearTimeout(timer)
  }, [result])

  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={disabled || sending || cooldown}
        onClick={onTest}
        className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
      >
        {sending ? 'テスト送信中…' : cooldown ? '送信済み' : 'テスト送信する'}
      </button>
      {disabled && disabledReason && <p className="text-xs text-gray-500">{disabledReason}</p>}

      {result && (
        <div className="text-xs">
          <p className={result.testPassed ? 'text-emerald-800' : 'text-red-600'}>
            {result.testPassed
              ? `✓ ${result.at} テスト送信済み（${result.sent}名成功）`
              : `${result.at} テスト送信は成功しませんでした（成功 ${result.sent} / 失敗 ${result.failed}）`}
          </p>
          <ul className="mt-1 space-y-0.5">
            {result.results.map((row) => (
              <li key={row.friendId} className={row.ok ? 'text-gray-500' : 'text-red-600'}>
                {row.displayName ?? row.friendId}: {row.ok ? '成功' : `失敗（${row.error ?? '理由不明'}）`}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * 最終確認 (screens §4-4 ガード④)。種別と人数を大書きし、3 秒のカウントダウンと
 * チェックボックスを両方通さないと押せない。タイプ入力による確認は採らない。
 */
export function NotificationConfirmDialog({
  type,
  count,
  sending,
  onConfirm,
  onCancel,
}: {
  type: JukuNotificationType
  count: number
  sending: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const [remaining, setRemaining] = useState(CONFIRM_COUNTDOWN_SEC)
  const [checked, setChecked] = useState(false)

  useEffect(() => {
    if (remaining <= 0) return
    const timer = setTimeout(() => setRemaining((n) => n - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])

  const ready = remaining <= 0 && checked && !sending

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-5 space-y-4">
        <p className="text-lg font-bold text-gray-900">
          {NOTIFICATION_TYPE_LABELS[type]} を <span className="text-2xl">{count}</span> 名 に送信します
        </p>
        <p className="text-xs text-red-700">送信後は取り消せません</p>

        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className="w-4 h-4"
          />
          内容を確認しました
        </label>

        <div className="flex gap-2 justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={sending}
            className="px-4 py-2 min-h-[44px] text-sm rounded border border-gray-300 hover:bg-gray-50"
          >
            キャンセル
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!ready}
            className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
          >
            {sending ? '送信中…' : remaining > 0 ? `送信する (${remaining})` : '送信する'}
          </button>
        </div>
      </div>
    </div>
  )
}

const RESULT_LABELS: Record<string, string> = {
  success: '成功',
  failed: '失敗',
  unknown: '結果不明',
  skipped: '送信対象から外れた（状態が変わったため未送信）',
}

export function SendResultPanel({
  result,
  busyId,
  onResolve,
  onAltContact,
}: {
  result: JukuNotificationSendResult
  busyId: string | null
  onResolve: (notificationId: string, value: 'success' | 'failed') => void
  onAltContact: (applicationId: string) => void
}) {
  return (
    <section className="border border-gray-200 rounded-lg bg-white p-4 space-y-3">
      <p className="text-sm font-bold text-gray-900">
        送信結果: 成功 {result.counts.success} / 失敗 {result.counts.failed} / 結果不明{' '}
        {result.counts.unknown} / 未送信 {result.counts.skipped}
      </p>

      {result.counts.unknown > 0 && (
        <p className="text-xs text-amber-800">
          結果不明の宛先は LINE Official Account Manager のトーク画面で実配信を確認し、成功 / 失敗を記録してください（自動再送はしません）
        </p>
      )}

      <ul className="divide-y divide-gray-100 border border-gray-200 rounded max-h-72 overflow-y-auto">
        {result.outcomes.map((outcome) => (
          <li key={outcome.applicationId} className="px-3 py-2 text-xs flex flex-wrap items-center gap-2">
            <span className="text-gray-800">{outcome.applicantName ?? '（氏名なし）'}</span>
            <span
              className={
                outcome.result === 'success'
                  ? 'text-emerald-800'
                  : outcome.result === 'failed'
                    ? 'text-red-600'
                    : 'text-amber-700'
              }
            >
              {RESULT_LABELS[outcome.result] ?? outcome.result}
            </span>
            {outcome.error && <span className="text-gray-400">{outcome.error}</span>}

            {outcome.result === 'unknown' && outcome.notificationId && (
              <span className="flex gap-1">
                <button
                  type="button"
                  disabled={busyId === outcome.notificationId}
                  onClick={() => onResolve(outcome.notificationId!, 'success')}
                  className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50"
                >
                  成功として記録
                </button>
                <button
                  type="button"
                  disabled={busyId === outcome.notificationId}
                  onClick={() => onResolve(outcome.notificationId!, 'failed')}
                  className="px-2 py-0.5 rounded border border-red-300 text-red-700 hover:bg-red-50"
                >
                  失敗として記録
                </button>
              </span>
            )}
            {outcome.result === 'failed' && (
              <>
                <Link
                  href={`/chats?friend=${encodeURIComponent(outcome.friendId)}`}
                  className="underline text-emerald-800"
                >
                  個別トーク
                </Link>
                <button
                  type="button"
                  disabled={busyId === outcome.applicationId}
                  onClick={() => onAltContact(outcome.applicationId)}
                  className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50"
                >
                  代替連絡を記録
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * 未解消 run の解消パネル (§2.1 の手動クローズ)。未確定の宛先を 1 件ずつ
 * 記録してから閉じる — 宛先行が作られなかった分は次回の送信対象に戻る。
 */
export function ActiveRunPanel({
  run,
  busyId,
  onResolve,
  onClose,
}: {
  run: JukuNotificationRunView
  busyId: string | null
  onResolve: (notificationId: string, value: 'success' | 'failed') => void
  onClose: () => void
}) {
  return (
    <section className="border border-amber-300 bg-amber-50 rounded-lg p-4 space-y-2">
      <p className="text-sm font-bold text-amber-900">
        前回の送信（{formatDateTime(run.startedAt)} / {run.actorName ?? 'system'}）が終わっていません
      </p>
      <p className="text-xs text-amber-800">
        未確定 {run.unresolved.length} 件 / 未着手 {run.untouchedCount} 件。未確定を記録してから実行を終了すると、未着手の相手は次回の送信対象に戻ります
      </p>

      <ul className="space-y-1">
        {run.unresolved.map((row) => (
          <li key={row.notificationId} className="text-xs flex flex-wrap items-center gap-2">
            <span className="text-gray-800">{row.applicantName ?? '（氏名なし）'}</span>
            <span className="text-amber-800">
              {row.result === 'sending' ? '送信中のまま' : '結果不明'}
            </span>
            <button
              type="button"
              disabled={busyId === row.notificationId}
              onClick={() => onResolve(row.notificationId, 'success')}
              className="px-2 py-0.5 rounded border border-gray-300 bg-white hover:bg-gray-50"
            >
              成功として記録
            </button>
            <button
              type="button"
              disabled={busyId === row.notificationId}
              onClick={() => onResolve(row.notificationId, 'failed')}
              className="px-2 py-0.5 rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
            >
              失敗として記録
            </button>
          </li>
        ))}
      </ul>

      <button
        type="button"
        disabled={run.unresolved.length > 0 || busyId === run.id}
        onClick={onClose}
        className="px-3 py-1.5 min-h-[44px] text-xs font-medium text-white rounded bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
      >
        この実行を終了する
      </button>
    </section>
  )
}
