'use client'

import Link from 'next/link'
import type {
  JukuNotificationTarget,
  JukuNotificationType,
  JukuNotificationTypeSummary,
} from '@/lib/api'
import { STATUS_SHORT_LABELS, todayJstDate } from './constants'
import {
  NOTIFICATION_TARGET_LABELS,
  NOTIFICATION_TYPE_LABELS,
  SUPPORTED_TEMPLATE_TYPES,
  VARIABLE_LABELS,
  breakdownRows,
  countsBalance,
  isTypeSelectable,
  type BreakdownKey,
  type StepGate,
  type WizardStep,
} from './notification-logic'

// 通知ウィザードの ①〜③ (screens §4-2)。
// 塗りボタンは #047857 以深 + 白文字 (screens §8 のコントラスト規則)。

const STEP_LABELS: Record<WizardStep, string> = {
  1: '種別',
  2: '対象',
  3: '文面',
  4: 'テスト送信',
  5: '確認して送信',
}

const STEPS: WizardStep[] = [1, 2, 3, 4, 5]

export function NotificationStepper({
  current,
  gates,
  onSelect,
}: {
  current: WizardStep
  gates: Record<WizardStep, StepGate>
  onSelect: (step: WizardStep) => void
}) {
  return (
    <ol className="flex flex-wrap items-center gap-1 text-xs">
      {STEPS.map((step, index) => {
        const reachable = gates[step].reachable
        const active = step === current
        return (
          <li key={step} className="flex items-center gap-1">
            {index > 0 && <span className="text-gray-300">—</span>}
            <button
              type="button"
              disabled={!reachable}
              onClick={() => onSelect(step)}
              title={gates[step].reason ?? undefined}
              className={`px-2.5 py-1 rounded-full font-medium ${
                active
                  ? 'bg-[#06C755] text-white'
                  : reachable
                    ? 'text-green-800 hover:bg-green-50'
                    : 'text-gray-300 cursor-not-allowed'
              }`}
            >
              {step}. {STEP_LABELS[step]}
            </button>
          </li>
        )
      })}
    </ol>
  )
}

export function NotificationTypeCard({
  summary,
  selected,
  onSelect,
}: {
  summary: JukuNotificationTypeSummary
  selected: boolean
  onSelect: (type: JukuNotificationType) => void
}) {
  const selectable = isTypeSelectable(summary)
  const sent = summary.counts.alreadySent ?? 0
  return (
    <button
      type="button"
      disabled={!selectable}
      onClick={() => onSelect(summary.type)}
      className={`text-left px-3 py-2.5 rounded-lg border min-h-[44px] w-full ${
        selected
          ? 'border-[#06C755] bg-green-50'
          : selectable
            ? 'border-gray-200 bg-white hover:border-green-300'
            : 'border-gray-100 bg-gray-50 cursor-not-allowed'
      }`}
    >
      <p className={`text-sm font-bold ${selectable ? 'text-gray-900' : 'text-gray-400'}`}>
        {NOTIFICATION_TYPE_LABELS[summary.type]}
      </p>
      <p className={`text-xs mt-1 ${selectable ? 'text-green-800' : 'text-gray-400'}`}>
        送信できる {summary.sendableCount} 名
      </p>
      <p className="text-[11px] text-gray-400">
        対象 {summary.targetCount} / 済 {sent}
      </p>
      <p className="text-[11px] text-gray-400 mt-0.5">
        {NOTIFICATION_TARGET_LABELS[summary.type]}
      </p>
      {summary.activeRun && (
        <p className="text-[11px] text-amber-700 mt-1">前回の送信が未完了</p>
      )}
    </button>
  )
}

/** 内訳の行ごとに出す解消導線 (screens §4-5 TargetList) */
const RESOLVABLE_KEYS: BreakdownKey[] = ['failed', 'unknown', 'unlinked', 'blocked']

export function TargetList({
  summary,
  cohort,
  busyId,
  onAltContact,
  onResolve,
}: {
  summary: JukuNotificationTypeSummary
  cohort: string
  busyId: string | null
  onAltContact: (target: JukuNotificationTarget) => void
  onResolve: (notificationId: string, result: 'success' | 'failed') => void
}) {
  const rows = breakdownRows(summary)
  const balanced = countsBalance(summary)

  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-sm text-gray-700">
          この通知は「{NOTIFICATION_TARGET_LABELS[summary.type]}」の方に送ります。相手は選べません。
        </p>
        <p className="text-sm font-bold text-gray-900 shrink-0">
          送信できる {summary.sendableCount} 名 / 対象 {summary.targetCount} 名
        </p>
      </div>

      {!balanced && (
        <p className="text-xs text-red-600">
          件数の内訳が対象数と一致しません。画面を再読み込みしてください
        </p>
      )}

      {summary.capacityBlocked && (
        <div className="rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800">
          ⛔ 定員を超えているクラスがあるため送信できません
          <Link
            href={`/juku/seats?cohort=${encodeURIComponent(cohort)}`}
            className="ml-2 underline font-medium"
          >
            配席ボードへ
          </Link>
        </div>
      )}

      <div className="border border-gray-200 rounded max-h-56 overflow-y-auto divide-y divide-gray-100">
        {summary.sendable.length === 0 ? (
          <p className="px-3 py-3 text-xs text-gray-400">
            送信できる相手がいません。下の内訳から解消してください
          </p>
        ) : (
          summary.sendable.map((target) => (
            <div key={target.applicationId} className="px-3 py-1.5 text-xs flex items-center gap-3">
              <span className="text-gray-800 truncate">{target.applicantName ?? '（氏名なし）'}</span>
              <span className="text-gray-400">{STATUS_SHORT_LABELS[target.status]}</span>
              {target.classCode && <span className="text-gray-400">{target.classCode}</span>}
            </div>
          ))
        )}
      </div>

      <div className="border border-gray-200 rounded">
        <table className="w-full text-xs">
          <tbody className="divide-y divide-gray-100">
            <tr>
              <td className="px-3 py-1.5 text-gray-600">
                対象（状態が「{NOTIFICATION_TARGET_LABELS[summary.type]}」）
              </td>
              <td className="px-3 py-1.5 text-right font-medium text-gray-900 w-20">
                {summary.targetCount} 名
              </td>
            </tr>
            {rows.map((row) => (
              <tr key={row.key}>
                <td className="px-3 py-1.5 text-gray-500">− {row.label}</td>
                <td className="px-3 py-1.5 text-right text-gray-700">{row.count} 名</td>
              </tr>
            ))}
            <tr className="bg-green-50">
              <td className="px-3 py-1.5 font-bold text-green-900">送信できる</td>
              <td className="px-3 py-1.5 text-right font-bold text-green-900">
                {summary.sendableCount} 名
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {RESOLVABLE_KEYS.map((key) => {
        const targets = summary.breakdown[key]
        if (targets.length === 0) return null
        return (
          <section key={key} className="border border-amber-200 bg-amber-50 rounded px-3 py-2">
            <p className="text-xs font-bold text-amber-900 mb-1.5">
              {breakdownRows(summary).find((r) => r.key === key)!.label}: {targets.length} 名
            </p>
            <ul className="space-y-1.5">
              {targets.map((target) => (
                <li key={target.applicationId} className="text-xs flex flex-wrap items-center gap-2">
                  <span className="text-gray-800">{target.applicantName ?? '（氏名なし）'}</span>
                  {(key === 'blocked' || key === 'failed') && (
                    <>
                      <span className="text-gray-500">
                        {target.phone ?? '電話なし'} / {target.email ?? 'メールなし'}
                      </span>
                      {target.friendId && (
                        <Link
                          href={`/chats?friend=${encodeURIComponent(target.friendId)}`}
                          className="underline text-green-800"
                        >
                          個別トーク
                        </Link>
                      )}
                    </>
                  )}
                  {key === 'unlinked' && (
                    <Link
                      href={`/juku/links?cohort=${encodeURIComponent(cohort)}&application=${encodeURIComponent(target.applicationId)}&from=notifications`}
                      className="underline text-green-800"
                    >
                      紐づけを解消する
                    </Link>
                  )}
                  {key === 'unknown' && target.notificationId && (
                    <span className="flex gap-1">
                      <button
                        type="button"
                        disabled={busyId === target.notificationId}
                        onClick={() => onResolve(target.notificationId!, 'success')}
                        className="px-2 py-0.5 rounded border border-gray-300 bg-white hover:bg-gray-50"
                      >
                        成功として記録
                      </button>
                      <button
                        type="button"
                        disabled={busyId === target.notificationId}
                        onClick={() => onResolve(target.notificationId!, 'failed')}
                        className="px-2 py-0.5 rounded border border-red-300 text-red-700 bg-white hover:bg-red-50"
                      >
                        失敗として記録
                      </button>
                    </span>
                  )}
                  {key !== 'unknown' && (
                    <button
                      type="button"
                      disabled={busyId === target.applicationId || !target.rev}
                      onClick={() => onAltContact(target)}
                      className="px-2 py-0.5 rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:text-gray-300"
                    >
                      代替連絡を記録
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

export function TemplatePicker({
  templates,
  value,
  onChange,
}: {
  templates: Array<{ id: string; name: string; messageType: string }>
  value: string | null
  onChange: (id: string) => void
}) {
  // 画像・カルーセル等は通知では扱わない。選ばせるとサーバーに 400 で弾かれ、
  // 「選べるのに送れない」だけの選択肢になる (判定の正はサーバー側)
  const selectable = templates.filter((template) =>
    SUPPORTED_TEMPLATE_TYPES.includes(template.messageType),
  )

  if (selectable.length === 0) {
    return (
      <p className="text-xs text-gray-500">
        通知に使えるテンプレート（テキスト / Flex）がありません。
        <Link href="/templates" className="ml-1 underline text-green-800">
          テンプレート管理
        </Link>
        で作成してください
      </p>
    )
  }
  return (
    <label className="block text-xs text-gray-600">
      テンプレート
      <select
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full min-h-[44px] border border-gray-300 rounded px-2 text-sm"
      >
        <option value="">選択してください</option>
        {selectable.map((template) => (
          <option key={template.id} value={template.id}>
            {template.name}（{template.messageType}）
          </option>
        ))}
      </select>
    </label>
  )
}

/**
 * 入金締切の入力 (決済 §7)。決済リンクを含む当選通知でだけ出す。
 *
 * **この 1 つの入力から決済行の期限と本文の日付の両方を導出する**。別々に持つと
 * 「本文には 8/26 と書いてあるのに決済は 8/20 で失効する」という食い違いが作れて
 * しまい、本文の日付は自由文なのでサーバー側では検出できない。
 */
export function PaymentDueAtInput({
  value,
  onChange,
}: {
  value: string
  onChange: (date: string) => void
}) {
  return (
    <label className="block text-xs text-gray-600">
      入金締切（必須）
      <input
        type="date"
        value={value}
        // 年の打ち間違えで過去日を入れると、発行した瞬間に失効した ¥98,000 の
        // リンクを当選者全員へ送ることになる。サーバも 400 で弾くが、入力段で
        // 気づけるほうがよい (P1-RT3)
        min={todayJstDate()}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full min-h-[44px] border border-gray-300 rounded px-2 text-sm"
      />
      <span className="mt-1 block text-[11px] text-gray-400">
        当日 23:59 まで支払えます。本文の「入金期限」の既定文面もこの日付から入ります
      </span>
    </label>
  )
}

export function VariableInputs({
  manualKeys,
  values,
  onChange,
}: {
  manualKeys: string[]
  values: Record<string, string>
  onChange: (key: string, value: string) => void
}) {
  if (manualKeys.length === 0) return null
  return (
    <div className="space-y-2">
      <p className="text-xs text-gray-500">
        差し込み変数の値（送信実行時に指定）。氏名・配席クラスは自動で入ります
      </p>
      {manualKeys.map((key) => (
        <label key={key} className="block text-xs text-gray-600">
          {VARIABLE_LABELS[key] ?? key}
          <input
            type="text"
            value={values[key] ?? ''}
            onChange={(e) => onChange(key, e.target.value)}
            className="mt-1 block w-full min-h-[44px] border border-gray-300 rounded px-2 text-sm"
          />
        </label>
      ))}
    </div>
  )
}
