'use client'

import { useCallback, useEffect, useState } from 'react'
import type { JukuIntegrityResponse } from '@/lib/api'
import { api } from '@/lib/api'
import { formatDateTime } from './constants'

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

  const isEmpty =
    data !== null && data.applications.length === 0 && data.orphans.length === 0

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
                        className="shrink-0 px-3 py-1 text-xs font-medium rounded text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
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
                            className="px-3 py-1 text-xs font-medium rounded text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-gray-300"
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
        </div>
      </div>
    </div>
  )
}
