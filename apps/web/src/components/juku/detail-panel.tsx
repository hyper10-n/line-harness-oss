'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  JukuApplicationDetail,
  JukuBoardApplication,
  JukuClassStat,
  JukuFriendCandidate,
  JukuRejectionReasonCode,
} from '@/lib/api'
import { api } from '@/lib/api'
import {
  SeatSelect,
  StatusBadge,
  StatusChangePopover,
  WaitlistRankCell,
  type StatusChangeRequest,
} from './cells'
import { DiagnosisCard } from './diagnosis-card'
import { diagnosisHeadline, splitDiagnosisHistory } from './diagnosis-logic'
import {
  DETAIL_SECTIONS,
  FLAG_LABELS,
  LONG_ANSWER_QUESTIONS,
  NOTIFICATION_RESULT_LABELS,
  NOTIFICATION_TYPE_SHORT,
  REJECTION_REASONS,
  REJECTION_REASON_LABELS,
  STATUS_LABELS,
  classCodeOf,
  formatAnswer,
  formatDateTime,
} from './constants'

const ACTIVITY_LABELS: Record<string, string> = {
  status: '状態変更',
  seat: '配席',
  rank: '補欠順位',
  memo: 'メモ',
  flag: '選考フラグ',
  link: '紐づけ',
  duplicate_clear: '重複扱いの解除',
  intake_retry: '受付処理の再実行',
  notification: '通知',
}

/**
 * 応募者詳細パネル (screens §2)。一覧の右にドッキングする非モーダル。
 * 選考操作は一覧行内と同一コンポーネントを共有し、パネル経由でガードを
 * 迂回できないようにする (§2-2)。
 */
export default function ApplicantDetailPanel({
  application,
  classes,
  maxRank,
  position,
  canManage,
  onClose,
  onPrev,
  onNext,
  onStatusChange,
  onSeatChange,
  onRankChange,
  onChanged,
}: {
  application: JukuBoardApplication
  classes: JukuClassStat[]
  maxRank: number
  position: { index: number; total: number }
  canManage: boolean
  onClose: () => void
  onPrev: () => void
  onNext: () => void
  onStatusChange: (
    application: JukuBoardApplication,
    request: StatusChangeRequest,
  ) => Promise<{ error: string | null }>
  onSeatChange: (application: JukuBoardApplication, classCode: string | null) => void
  onRankChange: (application: JukuBoardApplication, rank: number) => void
  onChanged: () => void
}) {
  const [detail, setDetail] = useState<JukuApplicationDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [note, setNote] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [paymentBusy, setPaymentBusy] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [candidateQuery, setCandidateQuery] = useState('')
  const [candidates, setCandidates] = useState<JukuFriendCandidate[]>([])
  // フラグは friend に付いて期をまたぐので、理由なしでは次の期に読み返せない
  const [flagDraft, setFlagDraft] = useState<'caution' | 'priority' | null>(null)
  const [flagReason, setFlagReason] = useState('')
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [linkingDiagnosisId, setLinkingDiagnosisId] = useState<string | null>(null)
  /** 候補検索の発行順。古い応答で新しい候補を上書きしないためのガード */
  const candidateSeq = useRef(0)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.juku.applications.get(application.id)
      if (res.success) {
        setDetail(res.data)
        setNote(res.data.application?.note ?? '')
      }
    } catch {
      setError('詳細を取得できませんでした')
    } finally {
      setLoading(false)
    }
  }, [application.id])

  useEffect(() => {
    let cancelled = false
    const openAndLoad = async () => {
      // GET /applications/:id は純読み取りになったので、開いた直後に §11-5 の
      // オンデマンド照会を明示的に叩いてから読む (以前は GET が副作用で照会していた)。
      // POST /diagnosis/sync は owner / admin 限定なので、失敗 (viewer/staff の 403・
      // ネットワーク) は握り潰す — トーストも error state も出さない。取り込みの完遂
      // 保証は 6h tick と C6a runner が持つ。照会後に読み直すので、取り込めた受診は
      // この表示に反映される (順序は原状 = GET が同期していた頃と同じ)
      if (canManage) {
        try {
          await api.juku.syncDiagnosis({ applicationId: application.id })
        } catch {
          // 握り潰す。表示は下の load が担う
        }
        if (cancelled) return
      }
      await load()
    }
    void openAndLoad()
    return () => {
      cancelled = true
    }
  }, [application.id, canManage, load])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const answers = detail?.answers ?? {}
  const locked = application.duplicateKind !== null
  // 最新は superseded=false の 1 件。解除後は「過去受診だけが残る」状態になるので、
  // 配列の先頭を最新として描かない (降格済みの結果を現行として見せてしまう)
  const diagnosisHistory = splitDiagnosisHistory(detail?.diagnosis ?? [])

  /** 診断の紐づけ・解除 (screens §2-3・§5-2)。owner / admin のみ・履歴に残る */
  const linkDiagnosis = async (diagnosisId: string) => {
    setLinkingDiagnosisId(diagnosisId)
    setError(null)
    try {
      // パネルからの直接紐づけは「現在診断が無い」ときだけ出す (サーバーの
      // canLinkCandidateDirectly と同条件)。差し替えは §5 の警告フローで行う
      const res = await api.juku.diagnosis.link(diagnosisId, application.id, null)
      if (!res.success) setError(res.error)
      else {
        await load()
        onChanged()
      }
    } catch {
      setError('診断結果を紐づけできませんでした')
    } finally {
      setLinkingDiagnosisId(null)
    }
  }

  const unlinkDiagnosis = async (diagnosisId: string) => {
    if (!confirm('この診断結果の紐づけを解除します。結果は未突合に戻ります。よろしいですか？')) {
      return
    }
    setLinkingDiagnosisId(diagnosisId)
    setError(null)
    try {
      const res = await api.juku.diagnosis.unlink(diagnosisId)
      if (!res.success) setError(res.error)
      else {
        await load()
        onChanged()
      }
    } catch {
      setError('紐づけを解除できませんでした')
    } finally {
      setLinkingDiagnosisId(null)
    }
  }

  /**
   * 決済リンクの個別送信 (§12-1)。live 行が無ければサーバ側が発行まで担う。
   * push は取消できないので、送信済み・無効化中はサーバが 409 で弾く。
   */
  const sendPaymentLink = async () => {
    if (
      !confirm(
        application.payment
          ? '決済リンクを LINE で送信します。よろしいですか？'
          : '決済を発行して、決済リンクを LINE で送信します。よろしいですか？',
      )
    ) {
      return
    }
    setPaymentBusy(true)
    setPaymentError(null)
    try {
      const res = await api.juku.payments.sendLink(application.id)
      if (!res.success) {
        setPaymentError(res.error ?? '送信できませんでした')
        return
      }
      onChanged()
    } catch {
      setPaymentError('送信できませんでした')
    } finally {
      setPaymentBusy(false)
    }
  }

  /** 決済まわりの管理操作の共通形 (§12-3)。確認 → 実行 → 親の再取得 */
  const runPaymentOp = async (
    confirmMessage: string,
    op: () => Promise<{ success: boolean; error?: string }>,
  ) => {
    if (!confirm(confirmMessage)) return
    setPaymentBusy(true)
    setPaymentError(null)
    try {
      const res = await op()
      if (!res.success) {
        setPaymentError(res.error ?? '操作に失敗しました')
        return
      }
      onChanged()
    } catch {
      setPaymentError('操作に失敗しました')
    } finally {
      setPaymentBusy(false)
    }
  }

  /**
   * 期限延長 (§12-3)。**日付だけの入力はサーバ側で 23:59:59 JST に展開される** —
   * ここで時刻を足すと正規化が二重になるので素のまま送る
   */
  const extendDueAt = async () => {
    const input = prompt(
      '新しい支払期限を入力してください（例: 2026-08-28 または 2026-08-28T18:00）',
    )?.trim()
    if (!input) return
    await runPaymentOp(`支払期限を ${input} に延長します。既に送った URL はそのまま使えます。`, () =>
      api.juku.payments.extend(application.id, input),
    )
  }

  const setLinkRevoked = async (revoked: boolean) => {
    await runPaymentOp(
      revoked
        ? '決済リンクを無効化します。開いている決済画面も閉じられ、本人は支払えなくなります。'
        : '決済リンクを再有効化します。既に送った URL が再び使えるようになります。',
      () => api.juku.payments.setLinkRevoked(application.id, revoked),
    )
  }

  /** 漏洩対応。既送 URL が死ぬので、本人には新 URL を送り直す必要がある */
  const regenerateLink = async () => {
    await runPaymentOp(
      '決済リンクを再生成します。既に送った URL は使えなくなるので、この後あらためて送信してください。',
      () => api.juku.payments.regenerateLink(application.id),
    )
  }

  const cancelPayment = async () => {
    await runPaymentOp(
      'この決済を取り消します。開いている決済画面も閉じられます。取消後に再度請求する場合は、あらためて発行してください。',
      () => api.juku.payments.cancel(application.id),
    )
  }

  /** 受講資格の剥奪 (§10-2)。理由必須で、専用台帳に裁定として残る */
  const revokeEntitlement = async () => {
    const reason = prompt(
      '受講資格を失わせる理由を入力してください（裁定の記録として残ります）',
    )?.trim()
    if (!reason) return
    setPaymentBusy(true)
    setPaymentError(null)
    try {
      const res = await api.juku.applications.entitlementRevoke(application.id, {
        reason,
        expectedRev: application.rev,
      })
      if (!res.success) {
        setPaymentError(res.error ?? '記録できませんでした')
        if (res.code === 'conflict') onChanged()
        return
      }
      onChanged()
    } catch {
      setPaymentError('記録できませんでした')
    } finally {
      setPaymentBusy(false)
    }
  }

  const saveNote = async () => {
    setSavingNote(true)
    setError(null)
    const res = await api.juku.applications.patch(application.id, {
      expectedRev: application.rev,
      note,
    })
    setSavingNote(false)
    if (!res.success) {
      setError(res.error)
      // 競合ならサーバーが最新を返している。親を更新して rev を取り直す
      if (res.code === 'conflict') onChanged()
      return
    }
    onChanged()
  }

  /**
   * 結果不明の解消 (spec §7.5.2 ガード⑥)。messages_log は成功時しか書かれないので
   * 管理画面のトーク履歴では確認できない — 実配信の確認は OA Manager で行う。
   */
  const resolveNotification = async (notificationId: string, result: 'success' | 'failed') => {
    const message =
      result === 'failed'
        ? 'LINE Official Account Manager のトーク画面で「実際に配信されていない」ことを確認しましたか？ 確認せずに失敗として記録すると、個別連絡と重複して伝わることがあります。'
        : '送信できたものとして記録します。よろしいですか？'
    if (!confirm(message)) return
    setResolvingId(notificationId)
    setError(null)
    try {
      const res = await api.juku.notifications.resolve(notificationId, result)
      if (!res.success) setError(res.error)
      else {
        await load()
        onChanged()
      }
    } catch {
      setError('記録できませんでした')
    } finally {
      setResolvingId(null)
    }
  }

  const changeRejectionReason = async (reason: JukuRejectionReasonCode) => {
    setError(null)
    const res = await api.juku.applications.patch(application.id, {
      expectedRev: application.rev,
      rejectionReason: reason,
    })
    if (!res.success) {
      setError(res.error)
      if (res.code === 'conflict') onChanged()
      return
    }
    onChanged()
  }

  const searchCandidates = async (query: string) => {
    setCandidateQuery(query)
    if (!query.trim()) {
      candidateSeq.current += 1
      setCandidates([])
      return
    }
    // 発行順を進めて自分の番号を控える。遅れて返った古いクエリの結果が
    // 新しい入力の候補を上書きしないようにする (sidebar の未対応件数と同じ規則)
    const mySeq = ++candidateSeq.current
    try {
      const res = await api.juku.friendCandidates(application.id, query.trim())
      if (mySeq !== candidateSeq.current) return
      if (res.success) setCandidates(res.data.candidates)
    } catch {
      if (mySeq === candidateSeq.current) setCandidates([])
    }
  }

  const runFriendAction = async (
    fn: () => Promise<{ success: boolean; error?: string; warnings?: string[] }>,
  ) => {
    setError(null)
    const res = await fn()
    if (!res.success) {
      setError(res.error ?? '操作できませんでした')
      return
    }
    // 紐づけ解除は成功しても重複判定の再構成に失敗することがある。
    // 警告を握り潰すと、整合エラー一覧を見に行く理由が画面から消える
    if (res.warnings?.length) setError(res.warnings.join(' / '))
    setCandidates([])
    setCandidateQuery('')
    onChanged()
    void load()
  }

  const removeFlag = async (kind: 'caution' | 'priority') => {
    const friendId = application.friendId
    if (!friendId) return
    await runFriendAction(() => api.juku.flags.remove({ friendId, kind }))
  }

  const addFlag = async (kind: 'caution' | 'priority') => {
    const friendId = application.friendId
    const reason = flagReason.trim()
    if (!friendId || !reason) return
    await runFriendAction(() => api.juku.flags.add({ friendId, kind, reason }))
    setFlagDraft(null)
    setFlagReason('')
  }

  return (
    <aside className="w-[480px] shrink-0 border-l border-gray-200 bg-white flex flex-col h-[calc(100vh-2rem)] sticky top-4 overflow-hidden">
      {/* ヘッダー */}
      <div className="px-4 py-3 border-b border-gray-200">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-gray-900 truncate">
              {application.applicantName ?? '（氏名なし）'}
            </h2>
            <p className="text-xs text-gray-400 truncate">{application.furigana ?? ''}</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-lg leading-none">
            ×
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <StatusBadge status={application.status} />
          <span className="px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-600 border border-gray-200">
            第{application.round}次
          </span>
          {!application.friendId && (
            <span className="px-1.5 py-0.5 rounded text-[10px] bg-red-100 text-red-700 border border-red-200">
              ⚠ 未紐づけ
            </span>
          )}
          {application.isIndustryFlagged && (
            <span className="px-1.5 py-0.5 rounded text-[10px] bg-red-100 text-red-700 border border-red-200">
              同業
            </span>
          )}
          {application.duplicateKind && (
            <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-100 text-amber-800 border border-amber-200">
              重複({application.duplicateKind === 'old' ? '旧' : '新'})
            </span>
          )}
        </div>
        <div className="mt-2 flex items-center gap-3 text-xs text-gray-500">
          <button onClick={onPrev} className="hover:text-gray-900">
            ‹ 前へ
          </button>
          <span className="tabular-nums">
            {position.index + 1} / {position.total}
          </span>
          <button onClick={onNext} className="hover:text-gray-900">
            次へ ›
          </button>
        </div>
        {locked && canManage && (
          <button
            onClick={() => {
              // 解除すると以後この応募は重複判定の対象から外れる (再構成で
              // 拾い直されない)。取り消せない操作なので確認を挟む
              if (
                !window.confirm(
                  '重複扱いを解除すると、この応募は通常の選考対象になり、以後の重複判定からも外れます。実行しますか？（履歴に記録されます）',
                )
              ) {
                return
              }
              void runFriendAction(() =>
                api.juku.applications.clearDuplicate(application.id, {
                  expectedRev: application.rev,
                }),
              )
            }}
            className="mt-2 w-full px-2 py-1.5 text-xs rounded border border-amber-300 text-amber-800 bg-amber-50 hover:bg-amber-100"
          >
            重複扱いを解除する（履歴に記録されます）
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-5 text-sm">
        {loading && <p className="text-xs text-gray-400">読み込み中…</p>}

        {application.integrityError && (
          <div className="border border-red-200 bg-red-50 rounded p-2">
            <p className="text-xs font-medium text-red-800">受付処理の部分失敗</p>
            <pre className="mt-1 text-[10px] text-red-700 whitespace-pre-wrap break-all">
              {application.integrityError}
            </pre>
          </div>
        )}

        {/* 判断の要点 */}
        <section>
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">判断の要点</h3>
          <dl className="space-y-1">
            <Row label="ウェビナー" value={formatAnswer(answers.webinar_status)} />
            <Row label="入学予定" value={formatAnswer(answers.child_entry_year)} />
            <Row
              label="準備状況"
              value={[formatAnswer(answers.prep_status), answers.prep_status_note]
                .filter((v) => v && v !== '—')
                .join(' / ')}
            />
            <Row
              label="通塾"
              value={[formatAnswer(answers.juku_status), answers.juku_status_note]
                .filter((v) => v && v !== '—')
                .join(' / ')}
            />
            <Row
              label="希望"
              value={application.classChoices
                .map((c) => classCodeOf(c))
                .filter(Boolean)
                .join(' › ')}
            />
            <Row label="バスツアー" value={formatAnswer(answers.bus_tour)} />
            <Row label="補欠希望" value={formatAnswer(answers.waitlist_opt)} />
          </dl>
          {application.isIndustryFlagged && (
            <div className="mt-2 border border-red-200 bg-red-50 rounded p-2">
              <p className="text-xs font-medium text-red-800">
                ⚠ 同業申告あり: {formatAnswer(answers.industry_check)}
              </p>
              {answers.industry_detail ? (
                <p className="mt-1 text-[11px] text-red-700 whitespace-pre-wrap">
                  {formatAnswer(answers.industry_detail)}
                </p>
              ) : null}
            </div>
          )}
        </section>

        {/* 応募の言葉 */}
        <section>
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">応募の言葉</h3>
          <div className="space-y-3">
            {LONG_ANSWER_QUESTIONS.map((question) => (
              <div key={question.key}>
                <p className="text-[11px] font-medium text-gray-600">{question.label}</p>
                <p className="mt-0.5 text-[13px] text-gray-800 whitespace-pre-wrap leading-relaxed">
                  {formatAnswer(answers[question.key])}
                </p>
              </div>
            ))}
            {answers.free_note ? (
              <div>
                <p className="text-[11px] font-medium text-gray-600">運営に伝えておきたいこと</p>
                <p className="mt-0.5 text-[13px] text-gray-800 whitespace-pre-wrap leading-relaxed">
                  {formatAnswer(answers.free_note)}
                </p>
              </div>
            ) : null}
          </div>
        </section>

        {/* 学校フィット診断 (screens §2-3)。取り込み経路が未開通の間は全員「未」 */}
        <section>
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">学校フィット診断</h3>
          {diagnosisHistory.current ? (
            <DiagnosisCard
              result={diagnosisHistory.current}
              pastResults={diagnosisHistory.past}
              canUnlink={canManage}
              busy={linkingDiagnosisId !== null}
              onUnlink={() => void unlinkDiagnosis(diagnosisHistory.current!.id)}
            />
          ) : (
            <div className="space-y-1.5">
              <p className="text-xs text-gray-400">
                {diagnosisHistory.past.length > 0
                  ? `現在紐づいている診断はありません（過去受診 ${diagnosisHistory.past.length} 件）`
                  : 'まだ診断を受けていません'}
              </p>
              {diagnosisHistory.past.map((past) => (
                <p key={past.id} className="text-[10px] text-gray-400">
                  過去受診 {formatDateTime(past.takenAt)}
                </p>
              ))}
            </div>
          )}

          {/* 未突合の候補 (screens §2-3)。直接紐づけは候補 1 件 かつ 有効応募 1 件のときだけ */}
          {detail && detail.diagnosisCandidates.length > 0 && (
            <div className="mt-1.5 border border-amber-200 bg-amber-50 rounded p-2 space-y-1">
              <p className="text-[11px] text-amber-800">
                この方の診断結果かもしれない結果が {detail.diagnosisCandidates.length} 件あります
              </p>
              {detail.diagnosisCandidates.map((candidate) => (
                <div key={candidate.id} className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-gray-700 truncate">
                    {diagnosisHeadline(candidate.payload) ?? '診断結果'}
                    　{formatDateTime(candidate.takenAt)}
                  </span>
                  {canManage && detail.canLinkCandidateDirectly && (
                    <button
                      type="button"
                      disabled={linkingDiagnosisId !== null}
                      onClick={() => void linkDiagnosis(candidate.id)}
                      className="shrink-0 px-2 py-1 rounded text-[11px] font-medium text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                    >
                      この結果を紐づける
                    </button>
                  )}
                </div>
              ))}
              {canManage && !detail.canLinkCandidateDirectly && (
                <a
                  href={`/juku/links?cohort=${encodeURIComponent(application.cohort)}&application=${encodeURIComponent(application.id)}&tab=diagnosis`}
                  className="text-[11px] underline text-green-800"
                >
                  紐づけ画面で確認する
                </a>
              )}
            </div>
          )}
        </section>

        {/* 整理したいテーマ */}
        {Array.isArray(answers.themes) && answers.themes.length > 0 && (
          <section>
            <h3 className="text-xs font-bold text-gray-500 mb-1.5">整理したいテーマ</h3>
            <div className="flex flex-wrap gap-1">
              {(answers.themes as string[]).map((theme) => (
                <span
                  key={theme}
                  className="px-2 py-0.5 rounded-full text-[11px] bg-gray-100 text-gray-700"
                >
                  {theme}
                </span>
              ))}
            </div>
            {answers.themes_note ? (
              <p className="mt-1 text-[11px] text-gray-500">{formatAnswer(answers.themes_note)}</p>
            ) : null}
          </section>
        )}

        {DETAIL_SECTIONS.map((section) => (
          <details key={section.title} className="border-t border-gray-100 pt-2">
            <summary className="text-xs font-bold text-gray-500 cursor-pointer">
              {section.title}
            </summary>
            <dl className="mt-1.5 space-y-1">
              {section.keys.map((item) => (
                <Row key={item.key} label={item.label} value={formatAnswer(answers[item.key])} />
              ))}
            </dl>
          </details>
        ))}

        {/* 紐づけ (UC5 タブ 1) */}
        {canManage && (
          <section className="border-t border-gray-100 pt-3">
            <h3 className="text-xs font-bold text-gray-500 mb-1.5">友だちの紐づけ</h3>
            {application.friendId ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-gray-700 truncate">
                  {application.friendDisplayName ?? application.friendId}
                </span>
                <button
                  onClick={() =>
                    runFriendAction(() =>
                      api.juku.applications.unlinkFriend(application.id, {
                        expectedRev: application.rev,
                      }),
                    )
                  }
                  className="text-xs px-2 py-1 rounded border border-gray-300 text-gray-600 hover:bg-gray-50 shrink-0"
                >
                  紐づけを解除
                </button>
              </div>
            ) : (
              <div>
                <input
                  type="search"
                  value={candidateQuery}
                  onChange={(e) => void searchCandidates(e.target.value)}
                  placeholder="氏名・かなで友だちを検索"
                  className="w-full text-xs border border-gray-300 rounded px-2 py-1.5"
                />
                <div className="mt-1 space-y-1">
                  {candidates.map((candidate) => (
                    <button
                      key={candidate.id}
                      onClick={() =>
                        runFriendAction(() =>
                          api.juku.applications.linkFriend(application.id, {
                            friendId: candidate.id,
                            expectedRev: application.rev,
                          }),
                        )
                      }
                      className="w-full text-left text-xs px-2 py-1.5 rounded border border-gray-200 hover:bg-gray-50"
                    >
                      {candidate.displayName ?? candidate.lineUserId}
                      {!candidate.isFollowing && (
                        <span className="ml-1 text-[10px] text-red-600">ブロック中</span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {/* 通知記録。結果不明の解消はここと通知画面の 2 か所からできる (screens §4-5) */}
        <section className="border-t border-gray-100 pt-3">
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">通知記録</h3>
          {detail && detail.notifications.length === 0 ? (
            <p className="text-xs text-gray-400">まだ通知は送信されていません</p>
          ) : (
            <ul className="space-y-1.5">
              {detail?.notifications.map((notification) => (
                <li key={notification.id} className="text-xs text-gray-700">
                  <span className="font-medium">
                    {NOTIFICATION_TYPE_SHORT[notification.type] ?? notification.type}
                  </span>{' '}
                  — {NOTIFICATION_RESULT_LABELS[notification.result] ?? notification.result}（
                  {formatDateTime(notification.altContactAt ?? notification.createdAt)}）
                  {notification.failureReason && (
                    <span className="text-red-600 ml-1">{notification.failureReason}</span>
                  )}
                  {canManage &&
                    (notification.result === 'unknown' || notification.result === 'sending') && (
                      <span className="flex gap-1 mt-0.5">
                        <button
                          disabled={resolvingId === notification.id}
                          onClick={() => void resolveNotification(notification.id, 'success')}
                          className="px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50"
                        >
                          成功として記録
                        </button>
                        <button
                          disabled={resolvingId === notification.id}
                          onClick={() => void resolveNotification(notification.id, 'failed')}
                          className="px-2 py-0.5 rounded border border-red-300 text-red-700 hover:bg-red-50"
                        >
                          失敗として記録
                        </button>
                      </span>
                    )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 選考メモ */}
        {/* 決済 (§12-1)。発行と個別送信はどちらも応募 id 起点で、live 行が無ければ
            個別送信が発行まで担う。リンク無効化中は送信させない */}
        <section className="border-t border-gray-100 pt-3">
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">決済</h3>
          {application.payment ? (
            <div className="text-xs text-gray-700">
              <p>
                {application.payment.status === 'paid' ? '入金済み' : '未入金'}
                <span className="ml-2 text-[11px] text-gray-500">
                  {application.payment.status === 'paid'
                    ? formatDateTime(application.payment.paidAt)
                    : `期限 ${formatDateTime(application.payment.dueAt)}`}
                </span>
              </p>
              {application.payment.linkRevoked && (
                <p className="text-[11px] text-red-700">
                  決済リンクは無効化されています。送信するには再有効化が要ります
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-gray-400">まだ発行されていません</p>
          )}
          {application.unpaidConfirmWarning && (
            <p className="mt-1 text-[11px] text-amber-700">
              ⚠ 入金が確認できないまま受講確定になっています。手動で確定した場合は意図どおりか確認してください
            </p>
          )}
          {application.entitlementAdjudicationPending && (
            <p className="mt-1 text-[11px] text-amber-700">
              受講確定の経験がありますが、現在は確定状態ではありません。受講資格を残すか失わせるかの裁定が必要です（裁定するまで診断の完全版は開いたままです）
            </p>
          )}
          {canManage && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              <button
                disabled={paymentBusy || locked}
                onClick={() => void sendPaymentLink()}
                className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
              >
                {application.payment ? '決済リンクを送信' : '発行して送信'}
              </button>
              {/* §12-3 の管理操作。延長は期限だけ、無効化・取消は生きた決済
                  セッションも閉じる (閉じられなければ操作全体が失敗する) */}
              {application.payment?.status === 'pending' && (
                <>
                  <button
                    disabled={paymentBusy || locked}
                    onClick={() => void extendDueAt()}
                    className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                  >
                    期限を延長
                  </button>
                  <button
                    disabled={paymentBusy || locked}
                    onClick={() => void setLinkRevoked(!application.payment!.linkRevoked)}
                    className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                  >
                    {application.payment.linkRevoked ? 'リンクを再有効化' : 'リンクを無効化'}
                  </button>
                  <button
                    disabled={paymentBusy || locked}
                    onClick={() => void regenerateLink()}
                    className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                  >
                    リンクを再生成
                  </button>
                  <button
                    disabled={paymentBusy || locked}
                    onClick={() => void cancelPayment()}
                    className="px-3 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50 disabled:text-gray-300"
                  >
                    決済を取り消す
                  </button>
                </>
              )}
              {application.entitlementAdjudicationPending && (
                <button
                  disabled={paymentBusy || locked}
                  onClick={() => void revokeEntitlement()}
                  className="px-3 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50 disabled:text-gray-300"
                >
                  受講資格を失わせる
                </button>
              )}
            </div>
          )}
          {paymentError && <p className="mt-1 text-[11px] text-red-700">{paymentError}</p>}
        </section>

        <section className="border-t border-gray-100 pt-3">
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">選考メモ</h3>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            disabled={locked}
            className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 disabled:bg-gray-100"
          />
          <button
            onClick={saveNote}
            disabled={savingNote || locked}
            className="mt-1 px-3 py-1 text-xs font-medium rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
          >
            {savingNote ? '保存中…' : '保存'}
          </button>
        </section>

        {/* 履歴 */}
        <section className="border-t border-gray-100 pt-3">
          <h3 className="text-xs font-bold text-gray-500 mb-1.5">履歴</h3>
          <ul className="space-y-1.5">
            {detail?.activityLog.map((entry) => (
              <li key={entry.id} className="text-[11px] text-gray-600">
                <span className="text-gray-400">{formatDateTime(entry.createdAt)}</span>{' '}
                <span className="text-gray-500">{entry.actorName ?? 'system'}</span>{' '}
                {ACTIVITY_LABELS[entry.kind] ?? entry.kind}
                {entry.reason && <span className="text-gray-500">「{entry.reason}」</span>}
              </li>
            ))}
            <li className="text-[11px] text-gray-400">
              {formatDateTime(application.submittedAt)} — 応募を受け付け
            </li>
          </ul>
        </section>
      </div>

      {/* 選考操作バー (sticky bottom) */}
      <div className="border-t border-gray-200 px-4 py-3 bg-gray-50 space-y-2">
        {error && <p className="text-xs text-red-600">{error}</p>}
        <div className="flex items-center gap-2">
          <div className="relative">
            <button
              disabled={locked}
              onClick={() => setPopoverOpen(!popoverOpen)}
              className="px-2 py-1.5 text-xs rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50"
            >
              {STATUS_LABELS[application.status]} ▾
            </button>
            {popoverOpen && (
              <StatusChangePopover
                application={application}
                classes={classes}
                canAdminOverride={canManage}
                onClose={() => setPopoverOpen(false)}
                onSubmit={(request) => onStatusChange(application, request)}
              />
            )}
          </div>
          <div className="flex-1 min-w-0">
            <SeatSelect
              application={application}
              classes={classes}
              disabled={locked}
              onChange={(code) => onSeatChange(application, code)}
            />
          </div>
          <WaitlistRankCell
            application={application}
            maxRank={maxRank}
            disabled={locked}
            onChange={(rank) => onRankChange(application, rank)}
          />
        </div>

        {application.status === 'rejected' && (
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-500">落選理由</span>
            <select
              value={application.rejectionReason ?? 'slot'}
              disabled={locked}
              onChange={(e) => void changeRejectionReason(e.target.value as JukuRejectionReasonCode)}
              className="text-xs border border-gray-300 rounded px-1.5 py-1 bg-white"
            >
              {REJECTION_REASONS.map((code) => (
                <option key={code} value={code}>
                  {REJECTION_REASON_LABELS[code]}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex items-center gap-1.5">
          {(['caution', 'priority'] as const).map((kind) => {
            const active = application.selectionFlags.includes(kind)
            return (
              <button
                key={kind}
                disabled={!application.friendId || locked}
                title={
                  application.friendId
                    ? undefined
                    : '紐づけ後に付与できます（保存先の友だちがありません）'
                }
                onClick={() => {
                  if (active) {
                    void removeFlag(kind)
                    return
                  }
                  setFlagDraft(flagDraft === kind ? null : kind)
                  setFlagReason('')
                }}
                className={`px-2 py-1 text-[11px] rounded-full border transition-colors disabled:opacity-40 ${
                  active
                    ? 'bg-red-600 text-white border-red-600'
                    : flagDraft === kind
                      ? 'bg-gray-200 text-gray-800 border-gray-400'
                      : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-100'
                }`}
              >
                {FLAG_LABELS[kind]}
              </button>
            )
          })}
        </div>

        {flagDraft && (
          <div className="flex items-center gap-1.5">
            <input
              autoFocus
              value={flagReason}
              onChange={(e) => setFlagReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addFlag(flagDraft)
                if (e.key === 'Escape') setFlagDraft(null)
              }}
              placeholder={`${FLAG_LABELS[flagDraft]}の理由（必須）`}
              className="flex-1 text-xs border border-gray-300 rounded px-2 py-1"
            />
            <button
              disabled={!flagReason.trim()}
              onClick={() => void addFlag(flagDraft)}
              className="px-2 py-1 text-[11px] rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
            >
              付与
            </button>
            <button
              onClick={() => setFlagDraft(null)}
              className="px-2 py-1 text-[11px] text-gray-500 hover:text-gray-800"
            >
              取消
            </button>
          </div>
        )}
      </div>
    </aside>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2 text-[13px]">
      <dt className="w-20 shrink-0 text-gray-500 text-xs pt-0.5">{label}</dt>
      <dd className="flex-1 text-gray-800 line-clamp-2 hover:line-clamp-none whitespace-pre-wrap">
        {value || '—'}
      </dd>
    </div>
  )
}
