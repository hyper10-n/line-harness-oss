'use client'

import { useCallback, useEffect, useState } from 'react'
import type { JukuIntegrityResponse } from '@/lib/api'
import { api } from '@/lib/api'
import { formatDateTime } from './constants'

/** 説明会 integrity の 4 事象 (Phase 1 §6-4 要件 G) */
const SEMINAR_EVENT_LABELS: Record<string, string> = {
  attended_regression: '参加実績が取り消されました',
  line_user_id_changed: 'LINE ユーザー ID が変わりました',
  tombstone: '申込が削除されました',
  cohort_moved: '期が変わりました',
}

/**
 * 整合エラー一覧 (screens §1-7 / §1-9)。
 * 応募レコードが作られなかった受付済み回答は一覧に行が無いので、ここでしか
 * 発見できない。再実行は owner / admin のみ。
 */
export default function IntegrityErrorList({
  cohort,
  canManage,
  onClose,
  onResolved,
}: {
  cohort: string
  canManage: boolean
  onClose: () => void
  onResolved: () => void
}) {
  const [data, setData] = useState<JukuIntegrityResponse | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await api.juku.integrity(cohort)
      if (res.success) setData(res.data)
    } catch {
      setError('整合エラーを取得できませんでした')
    }
  }, [cohort])

  useEffect(() => {
    void load()
  }, [load])

  const retry = async (formSubmissionId: string) => {
    if (!confirm('受付処理を再実行します。よろしいですか？')) return
    setBusyId(formSubmissionId)
    setError(null)
    try {
      const res = await api.juku.intake.retry(formSubmissionId)
      if (!res.success) setError(res.error ?? '再実行に失敗しました')
      else {
        await load()
        onResolved()
      }
    } catch {
      setError('再実行に失敗しました')
    } finally {
      setBusyId(null)
    }
  }

  const resolveConfirmation = async (
    applicationId: string,
    rev: string,
    result: 'sent' | 'failed',
  ) => {
    const message =
      result === 'failed'
        ? 'LINE Official Account Manager のトーク画面で「実際に配信されていない」ことを確認しましたか？ 確認せずに失敗として記録すると、再送で重複配信になります。'
        : '送信済みとして記録します。よろしいですか？'
    if (!confirm(message)) return
    setBusyId(applicationId)
    setError(null)
    try {
      const res = await api.juku.intake.confirmResolve({
        applicationId,
        result,
        expectedRev: rev,
      })
      if (!res.success) setError(res.error ?? '解消できませんでした')
      else {
        await load()
        onResolved()
      }
    } catch {
      setError('解消できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  /**
   * 説明会 integrity の「確認済み」マーク (§10)。`expectedError` に一覧の
   * `rawError` をそのまま渡す — 表示後に同期が追記していれば 409 になり、
   * 未確認のイベントを消さずに最新を出し直せる。
   */
  const resolveSeminar = async (id: string, rawError: string) => {
    if (
      !confirm(
        '内容を確認したものとして記録します。取り込んだデータとタグは変わりません（帰属の訂正を含む行は日次推移を作り直します）。',
      )
    ) {
      return
    }
    setBusyId(id)
    setError(null)
    try {
      const res = await api.juku.seminarIntegrity.resolve(id, rawError)
      if (!res.success) {
        setError(
          res.status === 409
            ? '表示後に新しい不整合が記録されました。内容を確認してから解消してください'
            : res.error,
        )
        // 409 でも最新を出し直す (差分を見せてから再操作させる)
        await load()
        return
      }
      await load()
      onResolved()
    } catch {
      setError('解消できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  /**
   * 決済 / 診断の整合操作 (§12-2)。解消はすべて一覧の `rawError` をそのまま
   * `expectedError` に渡す生文字列 CAS — 組み直すとキー順・空白差で必ず 409 になる。
   * 409 は「表示後に追記された」ので、最新を出し直してから再操作させる。
   */
  const runOp = async (
    id: string,
    op: () => Promise<{ success: boolean; error?: string; status?: number }>,
    confirmMessage: string,
  ) => {
    if (!confirm(confirmMessage)) return
    setBusyId(id)
    setError(null)
    try {
      const res = await op()
      if (!res.success) {
        setError(
          res.status === 409
            ? '表示後に状態が変わりました。内容を確認してから操作してください'
            : (res.error ?? '操作に失敗しました'),
        )
        await load()
        return
      }
      await load()
      onResolved()
    } catch {
      setError('操作に失敗しました')
    } finally {
      setBusyId(null)
    }
  }

  // 旧 worker が動いているローリングデプロイ中は seminar / payments / diagnosis が欠ける
  const seminar = data?.seminar ?? []
  const payments = data?.payments
  const diagnosis = data?.diagnosis
  const paymentsCount =
    (payments?.events.length ?? 0) +
    (payments?.integrity.length ?? 0) +
    (payments?.stalls.length ?? 0) +
    (payments?.notifications.length ?? 0)
  const diagnosisCount =
    (diagnosis?.results.length ?? 0) +
    (diagnosis?.intakeErrors.length ?? 0) +
    (diagnosis?.sendIssues.length ?? 0)
  const isEmpty =
    data !== null &&
    data.applications.length === 0 &&
    data.orphans.length === 0 &&
    seminar.length === 0 &&
    paymentsCount === 0 &&
    diagnosisCount === 0

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[80vh] flex flex-col">
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-base font-bold text-gray-900">整合エラー</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-lg">
            ×
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {error && <p className="text-xs text-red-600">{error}</p>}
          {!data && <p className="text-sm text-gray-400">読み込み中…</p>}
          {isEmpty && <p className="text-sm text-gray-500">整合エラーはありません</p>}

          {data && data.orphans.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                応募レコードが作られていない回答
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {data.orphans.map((orphan) => (
                  <li
                    key={orphan.formSubmissionId}
                    className="px-3 py-2 flex items-center justify-between gap-3 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="text-gray-800 truncate">
                        {orphan.applicantName ?? '（氏名なし）'}
                      </p>
                      <p className="text-[11px] text-gray-400">
                        {formatDateTime(orphan.createdAt)} / 応募作成が失敗
                      </p>
                    </div>
                    {canManage && (
                      <button
                        disabled={busyId === orphan.formSubmissionId}
                        onClick={() => void retry(orphan.formSubmissionId)}
                        className="shrink-0 px-3 py-1 text-xs font-medium rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                      >
                        再実行
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {data && data.applications.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">受付処理の部分失敗</h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {data.applications.map((row) => (
                  <li key={row.id} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          {row.applicantName ?? '（氏名なし）'}
                        </p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.createdAt)} / 受付確認: {row.confirmationStatus}
                        </p>
                        {row.integrityError && (
                          <pre className="mt-1 text-[10px] text-red-700 whitespace-pre-wrap break-all">
                            {row.integrityError}
                          </pre>
                        )}
                      </div>
                      {canManage && (
                        <div className="shrink-0 flex flex-col gap-1">
                          <button
                            disabled={busyId === row.formSubmissionId}
                            onClick={() => void retry(row.formSubmissionId)}
                            className="px-3 py-1 text-xs font-medium rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                          >
                            再実行
                          </button>
                          {row.confirmationStatus === 'sending' && (
                            <>
                              <button
                                disabled={busyId === row.id}
                                onClick={() =>
                                  void resolveConfirmation(row.id, row.rev, 'sent')
                                }
                                className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50"
                              >
                                送信済みとして記録
                              </button>
                              <button
                                disabled={busyId === row.id}
                                onClick={() =>
                                  void resolveConfirmation(row.id, row.rev, 'failed')
                                }
                                className="px-3 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50"
                              >
                                失敗として記録
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {seminar.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                説明会データの不整合（人の判断が必要）
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {seminar.map((row) => (
                  <li key={row.id} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          {row.sessionDate} / {row.lineUserId}
                          {row.cohort ? `（${row.cohort} 期）` : '（期未割り当て）'}
                        </p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.syncedAt)} / 取り込み ID {row.externalId}
                          {row.friendId === null && ' / 友だち未解決'}
                        </p>
                        <ul className="mt-1 space-y-0.5">
                          {row.events.map((event, index) => (
                            <li key={index} className="text-[11px] text-red-700">
                              {SEMINAR_EVENT_LABELS[event.type] ?? event.type}
                              <span className="ml-1 text-gray-500">
                                {JSON.stringify(event.detail)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      {canManage && (
                        <button
                          disabled={busyId === row.id}
                          onClick={() => void resolveSeminar(row.id, row.rawError)}
                          className="shrink-0 px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                        >
                          確認済みにする
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-[10px] text-gray-400 leading-relaxed">
                タグは自動では戻しません（経験の記録として残します）。日次推移は、帰属の訂正（LINE ユーザー ID の訂正・期の移動・申込の削除）を含む行だけ、確認済みにした時点で残っている記録から作り直します。参加実績の後退では日次は動きません。maginavi 側を直したうえで内容を確認し、ここで消してください。同期が新しい不整合を見つければ再度記録されます。
              </p>
            </section>
          )}

          {payments && payments.events.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                未処理の決済イベント（再試行が止まっています）
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {payments.events.map((row) => (
                  <li key={row.id} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">{row.type}</p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.processedAt)} / {row.attempts} 回失敗 /{' '}
                          {row.stripeEventId}
                        </p>
                        {row.lastError && (
                          <p className="text-[11px] text-red-700">{row.lastError}</p>
                        )}
                        {!row.reprocessable && (
                          <p className="text-[11px] text-amber-700">
                            作用が実行済みかどうか分からないイベントです。再処理すると二重に効く恐れがあるため、Stripe
                            ダッシュボードで入金を確認して手当てしてください。
                          </p>
                        )}
                      </div>
                      {canManage && row.reprocessable && (
                        <button
                          disabled={busyId === row.id}
                          onClick={() =>
                            void runOp(
                              row.id,
                              () => api.juku.integrityOps.reprocessEvent(row.id),
                              'このイベントをもう一度処理します。よろしいですか？',
                            )
                          }
                          className="shrink-0 px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                        >
                          再処理
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {payments && payments.integrity.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                決済の不整合（人の判断が必要）
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {payments.integrity.map((row) => (
                  <li key={row.id} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          {row.targetId} / {row.status} / {row.amount.toLocaleString()} 円
                        </p>
                        {/* 決済 integrity は複数事由を改行で併合する (P2-C3) ので改行を保つ */}
                        <p className="text-[11px] text-red-700 whitespace-pre-line">{row.rawError}</p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.updatedAt)}
                        </p>
                      </div>
                      {canManage && (
                        <button
                          disabled={busyId === row.id}
                          onClick={() =>
                            void runOp(
                              row.id,
                              () => api.juku.integrityOps.resolvePayment(row.id, row.rawError),
                              '内容を確認したものとして記録します。入金や返金の記録そのものは変わりません。',
                            )
                          }
                          className="shrink-0 px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                        >
                          解消済みにする
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {payments && payments.stalls.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                決済の滞留（処理が進んでいません）
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {payments.stalls.map((row) => {
                  const reasons = [
                    row.reasons.expiry && '期限を過ぎたのに未入金のままです',
                    row.reasons.effectsRunning && '入金後の処理が 10 分以上動いていません',
                    row.reasons.effectsFailed && '入金後の処理が自動再試行の上限に達しました',
                    row.reasons.held && '取消後の入金です。返金するか席を用意するか裁定が要ります',
                    row.reasons.autoWithdraw && '期限切れですが自動辞退が完了していません',
                    row.reasons.orphanTarget && '決済に対応する応募が見つかりません',
                    row.reasons.friendMismatch &&
                      '応募の友だちと決済の友だちが食い違っています（本人が支払画面を開けません）',
                  ].filter(Boolean) as string[]
                  return (
                    <li key={row.id} className="px-3 py-2 text-sm">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-gray-800 truncate">
                            {row.targetId} / {row.status}
                            {row.applicationStatus && `（応募 ${row.applicationStatus}）`}
                          </p>
                          <ul className="mt-0.5 space-y-0.5">
                            {reasons.map((reason) => (
                              <li key={reason} className="text-[11px] text-red-700">
                                {reason}
                              </li>
                            ))}
                          </ul>
                          {row.effectsError && (
                            <p className="text-[11px] text-gray-500">{row.effectsError}</p>
                          )}
                        </div>
                        {canManage && (
                          <div className="shrink-0 flex flex-col gap-1">
                            {/* 「再試行」と「effects 実行」は別の操作。held を再試行に
                                混ぜると裁定前に自動再開してしまう */}
                            {row.reasons.effectsFailed && (
                              <button
                                disabled={busyId === row.id}
                                onClick={() =>
                                  void runOp(
                                    row.id,
                                    () => api.juku.integrityOps.runEffects(row.id, 'failed'),
                                    '入金後の処理をもう一度試します。よろしいですか？',
                                  )
                                }
                                className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                              >
                                再試行
                              </button>
                            )}
                            {row.reasons.held && (
                              <button
                                disabled={busyId === row.id}
                                onClick={() =>
                                  void runOp(
                                    row.id,
                                    () => api.juku.integrityOps.runEffects(row.id, 'held'),
                                    '裁定の結果、この入金で受講を確定させます。受講確定・入金済みタグ・完了通知が実行されます。よろしいですか？',
                                  )
                                }
                                className="px-3 py-1 text-xs rounded border border-amber-300 text-amber-800 hover:bg-amber-50 disabled:text-gray-300"
                              >
                                受講確定として処理
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {payments && payments.notifications.length > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                決済通知の結果不明（届いたか確認が要ります）
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {payments.notifications.map((row) => (
                  <li key={row.id} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          {row.targetId} / {row.kind} / {row.result}
                        </p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.updatedAt)}
                        </p>
                        {row.failureReason && (
                          <p className="text-[11px] text-red-700">{row.failureReason}</p>
                        )}
                      </div>
                      {canManage && (
                        <div className="shrink-0 flex gap-1">
                          <button
                            disabled={busyId === row.id}
                            onClick={() =>
                              void runOp(
                                row.id,
                                () => api.juku.integrityOps.confirmNotification(row.id, 'success'),
                                '送信済みとして記録します。よろしいですか？',
                              )
                            }
                            className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                          >
                            成功として記録
                          </button>
                          <button
                            disabled={busyId === row.id}
                            onClick={() =>
                              void runOp(
                                row.id,
                                () => api.juku.integrityOps.confirmNotification(row.id, 'failed'),
                                'LINE Official Account Manager のトーク画面で「実際に配信されていない」ことを確認しましたか？ 確認せずに失敗として記録すると、再送で重複配信になります。',
                              )
                            }
                            className="px-3 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50 disabled:text-gray-300"
                          >
                            失敗として記録
                          </button>
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {diagnosis && diagnosisCount > 0 && (
            <section>
              <h3 className="text-xs font-bold text-gray-500 mb-1.5">
                診断結果の取り込み・送信の不整合
              </h3>
              <ul className="divide-y divide-gray-100 border border-gray-200 rounded">
                {/* 3 つの診断リストは同じ <ul> の兄弟なので、同一 juku_diagnosis_results.id を
                    そのまま key に使うと integrity と送信滞留を両方持つ受診で衝突し、片方が
                    描画されず busyId も両方無効化する。セクション prefix で分ける (P2) */}
                {diagnosis.results.map((row) => {
                  const busyKey = `diag-integrity-${row.id}`
                  return (
                  <li key={busyKey} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          受診 {row.externalId}
                          {row.envelopeApplicationId && ` / 応募 ${row.envelopeApplicationId}`}
                        </p>
                        <p className="text-[11px] text-red-700">{row.rawError}</p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.receivedAt)}
                        </p>
                      </div>
                      {canManage && (
                        <button
                          disabled={busyId === busyKey}
                          onClick={() =>
                            void runOp(
                              busyKey,
                              () => api.juku.integrityOps.resolveDiagnosis(row.id, row.rawError),
                              '内容を確認したものとして記録します。紐づけは自動では変わりません。',
                            )
                          }
                          className="shrink-0 px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                        >
                          解消済みにする
                        </button>
                      )}
                    </div>
                  </li>
                  )
                })}
                {diagnosis.intakeErrors.map((row) => {
                  const busyKey = `diag-intake-${row.id}`
                  return (
                  <li key={busyKey} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800">取り込めなかった受診データ</p>
                        <p className="text-[11px] text-red-700">{row.reason}</p>
                        <p className="text-[11px] text-gray-400">
                          {formatDateTime(row.receivedAt)}
                          {row.envelopeSummary && ` / ${row.envelopeSummary}`}
                        </p>
                      </div>
                      {canManage && (
                        <button
                          disabled={busyId === busyKey}
                          onClick={() =>
                            void runOp(
                              busyKey,
                              () => api.juku.integrityOps.resolveIntakeError(row.id),
                              '内容を確認したものとして記録します。よろしいですか？',
                            )
                          }
                          className="shrink-0 px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                        >
                          解消済みにする
                        </button>
                      )}
                    </div>
                  </li>
                  )
                })}
                {diagnosis.sendIssues.map((row) => {
                  const busyKey = `diag-send-${row.id}`
                  return (
                  <li key={busyKey} className="px-3 py-2 text-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-gray-800 truncate">
                          結果 URL の送信（受診 {row.externalId}）
                        </p>
                        <p className="text-[11px] text-red-700">
                          {row.kind === 'unknown'
                            ? '送信中のまま止まっています。届いたかどうか分かりません'
                            : `再送の上限に達しました（${row.attempts} 回）`}
                        </p>
                        {row.claimedAt && (
                          <p className="text-[11px] text-gray-400">
                            {formatDateTime(row.claimedAt)}
                          </p>
                        )}
                      </div>
                      {canManage && (
                        <div className="shrink-0 flex gap-1">
                          {/* 'unknown' は自動遷移させない。LINE push は取消できないので、
                              届いたかどうかは人がトーク画面で確認して確定する */}
                          {row.kind === 'unknown' ? (
                            <>
                              <button
                                disabled={busyId === busyKey}
                                onClick={() =>
                                  void runOp(
                                    busyKey,
                                    () =>
                                      api.juku.integrityOps.resultUrlSend(row.id, {
                                        action: 'confirm',
                                        result: 'sent',
                                      }),
                                    '送信済みとして記録します。よろしいですか？',
                                  )
                                }
                                className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                              >
                                送信済みにする
                              </button>
                              <button
                                disabled={busyId === busyKey}
                                onClick={() =>
                                  void runOp(
                                    busyKey,
                                    () =>
                                      api.juku.integrityOps.resultUrlSend(row.id, {
                                        action: 'confirm',
                                        result: 'failed',
                                      }),
                                    'トーク画面で「実際に届いていない」ことを確認しましたか？ 未確認のまま失敗にすると再送で重複します。',
                                  )
                                }
                                className="px-3 py-1 text-xs rounded border border-red-300 text-red-700 hover:bg-red-50 disabled:text-gray-300"
                              >
                                未送信にする
                              </button>
                            </>
                          ) : (
                            <button
                              disabled={busyId === busyKey}
                              onClick={() =>
                                void runOp(
                                  busyKey,
                                  () =>
                                    api.juku.integrityOps.resultUrlSend(row.id, { action: 'retry' }),
                                  '結果 URL の送信をもう一度試します。よろしいですか？',
                                )
                              }
                              className="px-3 py-1 text-xs rounded border border-gray-300 hover:bg-gray-50 disabled:text-gray-300"
                            >
                              再送する
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                  )
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
