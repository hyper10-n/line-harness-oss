'use client'

import Link from 'next/link'
import type { JukuDashboardPersonCount, JukuDashboardResponse } from '@line-crm/shared'
import { DASHBOARD_NOTES, formatCount, formatRate } from './dashboard-logic'

/**
 * 補助指標カード (Phase 1 §6-1 3)。**各カードに算式を添える** — バーの数字と
 * 母集団が違う理由を数式で読めるようにするため。friend distinct と未紐づけ件数は
 * 畳めないので分けて出す (§4-2)。
 */
function Card({
  label,
  formula,
  children,
  href,
}: {
  label: string
  formula: string
  children: React.ReactNode
  href?: string | null
}) {
  const body = (
    <div className="bg-white border border-gray-200 rounded-lg px-3 py-2.5 h-full">
      <p className="text-[11px] text-gray-500">{label}</p>
      <div className="mt-1">{children}</div>
      <p className="mt-1 text-[10px] text-gray-400">{formula}</p>
    </div>
  )
  return href ? (
    <Link href={href} className="block hover:opacity-80">
      {body}
    </Link>
  ) : (
    body
  )
}

function PersonCount({ value }: { value: JukuDashboardPersonCount | null }) {
  return (
    <p className="text-sm text-gray-900">
      <span className="text-lg font-bold tabular-nums">{formatCount(value?.friends ?? null)}</span>
      <span className="text-xs text-gray-500"> 人</span>
      {value && value.unlinked > 0 && (
        <span className="ml-2 text-[11px] text-amber-700">＋未紐づけ {value.unlinked} 件</span>
      )}
    </p>
  )
}

export default function DashboardCards({
  cards,
  cohort,
  hrefOf,
  neverAttendedHref,
  paidHref,
}: {
  cards: JukuDashboardResponse['cards']
  cohort: string | null
  /** 応募以降のカードから選考ボードへ送る導線 */
  hrefOf: (statuses: string[]) => string
  /** 「一度も参加しなかった申込者」のタグ導線 (タグ未作成なら null) */
  neverAttendedHref: string | null
  /** KPI 8 から `塾<期>_入金済み` の友だち一覧への導線 (タグ未作成なら null) */
  paidHref: string | null
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-bold text-gray-900">全体の実績</h2>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <Card
          label="塾 応募者数（全体）"
          formula="有効応募を友だち単位で distinct"
          href={cohort ? hrefOf([]) : null}
        >
          <PersonCount value={cards.applicantsTotal} />
        </Card>
        <Card
          label="当選（現在）"
          formula="当選・繰り上げ当選・受講確定の現在状態"
          href={cohort ? hrefOf(['accepted', 'promoted', 'confirmed']) : null}
        >
          <PersonCount value={cards.acceptedNow} />
        </Card>
        <Card
          label="受講確定"
          formula="受講確定の現在状態"
          href={cohort ? hrefOf(['confirmed']) : null}
        >
          <PersonCount value={cards.confirmedNow} />
        </Card>
        <Card
          label="補欠"
          formula="補欠の現在状態"
          href={cohort ? hrefOf(['waitlisted']) : null}
        >
          <PersonCount value={cards.waitlisted} />
        </Card>
        <Card
          label="説明会経由率（分母は応募者 — 転換率とは分母が違う）"
          formula="説明会に参加した応募者 ÷ 応募者（未紐づけ分を含む）。ファネルの転換率は分母が説明会参加者"
        >
          <p className="text-lg font-bold tabular-nums text-gray-900">
            {formatRate(cards.seminarShare)}
          </p>
        </Card>
        <Card
          label="一度も参加しなかった申込者"
          formula="開催済みに未参加の行があり、参加の行が 1 件も無い人"
          href={neverAttendedHref}
        >
          <p className="text-lg font-bold tabular-nums text-gray-900">
            {formatCount(cards.neverAttended)}
            <span className="text-xs font-normal text-gray-500"> 人</span>
          </p>
        </Card>
        <Card
          label="決済完了"
          formula="入金済みの決済がある応募を distinct（返金保留中も入金は完了しているので含む）"
          href={paidHref}
        >
          <p className="text-lg font-bold tabular-nums text-gray-900">
            {formatCount(cards.paidCount)}
            <span className="text-xs font-normal text-gray-500"> 件</span>
          </p>
        </Card>
        <Card label="空席" formula="クラス定員の合計 − 配席済みの当選系（期全体）">
          <p className="text-lg font-bold tabular-nums text-gray-900">
            {formatCount(cards.openSeats)}
            <span className="text-xs font-normal text-gray-500"> 席</span>
          </p>
        </Card>
      </div>
      {/* 未紐づけの注記は件数 0 でも出す (数え方の限界を常に読めるようにする) */}
      <p className="text-[10px] text-gray-400 leading-relaxed">{DASHBOARD_NOTES.unlinked}</p>
      <p className="text-[10px] text-gray-400 leading-relaxed">
        空席と募集ラウンドの関係: 定員と配席は期全体で 1 つなので、募集ラウンドで絞っても空席は変わりません。
      </p>
    </section>
  )
}
