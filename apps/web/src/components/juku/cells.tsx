'use client'

import { useEffect, useRef, useState } from 'react'
import type {
  JukuBoardApplication,
  JukuClassStat,
  JukuRejectionReasonCode,
  JukuStatus,
  JukuTransitionAction,
  JukuTransitionOptions,
} from '@/lib/api'
import { api } from '@/lib/api'
import {
  BUS_TOUR_SYMBOLS,
  NOTIFICATION_TYPE_SHORT,
  REJECTION_REASONS,
  REJECTION_REASON_LABELS,
  STATUS_BADGE_CLASS,
  STATUS_LABELS,
  STATUS_ORDER,
  STATUS_SHORT_LABELS,
  TRANSITION_LABELS,
  classCodeOf,
  formatDateTime,
} from './constants'

const SEATED: JukuStatus[] = ['accepted', 'promoted', 'confirmed']
const isSeated = (status: JukuStatus): boolean => SEATED.includes(status)

export function StatusBadge({ status }: { status: JukuStatus }) {
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap ${STATUS_BADGE_CLASS[status]}`}
    >
      {STATUS_SHORT_LABELS[status]}
    </span>
  )
}

export function FlagBadges({ application }: { application: JukuBoardApplication }) {
  const badges: Array<{ key: string; label: string; className: string; title?: string }> = []
  if (application.isIndustryFlagged) {
    badges.push({
      key: 'industry',
      label: '同業',
      className: 'bg-red-100 text-red-700 border-red-200',
      title: application.industryCheck ?? undefined,
    })
  }
  if (application.isWebinarUnwatched) {
    badges.push({
      key: 'unwatched',
      label: '未視聴',
      className: 'bg-amber-100 text-amber-800 border-amber-200',
    })
  }
  if (application.duplicateKind === 'old') {
    badges.push({
      key: 'dup-old',
      label: '重複(旧)',
      className: 'bg-gray-100 text-gray-500 border-gray-200',
    })
  } else if (application.duplicateKind === 'new') {
    badges.push({
      key: 'dup-new',
      label: '重複(新)',
      className: 'bg-amber-100 text-amber-800 border-amber-200',
    })
  }
  if (application.selectionFlags.includes('caution')) {
    badges.push({
      key: 'caution',
      label: '要注意',
      className: 'bg-red-100 text-red-700 border-red-200',
    })
  }
  if (application.integrityError || application.confirmationStatus === 'sending') {
    badges.push({
      key: 'integrity',
      label: '整合エラー',
      className: 'bg-red-600 text-white border-red-600',
    })
  }

  if (badges.length === 0) return <span className="text-gray-300">—</span>
  return (
    <div className="flex flex-wrap gap-0.5">
      {badges.map((badge) => (
        <span
          key={badge.key}
          title={badge.title}
          className={`inline-block px-1 py-0.5 rounded text-[10px] font-medium border ${badge.className}`}
        >
          {badge.label}
        </span>
      ))}
    </div>
  )
}

/**
 * 診断セル (screens §1-5)。`未突合` バッジは §5 タブ 2 を応募起点モードで開く。
 * staff にはバッジを出すがリンクにはしない (紐づけは owner / admin 限定)。
 * 上位校・fitLabel・fitScore はここに出さない (§0-F)。
 */
export function DiagnosisCell({
  application,
  canManage = false,
}: {
  application: JukuBoardApplication
  canManage?: boolean
}) {
  const diagnosis = application.diagnosis
  const unmatchedBadge =
    application.unmatchedCandidateCount > 0 ? (
      canManage ? (
        <a
          href={`/juku/links?cohort=${encodeURIComponent(application.cohort)}&application=${encodeURIComponent(application.id)}&tab=diagnosis`}
          onClick={(e) => e.stopPropagation()}
          className="inline-block px-1 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200"
        >
          未突合
        </a>
      ) : (
        <span className="inline-block px-1 py-0.5 rounded text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
          未突合
        </span>
      )
    ) : null

  if (!diagnosis) {
    return (
      <div className="text-xs leading-tight">
        <span className="text-gray-300">未</span>
        {unmatchedBadge && <div className="mt-0.5">{unmatchedBadge}</div>}
      </div>
    )
  }
  return (
    <div className="text-xs leading-tight">
      <div className="flex items-center gap-1">
        {diagnosis.hasQualityFlag && <span className="text-amber-600">⚠</span>}
        <span className="truncate text-gray-700">{diagnosis.typeName ?? '受診あり'}</span>
      </div>
      <div className="text-[10px] text-gray-400">
        {formatDateTime(diagnosis.takenAt)}
        {diagnosis.total > 1 && ` +${diagnosis.total - 1}`}
      </div>
      {unmatchedBadge && <div className="mt-0.5">{unmatchedBadge}</div>}
    </div>
  )
}

/**
 * 通知セル (screens §1-7)。結果不明 (unknown / 中断で残った sending) は「要確認」
 * として出す — 解消操作は詳細パネルの通知記録から行う (screens §4-5)。
 */
const NOTIFICATION_RESULT_MARK: Record<string, { mark: string; className: string }> = {
  success: { mark: '✓', className: 'text-green-700' },
  failed: { mark: '✕', className: 'text-red-600' },
  alt_contact: { mark: '代替', className: 'text-green-800' },
  unknown: { mark: '要確認', className: 'text-amber-600' },
  sending: { mark: '要確認', className: 'text-amber-600' },
}

/**
 * 繰り上げ当選の 48h 期限 (screens §1-7)。起算は通知の送信成功時または代替連絡の
 * 記録時なので、繰り上げ当選でも未送信の間は期限が無い =「通知待ち」。
 */
function PromotionDeadline({ deadline }: { deadline: string | null }) {
  if (!deadline) {
    return <span className="text-[10px] text-amber-700">通知待ち</span>
  }
  const remainingMs = new Date(deadline).getTime() - Date.now()
  if (Number.isNaN(remainingMs)) return null
  if (remainingMs <= 0) {
    return <span className="text-[10px] font-bold text-red-600">期限超過</span>
  }
  const hours = Math.floor(remainingMs / (60 * 60 * 1000))
  return (
    <span className={`text-[10px] ${hours < 24 ? 'text-amber-700 font-bold' : 'text-gray-500'}`}>
      残 {hours}h
    </span>
  )
}

export function NotificationCell({ application }: { application: JukuBoardApplication }) {
  const showsDeadline = application.status === 'promoted'
  if (application.notifications.length === 0) {
    return showsDeadline ? (
      <PromotionDeadline deadline={application.promotionDeadline} />
    ) : (
      <span className="text-gray-300 text-xs">—</span>
    )
  }
  return (
    <div className="space-y-0.5">
      {showsDeadline && <PromotionDeadline deadline={application.promotionDeadline} />}
      {application.notifications.map((notification) => {
        const mark = NOTIFICATION_RESULT_MARK[notification.result] ?? {
          mark: notification.result,
          className: 'text-gray-500',
        }
        return (
          <div key={notification.type} className="text-[10px] leading-tight">
            <span className="text-gray-400">
              {NOTIFICATION_TYPE_SHORT[notification.type] ?? notification.type}
            </span>{' '}
            <span className={mark.className}>{mark.mark}</span>{' '}
            {formatDateTime(notification.createdAt)}
          </div>
        )
      })}
    </div>
  )
}

export function BusTourCell({ value }: { value: string | null }) {
  const mapped = value ? BUS_TOUR_SYMBOLS[value] : undefined
  if (!mapped) return <span className="text-gray-300">—</span>
  return (
    <span title={value ?? undefined} className={`font-bold ${mapped.className}`}>
      {mapped.symbol}
    </span>
  )
}

export function WaitlistOptCell({ value }: { value: string | null }) {
  if (!value) return <span className="text-gray-300">—</span>
  return (
    <span
      title={value}
      className={value === '希望する' ? 'text-green-700 font-bold' : 'text-gray-400'}
    >
      {value === '希望する' ? '○' : '✕'}
    </span>
  )
}

// ─── 配席セレクタ (screens §1-6 C2) ──────────────────────────────────────────

/** `月曜12:00〜13:15` → `月12:00`。狭い配席列でも選択中の曜日時刻まで読めるようにする */
function shortWeekdayTime(weekdayTime: string): string {
  return weekdayTime.replace('曜', '').replace(/[〜~-].*$/, '')
}

export function SeatSelect({
  application,
  classes,
  disabled,
  onChange,
}: {
  application: JukuBoardApplication
  classes: JukuClassStat[]
  disabled?: boolean
  onChange: (classCode: string | null) => void
}) {
  const choiceRank = (code: string): number | null => {
    const index = application.classChoices.findIndex((choice) => classCodeOf(choice) === code)
    return index >= 0 ? index + 1 : null
  }
  const seated = isSeated(application.status)
  const currentRank = application.classCode ? choiceRank(application.classCode) : null
  const isOutOfChoice = Boolean(application.classCode) && currentRank === null
  const current = classes.find((cls) => cls.code === application.classCode) ?? null

  /** 列幅に収まる短縮ラベル。満席・超過は `4/4` `5/4超` で読み取れる */
  const shortLabel = (cls: JukuClassStat): string => {
    const rank = choiceRank(cls.code)
    const choice = rank ? ` ${['①', '②', '③'][rank - 1] ?? `(${rank})`}` : ''
    const over = cls.isOver ? '超' : ''
    return `${cls.code} ${shortWeekdayTime(cls.weekdayTime)} ${cls.filled}/${cls.capacity}${over}${choice}`
  }

  /** 短縮で落とした情報 (時刻の終わり・満席/超過の語・希望順) はツールチップで補う */
  const fullLabel = (cls: JukuClassStat): string => {
    const rank = choiceRank(cls.code)
    const fill = cls.isOver ? '（定員超過）' : cls.filled >= cls.capacity ? '（満席）' : ''
    const choice = rank ? `｜第${rank}希望` : '｜希望外'
    return `${cls.code}｜${cls.weekdayTime}｜${cls.filled}/${cls.capacity}${fill}${choice}`
  }

  return (
    <div className="space-y-0.5">
      <select
        value={application.classCode ?? ''}
        disabled={disabled}
        title={current ? fullLabel(current) : '未配席'}
        onChange={(e) => onChange(e.target.value || null)}
        className="w-full text-xs border border-gray-300 rounded px-1 py-1 bg-white disabled:bg-gray-100 disabled:text-gray-400"
      >
        {/* 当選系は配席の解除ができない。外すには先に状態を変える (spec §7.4.2) */}
        <option value="" disabled={seated}>
          未配席
        </option>
        {classes.map((cls) => (
          <option key={cls.code} value={cls.code} title={fullLabel(cls)}>
            {shortLabel(cls)}
          </option>
        ))}
      </select>
      {isOutOfChoice && (
        <span className="block text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1">
          希望外
        </span>
      )}
    </div>
  )
}

// ─── 補欠順位 (screens §1-6 A4) ──────────────────────────────────────────────

export function WaitlistRankCell({
  application,
  maxRank,
  disabled,
  onChange,
}: {
  application: JukuBoardApplication
  maxRank: number
  disabled?: boolean
  onChange: (rank: number) => void
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const rank = application.waitlistRank

  // 補欠状態の行だけが順位を持つ。繰り上げ当選は補欠リストを抜けている
  if (application.status !== 'waitlisted' || rank === null) {
    return <span className="text-gray-300">—</span>
  }

  const commit = (raw: string) => {
    setEditing(null)
    const next = Number(raw)
    if (!Number.isFinite(next) || next === rank) return
    onChange(Math.min(Math.max(1, Math.trunc(next)), maxRank))
  }

  return (
    <div className="flex items-center gap-0.5">
      {editing === null ? (
        <button
          onClick={() => setEditing(String(rank))}
          disabled={disabled}
          className="w-7 text-xs tabular-nums text-gray-800 hover:underline disabled:text-gray-400 disabled:no-underline"
        >
          {rank}
        </button>
      ) : (
        <input
          autoFocus
          type="number"
          value={editing}
          min={1}
          max={maxRank}
          onChange={(e) => setEditing(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit((e.target as HTMLInputElement).value)
            if (e.key === 'Escape') setEditing(null)
          }}
          className="w-10 text-xs border border-gray-300 rounded px-1 py-0.5"
        />
      )}
      <div className="flex flex-col">
        <button
          aria-label="順位を上げる"
          disabled={disabled || rank <= 1}
          onClick={() => onChange(rank - 1)}
          className="text-[9px] leading-none text-gray-500 hover:text-gray-900 disabled:text-gray-200"
        >
          ▲
        </button>
        <button
          aria-label="順位を下げる"
          disabled={disabled || rank >= maxRank}
          onClick={() => onChange(rank + 1)}
          className="text-[9px] leading-none text-gray-500 hover:text-gray-900 disabled:text-gray-200"
        >
          ▼
        </button>
      </div>
    </div>
  )
}

// ─── 状態変更ポップオーバー (screens §1-6 C1) ─────────────────────────────────

export interface StatusChangeRequest {
  action?: JukuTransitionAction
  adminTarget?: JukuStatus
  classCode?: string | null
  rejectionReason?: JukuRejectionReasonCode | null
  reason?: string | null
}

/**
 * 許可された遷移だけを描く。可否・必須入力の判定はサーバー
 * (GET /api/juku/transitions/:id) が正で、この UI はその結果を描画する。
 */
export function StatusChangePopover({
  application,
  classes,
  canAdminOverride,
  presetClassCode,
  blockedReason,
  onClose,
  onSubmit,
}: {
  application: JukuBoardApplication
  classes: JukuClassStat[]
  canAdminOverride: boolean
  presetClassCode?: string | null
  /**
   * 開いている間に前提が崩れたときの理由。空席モーダルから開いたポップオーバーは
   * 別の繰り上げでその席が埋まっても開いたままなので、確定を止める必要がある
   */
  blockedReason?: string | null
  onClose: () => void
  onSubmit: (request: StatusChangeRequest) => Promise<{ error: string | null }>
}) {
  const [options, setOptions] = useState<JukuTransitionOptions | null>(null)
  const [selected, setSelected] = useState<JukuTransitionAction | null>(null)
  const [adminTarget, setAdminTarget] = useState<JukuStatus | ''>('')
  const [classCode, setClassCode] = useState<string>(presetClassCode ?? '')
  const [rejectionReason, setRejectionReason] = useState<JukuRejectionReasonCode>('slot')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    api.juku.applications
      .transitions(application.id)
      .then((res) => {
        if (!cancelled && res.success) setOptions(res.data)
      })
      .catch(() => setError('操作できる状態を取得できませんでした'))
    return () => {
      cancelled = true
    }
  }, [application.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const selectedOption = options?.transitions.find((t) => t.action === selected) ?? null
  const target: JukuStatus | null = adminTarget || selectedOption?.to || null
  const needsSeat = target !== null && (target === 'accepted' || target === 'promoted')
  const needsRejectionReason = target === 'rejected'
  const notified = application.notifications.some((n) => n.result === 'success')

  const canSubmit =
    target !== null &&
    !blockedReason &&
    (!needsSeat || classCode !== '') &&
    (!adminTarget || reason.trim() !== '') &&
    !saving

  const submit = async () => {
    if (!canSubmit) return
    setSaving(true)
    setError(null)
    const result = await onSubmit({
      action: adminTarget ? undefined : (selected ?? undefined),
      adminTarget: adminTarget || undefined,
      classCode: needsSeat ? classCode : null,
      rejectionReason: needsRejectionReason ? rejectionReason : null,
      reason: reason.trim() || null,
    })
    setSaving(false)
    if (result.error) setError(result.error)
    else onClose()
  }

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        ref={ref}
        className="absolute z-50 mt-1 w-72 bg-white border border-gray-200 rounded-lg shadow-xl p-3 text-left"
      >
        <p className="text-[11px] text-gray-500 mb-2">
          現在: {STATUS_LABELS[application.status]}
        </p>

        {!options && <p className="text-xs text-gray-400">読み込み中…</p>}

        {options && options.transitions.length === 0 && (
          <p className="text-xs text-gray-500">この状態から進める操作はありません。</p>
        )}

        <div className="space-y-1">
          {options?.transitions.map((option) => (
            <button
              key={option.action}
              disabled={!option.allowed}
              title={option.blockedReason ?? undefined}
              onClick={() => {
                setSelected(option.action)
                setAdminTarget('')
              }}
              className={`w-full text-left px-2 py-1.5 rounded text-xs border transition-colors ${
                selected === option.action
                  ? 'border-[#06C755] bg-green-50 text-green-900'
                  : option.allowed
                    ? 'border-gray-200 hover:bg-gray-50 text-gray-700'
                    : 'border-gray-100 text-gray-300 cursor-not-allowed'
              }`}
            >
              {TRANSITION_LABELS[option.action]}
            </button>
          ))}
        </div>

        {needsSeat && (
          <div className="mt-2">
            <label className="block text-[11px] font-medium text-gray-600 mb-1">
              配席クラス（必須）
            </label>
            <select
              value={classCode}
              onChange={(e) => setClassCode(e.target.value)}
              className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
            >
              <option value="">選択してください</option>
              {classes.map((cls) => (
                <option key={cls.code} value={cls.code}>
                  {`${cls.code}  ${cls.weekdayTime}  ${cls.filled}/${cls.capacity}${cls.isOver ? ' 超過' : cls.filled >= cls.capacity ? ' 満席' : ''}`}
                </option>
              ))}
            </select>
          </div>
        )}

        {needsRejectionReason && (
          <div className="mt-2">
            <label className="block text-[11px] font-medium text-gray-600 mb-1">
              落選理由（必須）
            </label>
            <select
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value as JukuRejectionReasonCode)}
              className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
            >
              {REJECTION_REASONS.map((code) => (
                <option key={code} value={code}>
                  {REJECTION_REASON_LABELS[code]}
                </option>
              ))}
            </select>
          </div>
        )}

        {target === 'waitlisted' && (
          <p className="mt-2 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
            補欠順位: 末尾に追加されます（順位の調整は一覧の ▲▼ で行います）
          </p>
        )}

        {notified && target && (
          <p className="mt-2 text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
            この方には通知を送信済みです。状態を変更すると通知内容と食い違います。
          </p>
        )}

        {canAdminOverride && (
          <details className="mt-3 border-t border-gray-100 pt-2">
            <summary className="text-[11px] text-red-600 cursor-pointer">
              管理者操作: 他の状態に変更…
            </summary>
            <div className="mt-2 space-y-2 border border-red-200 rounded p-2 bg-red-50">
              <p className="text-[10px] text-red-700">
                遷移表を超えた変更です。理由の記入が必須で、履歴に残ります。
              </p>
              <select
                value={adminTarget}
                onChange={(e) => {
                  setAdminTarget(e.target.value as JukuStatus | '')
                  setSelected(null)
                }}
                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1 bg-white"
              >
                <option value="">選択してください</option>
                {STATUS_ORDER.filter((status) => status !== application.status).map((status) => (
                  <option key={status} value={status}>
                    {STATUS_LABELS[status]}
                  </option>
                ))}
              </select>
              {adminTarget === 'waitlisted' && application.waitlistOpt === '希望しない' && (
                <p className="text-[10px] text-red-800">
                  この方は補欠を希望しない回答です。本人の希望変更が確認できている場合のみ実行してください。
                </p>
              )}
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder="理由（必須）"
                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
              />
            </div>
          </details>
        )}

        {blockedReason && (
          <p className="mt-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
            {blockedReason}
          </p>
        )}

        {error && <p className="mt-2 text-[11px] text-red-600">{error}</p>}

        <div className="mt-3 flex justify-end gap-2">
          <button onClick={onClose} className="px-2 py-1 text-xs text-gray-500 hover:text-gray-800">
            キャンセル
          </button>
          <button
            onClick={submit}
            disabled={!canSubmit}
            className="px-3 py-1 text-xs font-medium rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
          >
            {saving ? '保存中…' : '確定'}
          </button>
        </div>
      </div>
    </>
  )
}

/**
 * 決済セル (§12-1)。live 行の状態・期限・入金日と、運営が気づくべき 2 つの
 * バッジを出す:
 *   - **未入金確定**: 手動 confirm の override 契約は許すが黙って通さない
 *   - **裁定待ち**: confirmed 経験あり・現在非 confirmed・未 revoke。entitlement は
 *     裁定まで `confirmed` を返し続けるので、気づく導線がここにしか無い
 */
export function PaymentCell({ application }: { application: JukuBoardApplication }) {
  const payment = application.payment
  const badges = (
    <>
      {application.unpaidConfirmWarning && (
        <div className="mt-0.5 text-[10px] text-amber-700">⚠ 未入金で確定</div>
      )}
      {application.entitlementAdjudicationPending && (
        <div className="mt-0.5 text-[10px] text-amber-700">裁定待ち</div>
      )}
    </>
  )

  if (!payment) {
    return (
      <div className="text-xs leading-tight">
        <span className="text-gray-300">未発行</span>
        {badges}
      </div>
    )
  }

  const paid = payment.status === 'paid'
  return (
    <div className="text-xs leading-tight">
      <div className="flex items-center gap-1">
        <span className={paid ? 'text-green-700' : 'text-gray-700'}>
          {paid ? '入金済み' : '未入金'}
        </span>
        {payment.linkRevoked && <span className="text-[10px] text-red-700">リンク無効</span>}
        {!payment.linkIssued && <span className="text-[10px] text-gray-400">リンク未発行</span>}
      </div>
      <div className="text-[10px] text-gray-400">
        {paid ? formatDateTime(payment.paidAt) : `期限 ${formatDateTime(payment.dueAt)}`}
      </div>
      {badges}
    </div>
  )
}
