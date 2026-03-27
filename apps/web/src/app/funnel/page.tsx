'use client'

import { useState, useEffect, useCallback, Fragment } from 'react'
import Header from '@/components/layout/header'
import { fetchApi } from '@/lib/api'

interface FunnelEntry {
  refCode: string | null
  name: string
  friendAdds: number
  lpVisits: number
  trialSignups: number
  contracts: number
  lpVisitRate: number
  trialRate: number
  contractRate: number
}

interface CreativeEntry {
  creative: string
  friendAdds: number
  lpVisits: number
  trialSignups: number
  contracts: number
  lpVisitRate: number
  trialRate: number
  contractRate: number
}

interface FunnelData {
  from: string | null
  to: string | null
  funnel: FunnelEntry[]
}

const STEP_COLORS = [
  { bg: 'bg-green-500', light: 'bg-green-50', text: 'text-green-700', border: 'border-green-200' },
  { bg: 'bg-blue-500', light: 'bg-blue-50', text: 'text-blue-700', border: 'border-blue-200' },
  { bg: 'bg-amber-500', light: 'bg-amber-50', text: 'text-amber-700', border: 'border-amber-200' },
  { bg: 'bg-purple-500', light: 'bg-purple-50', text: 'text-purple-700', border: 'border-purple-200' },
]

const STEP_LABELS = ['友だち追加', 'LP訪問', 'トライアル申込', '契約']

function getDefaultDates() {
  const to = new Date()
  const from = new Date()
  from.setMonth(from.getMonth() - 1)
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
  }
}

function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

export default function FunnelPage() {
  const defaults = getDefaultDates()
  const [from, setFrom] = useState(defaults.from)
  const [to, setTo] = useState(defaults.to)
  const [data, setData] = useState<FunnelData | null>(null)
  const [loading, setLoading] = useState(true)
  const [expandedRef, setExpandedRef] = useState<string | null>(null)
  const [creatives, setCreatives] = useState<CreativeEntry[]>([])
  const [creativesLoading, setCreativesLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams()
      if (from) params.set('from', from)
      if (to) params.set('to', to)
      const res = await fetchApi<{ success: boolean; data: FunnelData }>(
        `/api/analytics/funnel?${params.toString()}`
      )
      setData(res.data)
    } catch {
      // silent
    }
    setLoading(false)
  }, [from, to])

  useEffect(() => { load() }, [load])

  const handleRowClick = async (refCode: string | null) => {
    // ref_code NULL（LINE広告/CPF）行はクリエイティブ展開不可
    if (!refCode) return

    if (expandedRef === refCode) {
      setExpandedRef(null)
      setCreatives([])
      return
    }
    setExpandedRef(refCode)
    setCreativesLoading(true)
    try {
      const params = new URLSearchParams()
      if (from) params.set('from', from)
      if (to) params.set('to', to)
      const res = await fetchApi<{ success: boolean; data: { creatives: CreativeEntry[] } }>(
        `/api/analytics/funnel/${encodeURIComponent(refCode)}/creatives?${params.toString()}`
      )
      setCreatives(res.data.creatives)
    } catch {
      setCreatives([])
    }
    setCreativesLoading(false)
  }

  // Aggregate totals
  const totals = data?.funnel.reduce(
    (acc, e) => ({
      friendAdds: acc.friendAdds + e.friendAdds,
      lpVisits: acc.lpVisits + e.lpVisits,
      trialSignups: acc.trialSignups + e.trialSignups,
      contracts: acc.contracts + e.contracts,
    }),
    { friendAdds: 0, lpVisits: 0, trialSignups: 0, contracts: 0 }
  ) ?? { friendAdds: 0, lpVisits: 0, trialSignups: 0, contracts: 0 }

  const totalSteps = [totals.friendAdds, totals.lpVisits, totals.trialSignups, totals.contracts]
  const maxStep = Math.max(...totalSteps, 1)

  return (
    <div>
      <Header
        title="ファネル分析"
        description="チャネル別の友だち追加からコンバージョンまでのファネル"
      />

      {/* Date range picker */}
      <div className="flex flex-wrap items-center gap-3 mb-6">
        <label className="text-sm text-gray-500">期間:</label>
        <input
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
        />
        <span className="text-gray-400">〜</span>
        <input
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className="px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
        />
      </div>

      {loading ? (
        <div className="bg-white rounded-xl border border-gray-200 p-12 text-center text-gray-400">
          読み込み中...
        </div>
      ) : !data || data.funnel.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-12 text-center text-gray-400">
          データがありません
        </div>
      ) : (
        <>
          {/* Visual funnel */}
          <div className="bg-white rounded-xl border border-gray-200 p-6 mb-6">
            <h2 className="text-sm font-semibold text-gray-700 mb-6">全体ファネル</h2>
            <div className="space-y-3">
              {STEP_LABELS.map((label, i) => {
                const count = totalSteps[i]
                const width = Math.max((count / maxStep) * 100, 4)
                const rate = i === 0 ? null : totalSteps[i - 1] > 0 ? count / totalSteps[i - 1] : 0
                const color = STEP_COLORS[i]
                return (
                  <div key={label}>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm font-medium text-gray-700">{label}</span>
                      <div className="flex items-center gap-2">
                        {rate !== null && (
                          <span className="text-xs text-gray-400">
                            {formatRate(rate)}
                          </span>
                        )}
                        <span className="text-sm font-bold text-gray-900">{count.toLocaleString()}</span>
                      </div>
                    </div>
                    <div className="w-full bg-gray-100 rounded-full h-8 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${color.bg} transition-all duration-500 flex items-center justify-end pr-3`}
                        style={{ width: `${width}%` }}
                      >
                        {width > 15 && (
                          <span className="text-xs font-semibold text-white">{count.toLocaleString()}</span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Per-channel breakdown */}
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-200">
              <h2 className="text-sm font-semibold text-gray-700">チャネル別ファネル</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[800px]">
                <thead className="bg-gray-50 border-b border-gray-200">
                  <tr>
                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">チャネル</th>
                    {STEP_LABELS.map((label, i) => (
                      <th key={label} className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                        <span className={`inline-block w-2 h-2 rounded-full ${STEP_COLORS[i].bg} mr-1`} />
                        {label}
                      </th>
                    ))}
                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">LP訪問率</th>
                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">申込率</th>
                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">契約率</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {data.funnel.map((entry) => {
                    const rowKey = entry.refCode ?? '__line_ad_cpf__'
                    const isExpanded = expandedRef === entry.refCode
                    const isNullRef = !entry.refCode
                    return (
                      <Fragment key={rowKey}>
                        <tr
                          className={`hover:bg-gray-50 ${isNullRef ? '' : 'cursor-pointer'}`}
                          onClick={() => handleRowClick(entry.refCode)}
                        >
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2">
                              {isNullRef ? (
                                <span className="text-xs text-gray-300">—</span>
                              ) : (
                                <span className={`text-xs text-gray-400 transition-transform ${isExpanded ? 'rotate-90' : ''}`}>▶</span>
                              )}
                              <div>
                                <div className="text-sm font-medium text-gray-900">{entry.name}</div>
                                {entry.refCode && (
                                  <div className="text-xs text-gray-400 font-mono">{entry.refCode}</div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">{entry.friendAdds.toLocaleString()}</td>
                          <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">{entry.lpVisits.toLocaleString()}</td>
                          <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">{entry.trialSignups.toLocaleString()}</td>
                          <td className="px-4 py-3 text-right text-sm font-semibold text-gray-900">{entry.contracts.toLocaleString()}</td>
                          <td className="px-4 py-3 text-right">
                            <RateBadge rate={entry.lpVisitRate} />
                          </td>
                          <td className="px-4 py-3 text-right">
                            <RateBadge rate={entry.trialRate} />
                          </td>
                          <td className="px-4 py-3 text-right">
                            <RateBadge rate={entry.contractRate} />
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr>
                            <td colSpan={8} className="px-6 py-4 bg-gray-50">
                              {creativesLoading ? (
                                <p className="text-sm text-gray-400">読み込み中...</p>
                              ) : creatives.length === 0 ? (
                                <p className="text-sm text-gray-400">クリエイティブ別データがありません（utm_content 未設定の流入のみ）</p>
                              ) : (
                                <div>
                                  <p className="text-xs font-semibold text-gray-500 uppercase mb-3">
                                    クリエイティブ別内訳（utm_content）
                                  </p>
                                  <table className="w-full">
                                    <thead>
                                      <tr className="text-xs text-gray-400">
                                        <th className="text-left pb-2 font-medium">クリエイティブ</th>
                                        <th className="text-right pb-2 font-medium">友だち追加</th>
                                        <th className="text-right pb-2 font-medium">LP訪問</th>
                                        <th className="text-right pb-2 font-medium">トライアル</th>
                                        <th className="text-right pb-2 font-medium">契約</th>
                                        <th className="text-right pb-2 font-medium">LP訪問率</th>
                                        <th className="text-right pb-2 font-medium">申込率</th>
                                        <th className="text-right pb-2 font-medium">契約率</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-200">
                                      {creatives.map((cr) => (
                                        <tr key={cr.creative} className="text-sm">
                                          <td className="py-2 text-gray-700 font-medium">{cr.creative}</td>
                                          <td className="py-2 text-right text-gray-900">{cr.friendAdds}</td>
                                          <td className="py-2 text-right text-gray-900">{cr.lpVisits}</td>
                                          <td className="py-2 text-right text-gray-900">{cr.trialSignups}</td>
                                          <td className="py-2 text-right text-gray-900">{cr.contracts}</td>
                                          <td className="py-2 text-right"><RateBadge rate={cr.lpVisitRate} /></td>
                                          <td className="py-2 text-right"><RateBadge rate={cr.trialRate} /></td>
                                          <td className="py-2 text-right"><RateBadge rate={cr.contractRate} /></td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
                <tfoot className="bg-gray-50 border-t-2 border-gray-300">
                  <tr>
                    <td className="px-4 py-3 text-sm font-bold text-gray-700">合計</td>
                    <td className="px-4 py-3 text-right text-sm font-bold text-gray-900">{totals.friendAdds.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right text-sm font-bold text-gray-900">{totals.lpVisits.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right text-sm font-bold text-gray-900">{totals.trialSignups.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right text-sm font-bold text-gray-900">{totals.contracts.toLocaleString()}</td>
                    <td className="px-4 py-3 text-right">
                      <RateBadge rate={totals.friendAdds > 0 ? totals.lpVisits / totals.friendAdds : 0} />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <RateBadge rate={totals.friendAdds > 0 ? totals.trialSignups / totals.friendAdds : 0} />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <RateBadge rate={totals.friendAdds > 0 ? totals.contracts / totals.friendAdds : 0} />
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function RateBadge({ rate }: { rate: number }) {
  if (rate === 0) return <span className="text-xs text-gray-300">—</span>

  const pct = rate * 100
  const color = pct >= 10 ? 'bg-green-100 text-green-700' :
                pct >= 5  ? 'bg-amber-100 text-amber-700' :
                            'bg-gray-100 text-gray-600'

  return (
    <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${color}`}>
      {pct.toFixed(1)}%
    </span>
  )
}
