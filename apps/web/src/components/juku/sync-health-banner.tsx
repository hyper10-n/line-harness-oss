'use client'

import Link from 'next/link'
import type { JukuDashboardHealth } from '@line-crm/shared'
import { dashboardBanners } from './dashboard-logic'
import { formatDateTime } from './constants'

/**
 * 同期の健全性帯 (Phase 1 §6-1 7)。運用者が「KPI の過少」を画面で検知できるように、
 * 鮮度・失敗・期未割り当て・整合エラー・設定異常をここに集める。
 */
export default function SyncHealthBanner({
  health,
  cohort,
  seminarLinked,
  onOpenConfig,
}: {
  health: JukuDashboardHealth
  cohort: string | null
  /** ゼロ状態では突合停止の帯を出さない (出し分けは dashboardBanners が持つ) */
  seminarLinked: boolean
  /** 期設定パネルへスクロール・展開する (期未割り当ての対処) */
  onOpenConfig?: () => void
}) {
  const banners = dashboardBanners(health, { cohort, seminarLinked })

  return (
    <div className="space-y-2">
      {banners.map((banner) => (
        <div
          key={banner.key}
          className={`text-xs rounded px-3 py-2 border flex flex-wrap items-center gap-x-3 gap-y-1 ${
            banner.level === 'error'
              ? 'bg-red-50 border-red-200 text-red-700'
              : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          <span>⚠ {banner.message}</span>
          {banner.href && (
            <Link href={banner.href} className="underline shrink-0">
              整合エラーを確認
            </Link>
          )}
          {banner.key === 'unassigned' && onOpenConfig && (
            <button type="button" onClick={onOpenConfig} className="underline shrink-0">
              期設定を開く
            </button>
          )}
        </div>
      ))}

      <p className="text-[11px] text-gray-500">
        説明会同期の最終成功: {health.configured ? formatDateTime(health.lastSuccessAt) : '未設定'}
      </p>
    </div>
  )
}
