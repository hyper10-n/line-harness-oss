'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import Header from '@/components/layout/header'
import FlexPreview from '@/components/flex-preview'
import {
  NotificationStepper,
  NotificationTypeCard,
  TargetList,
  TemplatePicker,
  VariableInputs,
  PaymentDueAtInput,
} from '@/components/juku/notification-steps'
import {
  ActiveRunPanel,
  NotificationConfirmDialog,
  NotificationTestSend,
  SendResultPanel,
} from '@/components/juku/notification-send'
import {
  NOTIFICATION_TYPE_LABELS,
  NOTIFICATION_TYPE_ORDER,
  PAYMENT_URL_PLACEHOLDER,
  findTypeSummary,
  formatDeadlineText,
  isTestPassed,
  manualVariableKeys,
  renderPreview,
  stepGates,
  usesPaymentUrl,
  type WizardStep,
} from '@/components/juku/notification-logic'
import { api } from '@/lib/api'
import type {
  JukuNotificationSendResult,
  JukuNotificationSummary,
  JukuNotificationTarget,
  JukuNotificationTestResult,
  JukuNotificationType,
} from '@/lib/api'

type Template = { id: string; name: string; messageType: string; messageContent: string }

export default function JukuNotificationsPage() {
  const [role, setRole] = useState<string | null>(null)
  const [cohort, setCohort] = useState<string | null>(null)
  const [summary, setSummary] = useState<JukuNotificationSummary | null>(null)
  const [templates, setTemplates] = useState<Template[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [step, setStep] = useState<WizardStep>(1)
  const [round, setRound] = useState<number | null>(null)
  const [selectedType, setSelectedType] = useState<JukuNotificationType | null>(null)
  const [templateId, setTemplateId] = useState<string | null>(null)
  const [variables, setVariables] = useState<Record<string, string>>({})
  /** 入金締切 (`YYYY-MM-DD`)。決済リンク付きの当選通知でだけ使う (決済 §7) */
  const [paymentDueAt, setPaymentDueAt] = useState('')

  const [testResult, setTestResult] = useState<(JukuNotificationTestResult & { at: string }) | null>(null)
  const [testing, setTesting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendResult, setSendResult] = useState<JukuNotificationSendResult | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    setRole(localStorage.getItem('lh_staff_role'))
    const fromUrl = new URLSearchParams(window.location.search).get('cohort')
    if (fromUrl) setCohort(fromUrl)
  }, [])

  // 期の解決は classes API に任せる (サーバー既定 = 最新の期)。summary は期が
  // 必須なので、先にここで確定させないと画面を開けない
  useEffect(() => {
    if (cohort) return
    void api.juku
      .classes()
      .then((res) => {
        if (res.success && res.data.cohort) setCohort(res.data.cohort)
        else setError('募集ラウンドの設定がありません')
      })
      .catch(() => setError('期を取得できませんでした'))
  }, [cohort])

  useEffect(() => {
    void api.templates
      .list()
      .then((res) => {
        if (res.success) setTemplates(res.data as Template[])
      })
      .catch(() => undefined)
  }, [])

  /** 取得の発行順。ラウンドを続けて切り替えたとき、古い応答で新しい件数を上書きしない */
  const summarySeq = useRef(0)

  const load = useCallback(async () => {
    if (!cohort) return
    const seq = ++summarySeq.current
    setLoading(true)
    try {
      const res = await api.juku.notifications.summary(cohort, round ?? undefined)
      if (seq !== summarySeq.current) return
      if (res.success) {
        setSummary(res.data)
        setRound((current) => current ?? res.data.round)
      } else {
        setError(res.error ?? '読み込みに失敗しました')
      }
    } catch {
      if (seq === summarySeq.current) setError('読み込みに失敗しました')
    } finally {
      if (seq === summarySeq.current) setLoading(false)
    }
  }, [cohort, round])

  useEffect(() => {
    void load()
  }, [load])

  const typeSummary = findTypeSummary(summary, selectedType)
  const template = templates.find((t) => t.id === templateId) ?? null
  const manualKeys = useMemo(
    () => (template ? manualVariableKeys(template.messageContent) : []),
    [template],
  )
  // 決済リンク付きの当選通知だけが入金締切を要求する (決済 §7)
  const needsPaymentDueAt =
    selectedType === 'accepted' && Boolean(template && usesPaymentUrl(template.messageContent))

  const gates = stepGates({
    summary: typeSummary,
    templateContent: template?.messageContent ?? null,
    variables,
    testPassed: Boolean(testResult?.testPassed),
    paymentDueAt: needsPaymentDueAt ? paymentDueAt : null,
  })

  /** テスト済みの前提が変わったらゲートを閉じ直す (サーバーの 3 hash と同じ判断) */
  const invalidateTest = () => {
    setTestResult(null)
    setSendResult(null)
  }

  const previewTarget = typeSummary?.sendable[0] ?? null
  const previewClass = summary?.classes.find((c) => c.code === previewTarget?.classCode)
  const preview = template
    ? renderPreview(template.messageType, template.messageContent, {
        name: previewTarget?.applicantName ?? '山田 花子',
        class: previewTarget?.classCode ?? '',
        classTime: previewClass?.weekdayTime ?? '',
        classSchedule: previewClass?.schedule ?? '',
        // 実 URL は送信時に宛先ごとに発行される。テスト送信で実際に届く文字列と
        // 同じものを見せる (worker の PAYMENT_URL_PLACEHOLDER と同一)
        payment_url: PAYMENT_URL_PLACEHOLDER,
        ...variables,
      })
    : null

  const runTest = async () => {
    if (!cohort || !selectedType || !templateId || round === null) return
    setTesting(true)
    setError(null)
    try {
      const res = await api.juku.notifications.test({
        cohort,
        round,
        type: selectedType,
        templateId,
        variables,
        ...(needsPaymentDueAt ? { paymentDueAt } : {}),
      })
      if (!res.success) setError(res.error)
      else {
        // ゲートの判定は宛先別の内訳から自分で出す (screens §4-4 ガード③)。
        // 応答の真偽値ひとつに乗ると、1 件も届いていないテストで ⑤ が開く
        const passed = isTestPassed(res.data)
        setTestResult({
          ...res.data,
          testPassed: passed,
          at: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }),
        })
        if (passed) {
          // テストの前後で対象が動いていることがある。⑤ に出す人数は
          // サーバーがゲートに使った現在値と同じものにする
          await load()
          setStep(5)
        }
      }
    } catch {
      setError('テスト送信に失敗しました')
    } finally {
      setTesting(false)
    }
  }

  const runSend = async () => {
    if (!cohort || !selectedType || !templateId || round === null) return
    setSending(true)
    setError(null)
    try {
      const res = await api.juku.notifications.send({
        cohort,
        round,
        type: selectedType,
        templateId,
        variables,
        ...(needsPaymentDueAt ? { paymentDueAt } : {}),
      })
      if (!res.success) {
        setError(res.error)
        // テストゲート・定員超過・未解消 run のいずれも ② に戻して解消させる
        invalidateTest()
        setStep(2)
      } else {
        setSendResult(res.data)
        setTestResult(null)
      }
      await load()
    } catch {
      setError('送信に失敗しました')
    } finally {
      setSending(false)
      setConfirming(false)
    }
  }

  const resolveNotification = async (notificationId: string, result: 'success' | 'failed') => {
    const message =
      result === 'failed'
        ? 'LINE Official Account Manager のトーク画面で「実際に配信されていない」ことを確認しましたか？ 確認せずに失敗として記録すると、個別連絡と重複して伝わることがあります。'
        : '送信できたものとして記録します。よろしいですか？'
    if (!confirm(message)) return
    setBusyId(notificationId)
    setError(null)
    try {
      const res = await api.juku.notifications.resolve(notificationId, result)
      if (!res.success) setError(res.error)
      else {
        setSendResult(null)
        // 消化済みの人数が動く = targets_hash が変わる。サーバーのゲートが
        // 「テストからやり直し」を返す状態なので、画面のテスト済みも落とす
        invalidateTest()
        await load()
      }
    } catch {
      setError('記録できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  const recordAltContact = async (target: { applicationId: string; rev: string | null }) => {
    if (!selectedType || !target.rev) return
    if (!confirm('電話・メールで伝えたものとして記録します。この種別は消化済みになります。')) return
    setBusyId(target.applicationId)
    setError(null)
    try {
      const res = await api.juku.applications.altContact(target.applicationId, {
        type: selectedType,
        expectedRev: target.rev,
      })
      if (!res.success) setError(res.error)
      else {
        // 記録した相手は「送信済み」側に移るので対象集合が変わる
        invalidateTest()
        await load()
      }
    } catch {
      setError('記録できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  const closeRun = async (runId: string) => {
    if (!confirm('この実行を終了します。未着手の相手は次回の送信対象に戻ります。')) return
    setBusyId(runId)
    try {
      const res = await api.juku.notifications.closeRun(runId)
      if (!res.success) setError(res.error)
      else {
        invalidateTest()
        await load()
      }
    } catch {
      setError('終了できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  if (role === 'staff') {
    return (
      <div>
        <Header title="当落通知を送る" />
        <div className="p-6">
          <p className="text-sm text-gray-700">この画面を開く権限がありません（owner / admin 限定）</p>
          <Link href="/juku" className="text-xs underline text-green-800">
            選考ボードへ
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div>
      <Header
        title="当落通知を送る"
        description={summary ? `${summary.cohort} 期` : undefined}
        action={
          <Link
            href={cohort ? `/juku?cohort=${encodeURIComponent(cohort)}` : '/juku'}
            className="text-xs px-3 py-1.5 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
          >
            選考ボードへ
          </Link>
        }
      />

      <div className="p-6 space-y-4">
        {error && (
          <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded px-3 py-2">
            {error}
          </p>
        )}
        {loading && !summary && <p className="text-sm text-gray-400">読み込み中…</p>}

        {summary && (
          <>
            <div className="bg-white border border-gray-200 rounded-lg px-4 py-3">
              <NotificationStepper current={step} gates={gates} onSelect={setStep} />
            </div>

            {/* ① 種別 + 募集ラウンド */}
            <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-bold text-gray-900">① 送る通知の種類を選ぶ</h2>
                <label className="text-xs text-gray-600">
                  募集ラウンド
                  <select
                    value={round ?? ''}
                    onChange={(e) => {
                      setRound(Number(e.target.value))
                      invalidateTest()
                    }}
                    className="ml-2 border border-gray-300 rounded px-2 py-1 text-xs"
                  >
                    {summary.rounds.map((r) => (
                      <option key={r} value={r}>
                        第{r}次
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                {NOTIFICATION_TYPE_ORDER.map((type) => {
                  const item = summary.types.find((t) => t.type === type)
                  if (!item) return null
                  return (
                    <NotificationTypeCard
                      key={type}
                      summary={item}
                      selected={selectedType === type}
                      onSelect={(next) => {
                        setSelectedType(next)
                        invalidateTest()
                        setStep(2)
                      }}
                    />
                  )
                })}
              </div>
            </section>

            {typeSummary?.activeRun && (
              <ActiveRunPanel
                run={typeSummary.activeRun}
                busyId={busyId}
                onResolve={(id, result) => void resolveNotification(id, result)}
                onClose={() => void closeRun(typeSummary.activeRun!.id)}
              />
            )}

            {/* ② 対象 */}
            {typeSummary && step >= 2 && (
              <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
                <h2 className="text-sm font-bold text-gray-900">② 送る相手（自動で決まります）</h2>
                <TargetList
                  summary={typeSummary}
                  cohort={summary.cohort}
                  busyId={busyId}
                  onAltContact={(target: JukuNotificationTarget) => void recordAltContact(target)}
                  onResolve={(id, result) => void resolveNotification(id, result)}
                />
                <button
                  type="button"
                  disabled={!gates[3].reachable}
                  onClick={() => setStep(3)}
                  className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded-lg bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                >
                  文面へ進む
                </button>
                {!gates[3].reachable && gates[3].reason && (
                  <p className="text-xs text-gray-500">{gates[3].reason}</p>
                )}
              </section>
            )}

            {/* ③ 文面 */}
            {typeSummary && step >= 3 && gates[3].reachable && (
              <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
                <h2 className="text-sm font-bold text-gray-900">③ 文面</h2>
                <TemplatePicker
                  templates={templates}
                  value={templateId}
                  onChange={(id) => {
                    setTemplateId(id)
                    invalidateTest()
                  }}
                />
                {needsPaymentDueAt && (
                  <PaymentDueAtInput
                    value={paymentDueAt}
                    onChange={(date) => {
                      setPaymentDueAt(date)
                      // 決済行の期限と本文の日付を同じ入力から導出する。文面は
                      // このあと運用者が手直しできるが、既定が一致していれば
                      // 「本文は 8/26・決済は 8/20」という食い違いは起きない
                      const text = formatDeadlineText(date)
                      if (text && manualKeys.includes('deadline')) {
                        setVariables((prev) => ({ ...prev, deadline: text }))
                      }
                      invalidateTest()
                    }}
                  />
                )}
                <VariableInputs
                  manualKeys={manualKeys}
                  values={variables}
                  onChange={(key, value) => {
                    setVariables((prev) => ({ ...prev, [key]: value }))
                    invalidateTest()
                  }}
                />

                {preview && (
                  <div className="border border-gray-200 rounded p-3">
                    <p className="text-[11px] text-gray-400 mb-1.5">
                      差し込み後のサンプル（{previewTarget?.applicantName ?? '対象者なし'} さん宛）
                    </p>
                    {!preview.ok ? (
                      <p className="text-xs text-red-600">
                        {preview.reason === 'invalid_flex'
                          ? 'Flex テンプレートの JSON が壊れています。テンプレート管理で修正してください'
                          : 'このテンプレートの形式では通知を送れません'}
                      </p>
                    ) : preview.messageType === 'flex' ? (
                      <FlexPreview content={preview.content} maxWidth={280} />
                    ) : (
                      <pre className="text-xs text-gray-800 whitespace-pre-wrap">
                        {preview.content}
                      </pre>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  disabled={!gates[4].reachable}
                  onClick={() => setStep(4)}
                  className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded-lg bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                >
                  テスト送信へ進む
                </button>
                {!gates[4].reachable && gates[4].reason && (
                  <p className="text-xs text-gray-500">{gates[4].reason}</p>
                )}
              </section>
            )}

            {/* ④ テスト送信 */}
            {typeSummary && step >= 4 && gates[4].reachable && (
              <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-2">
                <h2 className="text-sm font-bold text-gray-900">④ テスト送信（必須）</h2>
                <NotificationTestSend
                  disabled={!gates[4].reachable}
                  disabledReason={gates[4].reason}
                  sending={testing}
                  result={testResult}
                  onTest={() => void runTest()}
                />
              </section>
            )}

            {/* ⑤ 確認して送信 */}
            {typeSummary && step >= 5 && (
              <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-2">
                <h2 className="text-sm font-bold text-gray-900">⑤ 確認して送信</h2>
                <p className="text-sm text-gray-700">
                  {NOTIFICATION_TYPE_LABELS[typeSummary.type]} を {typeSummary.sendableCount} 名 に送信します
                </p>
                <button
                  type="button"
                  disabled={!gates[5].reachable}
                  onClick={() => setConfirming(true)}
                  className="px-4 py-2 min-h-[44px] text-sm font-medium text-white rounded-lg bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
                >
                  送信する
                </button>
                {!gates[5].reachable && gates[5].reason && (
                  <p className="text-xs text-gray-500">{gates[5].reason}</p>
                )}
              </section>
            )}

            {sendResult && (
              <SendResultPanel
                result={sendResult}
                busyId={busyId}
                onResolve={(id, result) => void resolveNotification(id, result)}
                onAltContact={(applicationId) => {
                  const target =
                    typeSummary?.breakdown.failed.find((t) => t.applicationId === applicationId) ??
                    null
                  if (target) void recordAltContact(target)
                  else setError('最新の状態を読み込んでから記録してください')
                }}
              />
            )}
          </>
        )}
      </div>

      {confirming && typeSummary && (
        <NotificationConfirmDialog
          type={typeSummary.type}
          count={typeSummary.sendableCount}
          sending={sending}
          onConfirm={() => void runSend()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  )
}
