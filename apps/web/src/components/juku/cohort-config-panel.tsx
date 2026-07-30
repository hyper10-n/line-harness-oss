'use client'

import { useEffect, useRef, useState } from 'react'
import type { JukuSeminarCohortWindow, JukuSeminarSyncConfigView } from '@line-crm/shared'
import { api } from '@/lib/api'
import { useAccount } from '@/contexts/account-context'

/**
 * 期設定パネル (§8)。説明会の取り込み行に期を割り当てる区間 [from, to) を編集する。
 *
 * 保存先 OA は応答の `syncConfig.lineAccountId`。未設定なら選ばせる ——
 * 「1 つの取り込み元 = 1 アカウント」が契約で、別アカウントに設定があると
 * サーバーが 409 を返す。期間の重複と期の重複は 400。
 */
/** 「期を追加」の初期値。運用が必ず書き換える前提のひな形 */
const NEW_WINDOW_TEMPLATE = {
  cohort: '',
  from: '2026-08-01T00:00:00.000+09:00',
  to: '2026-12-01T00:00:00.000+09:00',
} as const satisfies JukuSeminarCohortWindow

export default function CohortConfigPanel({
  config,
  onSaved,
}: {
  config: JukuSeminarSyncConfigView
  onSaved: () => void
}) {
  const { accounts } = useAccount()
  const [open, setOpen] = useState(false)
  const [accountId, setAccountId] = useState(config.lineAccountId ?? '')
  const [rows, setRows] = useState<JukuSeminarCohortWindow[]>(config.cohorts)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  /**
   * サーバーの設定が変わったら (保存の再取得・別 OA への切り替え) 編集中の値を
   * 入れ替える。初期値だけで持つと、保存後の再取得や設定の外部更新が反映されず
   * 古い値を上書き保存してしまう。**編集中 (open) は触らない** — 入力中の値が
   * 再取得のたびに消えるのを避ける
   */
  const applied = useRef(JSON.stringify(config))
  useEffect(() => {
    const next = JSON.stringify(config)
    if (open || next === applied.current) return
    applied.current = next
    setAccountId(config.lineAccountId ?? '')
    setRows(config.cohorts)
    setSaved(false)
  }, [config, open])

  const update = (index: number, patch: Partial<JukuSeminarCohortWindow>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
    setSaved(false)
  }

  const save = async () => {
    if (!accountId) {
      setError('取り込み先の LINE 公式アカウントを選んでください')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await api.juku.seminarSyncConfig.save({
        lineAccountId: accountId,
        cohorts: rows.map((row) => ({
          cohort: row.cohort.trim(),
          from: row.from.trim(),
          to: row.to.trim(),
        })),
      })
      if (!res.success) {
        // 400 = 期・期間の重複や日時形式 / 409 = 別アカウントに設定がある。
        // どちらもサーバーの文言をそのまま出す (対処が文言に書かれている)
        setError(res.error)
        return
      }
      setSaved(true)
      applied.current = JSON.stringify({ lineAccountId: accountId, cohorts: rows })
      onSaved()
    } catch {
      setError('保存できませんでした')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-bold text-gray-900">説明会の期設定</h2>
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          className="text-xs px-3 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
        >
          {open ? '閉じる' : '編集する'}
        </button>
      </div>

      <p className="mt-1 text-[11px] text-gray-500">
        開始日時が区間 [開始, 終了) に入る説明会をその期として数えます（終了日時は含みません）。期間が重なる設定は保存できません。
      </p>

      {!open ? (
        <ul className="mt-2 text-xs text-gray-700 space-y-0.5">
          {config.cohorts.length === 0 && <li className="text-gray-400">期設定はまだありません</li>}
          {config.cohorts.map((row) => (
            <li key={row.cohort} className="tabular-nums">
              {row.cohort}: {row.from} 〜 {row.to}
            </li>
          ))}
        </ul>
      ) : (
        <div className="mt-3 space-y-2">
          <label className="block text-xs text-gray-600">
            取り込み先アカウント
            <select
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              disabled={Boolean(config.lineAccountId)}
              className="ml-2 border border-gray-300 rounded px-2 py-1 text-xs disabled:bg-gray-100"
            >
              <option value="">選択してください</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name}
                </option>
              ))}
            </select>
            {config.lineAccountId && (
              <span className="ml-2 text-[10px] text-gray-400">
                移管は設定を空にしてから（1 つの取り込み元 = 1 アカウント）
              </span>
            )}
          </label>

          <ul className="space-y-2">
            {rows.map((row, index) => (
              <li key={index} className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  value={row.cohort}
                  onChange={(e) => update(index, { cohort: e.target.value })}
                  placeholder="202610"
                  className="w-24 border border-gray-300 rounded px-2 py-1"
                />
                <input
                  value={row.from}
                  onChange={(e) => update(index, { from: e.target.value })}
                  placeholder="2026-08-01T00:00:00.000+09:00"
                  className="flex-1 min-w-[220px] border border-gray-300 rounded px-2 py-1 tabular-nums"
                />
                <input
                  value={row.to}
                  onChange={(e) => update(index, { to: e.target.value })}
                  placeholder="2026-12-01T00:00:00.000+09:00"
                  className="flex-1 min-w-[220px] border border-gray-300 rounded px-2 py-1 tabular-nums"
                />
                <button
                  type="button"
                  onClick={() => {
                    setRows((prev) => prev.filter((_, i) => i !== index))
                    setSaved(false)
                  }}
                  className="px-2 py-1 rounded border border-gray-300 text-gray-600 hover:bg-gray-50"
                >
                  削除
                </button>
              </li>
            ))}
          </ul>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setRows((prev) => [...prev, { ...NEW_WINDOW_TEMPLATE }])}
              className="text-xs px-3 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
            >
              期を追加
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void save()}
              className="text-xs px-3 py-1 rounded text-white bg-[#06C755] hover:bg-[#05B34C] disabled:bg-gray-300"
            >
              保存
            </button>
            {saved && <span className="text-xs text-green-700">保存しました</span>}
          </div>

          {error && <p className="text-xs text-red-600">{error}</p>}
          <p className="text-[10px] text-gray-400">
            期の設定を空にすると同期は続きますが、取り込んだ行はすべて「期未割り当て」になります（実質の無効化）。
          </p>
        </div>
      )}
    </section>
  )
}
