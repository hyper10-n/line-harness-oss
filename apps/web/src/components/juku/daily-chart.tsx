'use client'

import type { JukuDashboardDailySeries } from '@line-crm/shared'
import {
  DASHBOARD_NOTES,
  dailyChartGeometry,
  seriesColor,
  seriesLabel,
} from './dashboard-logic'

/** 目盛りラベルは月日だけ (28 日分でも詰まらないように) */
function tickLabel(day: string): string {
  return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`
}

/**
 * 日次推移 (Phase 1 §6-1 2 / §4-4)。**グラフライブラリは追加しない** (判断 #7) —
 * インライン SVG の折れ線で描き、ゼロ件日も 0 として全日付を打つ。
 * 累計切替・週次集約は作らない。
 */
export default function DailyChart({
  days,
  series,
}: {
  days: string[]
  series: JukuDashboardDailySeries[]
}) {
  const geometry = dailyChartGeometry(days, series)

  return (
    <section className="bg-white border border-gray-200 rounded-lg p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-bold text-gray-900">日次推移（初到達）</h2>
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-gray-600">
          {series.map((entry) => (
            <li key={entry.key} className="flex items-center gap-1">
              <span
                className="inline-block w-4 border-t-2"
                style={{
                  borderColor: seriesColor(entry.key),
                  borderTopStyle: entry.key === 'friend_add' ? 'dashed' : 'solid',
                }}
              />
              {seriesLabel(entry.key)}
              <span className="tabular-nums text-gray-900 font-bold">{entry.total}</span>
            </li>
          ))}
        </ul>
      </div>

      {days.length === 0 ? (
        <p className="mt-3 text-xs text-gray-400">表示できる期間がありません</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <svg
            viewBox={`0 0 ${geometry.width} ${geometry.height}`}
            className="w-full h-[200px]"
            role="img"
            aria-label="段への初到達の日次推移"
          >
            {/* 横の基準線 (0 と最大値)。座標は dashboard-logic のジオメトリが正 */}
            <line
              x1={geometry.plotLeftX}
              y1={geometry.baselineY}
              x2={geometry.plotRightX}
              y2={geometry.baselineY}
              stroke="#E5E7EB"
            />
            <line
              x1={geometry.plotLeftX}
              y1={geometry.topY}
              x2={geometry.plotRightX}
              y2={geometry.topY}
              stroke="#F3F4F6"
            />
            <text x="4" y={geometry.baselineY + 4} fontSize="10" fill="#9CA3AF">
              0
            </text>
            <text x="4" y={geometry.topY + 4} fontSize="10" fill="#9CA3AF">
              {geometry.maxCount}
            </text>

            {geometry.lines.map((line) =>
              // 1 日分だけの範囲では polyline が描かれない (2 点未満) ので点を打つ
              line.singlePoint ? (
                <circle
                  key={line.key}
                  cx={line.singlePoint.x}
                  cy={line.singlePoint.y}
                  r="2.5"
                  fill={seriesColor(line.key)}
                />
              ) : (
                <polyline
                  key={line.key}
                  points={line.points}
                  fill="none"
                  stroke={seriesColor(line.key)}
                  strokeWidth="1.5"
                  strokeDasharray={line.dashed ? '4 3' : undefined}
                />
              ),
            )}

            {geometry.ticks.map((tick) => (
              <text
                key={tick.day}
                x={tick.x}
                y={geometry.height - 6}
                fontSize="10"
                fill="#9CA3AF"
                textAnchor="middle"
              >
                {tickLabel(tick.day)}
              </text>
            ))}
          </svg>
        </div>
      )}

      <p className="mt-2 text-[10px] text-gray-400 leading-relaxed">
        {DASHBOARD_NOTES.dailyVsFunnel}
      </p>
    </section>
  )
}
