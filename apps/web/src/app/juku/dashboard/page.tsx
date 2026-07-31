'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import Header from '@/components/layout/header'
import CohortConfigPanel from '@/components/juku/cohort-config-panel'
import DailyChart from '@/components/juku/daily-chart'
import DashboardCards from '@/components/juku/dashboard-cards'
import FunnelBar from '@/components/juku/funnel-bar'
import SeminarSessionTable from '@/components/juku/seminar-session-table'
import SyncHealthBanner from '@/components/juku/sync-health-banner'
import {
  DASHBOARD_NOTES,
  boardStatusHref,
  friendsTagFilterHref,
} from '@/components/juku/dashboard-logic'
import { api } from '@/lib/api'
import type { JukuDashboardFunnelStage, JukuDashboardResponse } from '@line-crm/shared'

/**
 * `fetchApi` は `!res.ok` で `Error('API error: <status>')` を throw する
 * (成功以外のボディには到達できない)。入力が無効になった 400 だけを既定へ
 * 復帰させたいので、ここでステータスを見る。
 */
function isBadRequest(err: unknown): boolean {
  return err instanceof Error && /API error: 400\b/.test(err.message)
}

/** 期・募集ラウンドは URL に載せる (画面間で条件を引き継ぐ — seats/page.tsx と同じ規律) */
function readFilterFromUrl(): { cohort: string | null; round: number | null } {
  if (typeof window === 'undefined') return { cohort: null, round: null }
  const query = new URLSearchParams(window.location.search)
  const round = query.get('round')
  const parsed = round === null || round === '' || round === 'all' ? null : Number(round)
  return {
    cohort: query.get('cohort'),
    round: parsed !== null && Number.isInteger(parsed) ? parsed : null,
  }
}

function writeFilterToUrl(cohort: string | null, round: number | null): void {
  if (typeof window === 'undefined') return
  const query = new URLSearchParams()
  if (cohort) query.set('cohort', cohort)
  if (round !== null) query.set('round', String(round))
  const qs = query.toString()
  window.history.replaceState(
    null,
    '',
    qs ? `${window.location.pathname}?${qs}` : window.location.pathname,
  )
}

export default function JukuDashboardPage() {
  const [role, setRole] = useState<string | null>(null)
  const [filter, setFilter] = useState(() => readFilterFromUrl())
  const [data, setData] = useState<JukuDashboardResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const configRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setRole(localStorage.getItem('lh_staff_role'))
  }, [])

  /** 取得の発行順。期を続けて切り替えたとき、古い応答で新しい数字を上書きしない */
  const seq = useRef(0)
  /** 無効な期・ラウンドでの再試行は 1 回だけ (400 のループを作らない) */
  const retried = useRef(false)

  const load = useCallback(async () => {
    const current = ++seq.current
    setLoading(true)
    try {
      const res = await api.juku.dashboard({
        cohort: filter.cohort ?? undefined,
        round: filter.round,
      })
      if (current !== seq.current) return
      if (res.success) {
        setData(res.data)
        setError(null)
      } else {
        setError(res.error ?? '読み込みに失敗しました')
      }
    } catch (err) {
      if (current !== seq.current) return
      setError('読み込みに失敗しました')
      // URL で渡された期・募集ラウンドが無効になっていると (ブックマークした後に
      // 募集ラウンド設定が消えた等)、サーバーは 400 を返し fetchApi が throw する。
      // そのままだと data が null でセレクタも出ず操作で復帰できないので、
      // 既定 (最新の期・全ラウンド) で 1 回だけやり直す
      if (
        isBadRequest(err) &&
        !retried.current &&
        (filter.cohort !== null || filter.round !== null)
      ) {
        retried.current = true
        setFilter({ cohort: null, round: null })
      }
    } finally {
      if (current === seq.current) setLoading(false)
    }
  }, [filter])

  useEffect(() => {
    void load()
    writeFilterToUrl(filter.cohort, filter.round)
  }, [load, filter])

  if (role === 'staff') {
    return (
      <div>
        <Header title="集客ダッシュボード" />
        <div className="p-6">
          <p className="text-sm text-gray-700">
            この画面を開く権限がありません（owner / admin 限定）
          </p>
          <Link href="/juku" className="text-xs underline text-green-800">
            選考ボードへ
          </Link>
        </div>
      </div>
    )
  }

  const cohort = data?.cohort ?? null
  const tagIds = data?.seminarTagIds
  // 導線の OA は**実効の説明会側 OA** (タグは説明会同期が付ける)。設定キーが無い
  // 移管中でも行から導出された値が入る — syncConfig.lineAccountId は設定パネル用で、
  // そこを使うと導線から OA が落ちて別 OA 選択中に別集合が出る
  const seminarAccountId = data?.seminarAccountId ?? null

  /** 段クリックの導線 (§9 のマッピング) */
  const stageHref = (stage: JukuDashboardFunnelStage): string | null => {
    if (!tagIds) return null
    switch (stage.key) {
      case 'seminar_registered_held':
        return friendsTagFilterHref({
          lineAccountId: seminarAccountId,
          tagIdsAll: [tagIds.applied],
        })
      case 'seminar_attended':
        return friendsTagFilterHref({
          lineAccountId: seminarAccountId,
          tagIdsAll: [tagIds.attended],
        })
      case 'applied':
        return boardStatusHref(cohort, [], data?.round ?? null)
      case 'accepted':
        return boardStatusHref(cohort, ['accepted', 'promoted', 'confirmed'], data?.round ?? null)
      case 'confirmed':
        return boardStatusHref(cohort, ['confirmed'], data?.round ?? null)
    }
  }

  return (
    <div>
      <Header
        title="集客ダッシュボード"
        description={cohort ? `${cohort} 期` : undefined}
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
        {loading && !data && <p className="text-sm text-gray-400">読み込み中…</p>}

        {data && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-xs text-gray-600">
                期
                <select
                  value={data.cohort ?? ''}
                  onChange={(e) =>
                    setFilter({ cohort: e.target.value || null, round: null })
                  }
                  className="ml-2 border border-gray-300 rounded px-2 py-1 text-xs"
                >
                  {data.cohorts.length === 0 && <option value="">（期の設定がありません）</option>}
                  {data.cohorts.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs text-gray-600">
                募集ラウンド
                <select
                  value={data.round ?? ''}
                  onChange={(e) =>
                    setFilter((prev) => ({
                      ...prev,
                      cohort: data.cohort,
                      round: e.target.value === '' ? null : Number(e.target.value),
                    }))
                  }
                  className="ml-2 border border-gray-300 rounded px-2 py-1 text-xs"
                >
                  <option value="">すべて</option>
                  {data.rounds.map((value) => (
                    <option key={value} value={value}>
                      第{value}次
                    </option>
                  ))}
                </select>
              </label>
              <span className="text-[10px] text-gray-400">
                募集ラウンドは応募以降の段とカードにだけ効きます（説明会は期単位・日次推移と空席は期全体）
              </span>
            </div>

            <SyncHealthBanner
              health={data.health}
              cohort={data.cohort}
              seminarLinked={data.seminarLinked}
              onOpenConfig={() => configRef.current?.scrollIntoView({ behavior: 'smooth' })}
            />

            {data.seminarLinked ? (
              <FunnelBar
                stages={data.funnel.stages}
                notYetHeld={data.funnel.notYetHeld}
                hrefOf={stageHref}
              />
            ) : (
              <section className="bg-white border border-gray-200 rounded-lg p-4">
                <h2 className="text-sm font-bold text-gray-900">集客ファネル</h2>
                <p className="mt-1 text-xs text-gray-500">
                  説明会データは未連携です。ファネルバーと説明会セッション別は、説明会の申込データが取り込まれてから表示されます（下の全体の実績・日次推移・選考ボードは説明会データなしでも使えます）。
                </p>
                <p className="mt-2 text-[10px] text-gray-400 leading-relaxed">
                  {DASHBOARD_NOTES.funnelVsCards}
                </p>
              </section>
            )}

            <DailyChart days={data.daily.days} series={data.daily.series} />

            <DashboardCards
              cards={data.cards}
              cohort={data.cohort}
              hrefOf={(statuses) => boardStatusHref(data.cohort, statuses, data.round)}
              neverAttendedHref={friendsTagFilterHref({
                lineAccountId: seminarAccountId,
                tagIdsAll: [data.seminarTagIds.notAttended],
                tagIdsNone: [data.seminarTagIds.attended],
              })}
              paidHref={friendsTagFilterHref({
                lineAccountId: data.applicationAccountId,
                tagIdsAll: [data.paymentTagIds.paid],
                tagIdsNone: [],
              })}
            />

            {data.seminarLinked && <SeminarSessionTable sessions={data.sessions} />}

            <section className="space-y-2">
              <h2 className="text-sm font-bold text-gray-900">セグメント（タグ導線）</h2>
              <div className="flex flex-wrap gap-2 text-xs">
                {[
                  { label: '説明会に申し込んだ人', all: [data.seminarTagIds.applied], none: [] },
                  { label: '説明会に参加した人', all: [data.seminarTagIds.attended], none: [] },
                  {
                    label: '一度も参加しなかった申込者',
                    all: [data.seminarTagIds.notAttended],
                    none: [data.seminarTagIds.attended],
                  },
                  {
                    label: '申込を取り消したことがある人',
                    all: [data.seminarTagIds.cancelled],
                    none: [],
                  },
                ].map((entry) => {
                  const href = friendsTagFilterHref({
                    lineAccountId: seminarAccountId,
                    tagIdsAll: entry.all,
                    tagIdsNone: entry.none,
                  })
                  return href ? (
                    <Link
                      key={entry.label}
                      href={href}
                      className="px-3 py-1.5 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                    >
                      {entry.label}
                    </Link>
                  ) : (
                    <span
                      key={entry.label}
                      title="該当するタグがまだ作られていません（対象者が出た時点で作られます）"
                      className="px-3 py-1.5 rounded border border-gray-200 text-gray-400"
                    >
                      {entry.label}
                    </span>
                  )
                })}
              </div>
              <p className="text-[10px] text-gray-400 leading-relaxed">
                {DASHBOARD_NOTES.kpiVsTagLink}
              </p>
              <p className="text-[10px] text-gray-400 leading-relaxed">
                {DASHBOARD_NOTES.manualTagRemoval}
              </p>
            </section>

            <div ref={configRef}>
              <CohortConfigPanel config={data.syncConfig} onSaved={() => void load()} />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
