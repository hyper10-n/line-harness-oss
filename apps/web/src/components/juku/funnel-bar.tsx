'use client'

import Link from 'next/link'
import type { JukuDashboardFunnelStage } from '@line-crm/shared'
import {
  DASHBOARD_NOTES,
  FUNNEL_STAGE_LABELS,
  formatCount,
  formatRate,
  funnelBarWidth,
} from './dashboard-logic'

/**
 * ファネルバー (Phase 1 §6-1 1)。グラフライブラリは追加せず div の横棒で描く。
 *
 * バー全体が「開催済みセッションの申込者を起点にした一本の流れ」で、各段に出す
 * 転換率の分母は**必ず直前段の人数**。未到来 (KPI 3′) はまだ通過も脱落もして
 * いないのでバーに含めず、起点段の脇に併記する。
 */
export default function FunnelBar({
  stages,
  notYetHeld,
  hrefOf,
}: {
  stages: JukuDashboardFunnelStage[]
  notYetHeld: number
  /** 段クリックの導線。null の段はリンクにしない (タグ未作成・OA 不一致) */
  hrefOf: (stage: JukuDashboardFunnelStage) => string | null
}) {
  const base = stages[0]?.count ?? null

  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-bold text-gray-900">集客ファネル</h2>
        {notYetHeld > 0 && (
          <p className="text-xs text-gray-500">
            未到来 <span className="font-bold tabular-nums">{notYetHeld}</span> 人（開催前の説明会にのみ申込）
          </p>
        )}
      </div>

      <ul className="mt-3 space-y-2">
        {stages.map((stage) => {
          const href = hrefOf(stage)
          const label = (
            <span className="text-xs text-gray-700">
              {FUNNEL_STAGE_LABELS[stage.key]}
              {stage.unresolvedFriends > 0 && (
                <span className="ml-1 text-[10px] text-amber-700">
                  うち友だち未解決 {stage.unresolvedFriends}
                </span>
              )}
            </span>
          )
          return (
            <li key={stage.key}>
              <div className="flex items-baseline justify-between gap-2">
                {href ? (
                  <Link href={href} className="hover:underline">
                    {label}
                  </Link>
                ) : (
                  label
                )}
                <span className="text-xs text-gray-500">
                  <span className="font-bold tabular-nums text-gray-900">
                    {formatCount(stage.count)}
                  </span>{' '}
                  人
                  {/* 起点段には分母が無い。以降はゼロ分母でも「—」を必ず出す */}
                  {stage.key !== 'seminar_registered_held' && (
                    <span className="ml-2 tabular-nums">前段比 {formatRate(stage.rate)}</span>
                  )}
                </span>
              </div>
              <div className="mt-1 h-3 w-full bg-gray-100 rounded">
                <div
                  className="h-3 rounded"
                  style={{
                    width: `${funnelBarWidth(stage.count, base)}%`,
                    backgroundColor: '#06C755',
                  }}
                />
              </div>
            </li>
          )
        })}
      </ul>

      <p className="mt-3 text-[10px] text-gray-400 leading-relaxed">
        {DASHBOARD_NOTES.funnelVsCards}
      </p>
    </section>
  )
}
