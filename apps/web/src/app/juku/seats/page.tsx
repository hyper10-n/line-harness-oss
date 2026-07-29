'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import Header from '@/components/layout/header'
import { StatusChangePopover, WaitlistRankCell, type StatusChangeRequest } from '@/components/juku/cells'
import { STATUS_SHORT_LABELS, classCodeOf } from '@/components/juku/constants'
import { api } from '@/lib/api'
import type { JukuBoardApplication, JukuBoardResponse, JukuClassStat } from '@/lib/api'

const SEATED = ['accepted', 'promoted', 'confirmed'] as const
const isSeated = (application: JukuBoardApplication): boolean =>
  (SEATED as readonly string[]).includes(application.status)

/** 曜日ごとに 4 ブロックへまとめる (screens §3-2) */
const WEEKDAYS = ['月曜', '火曜', '土曜', '日曜']

function choiceRank(application: JukuBoardApplication, code: string): number | null {
  const index = application.classChoices.findIndex((choice) => classCodeOf(choice) === code)
  return index >= 0 ? index + 1 : null
}

/**
 * 一覧へ渡すリンク。期を落とすと、配席ボードで見ていた期とは別の期 (サーバー
 * 既定の最新) が開いてしまうので、盤面からの導線はすべて cohort を引き継ぐ。
 */
function boardHref(cohort: string | undefined, query: Record<string, string>): string {
  const params = new URLSearchParams(query)
  if (cohort) params.set('cohort', cohort)
  return `/juku?${params}`
}

export default function JukuSeatsPage() {
  const [board, setBoard] = useState<JukuBoardResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [role, setRole] = useState<string | null>(null)
  // P1-10: 一覧から渡された期で開く。付いていなければサーバー既定 (最新の期)
  const [cohort] = useState<string | undefined>(() => {
    if (typeof window === 'undefined') return undefined
    return new URLSearchParams(window.location.search).get('cohort') ?? undefined
  })
  // モーダルはコード参照で持つ。統計オブジェクトを掴むと、繰り上げ後に
  // 再取得しても中身が古いままになる (P1-11)
  const [fillTargetCode, setFillTargetCode] = useState<string | null>(null)
  const [promoting, setPromoting] = useState<{
    application: JukuBoardApplication
    classCode: string | null
  } | null>(null)

  useEffect(() => {
    setRole(localStorage.getItem('lh_staff_role'))
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.juku.applications.list({ cohort })
      if (res.success) setBoard(res.data)
      else setError(res.error ?? '読み込みに失敗しました')
    } catch {
      setError('読み込みに失敗しました')
    } finally {
      setLoading(false)
    }
  }, [cohort])

  useEffect(() => {
    void load()
  }, [load])

  const applications = board?.applications ?? []
  const classes = board?.classes ?? []
  const waitlist = useMemo(
    () =>
      applications
        .filter((a) => a.status === 'waitlisted' && a.waitlistRank !== null)
        .sort((a, b) => (a.waitlistRank ?? 0) - (b.waitlistRank ?? 0)),
    [applications],
  )
  const seatedTotal = applications.filter(isSeated).length
  // 順位の梯子は期全体で 1 本。表示中の補欠件数ではなくサーバーの実最大値を使う
  const maxRank = board?.summary.maxWaitlistRank ?? 0

  const fillTarget = fillTargetCode
    ? (classes.find((cls) => cls.code === fillTargetCode) ?? null)
    : null

  const groups = useMemo(
    () =>
      WEEKDAYS.map((weekday) => ({
        weekday,
        classes: classes.filter((cls) => cls.weekdayTime.startsWith(weekday)),
      })).filter((group) => group.classes.length > 0),
    [classes],
  )

  const applyTransition = async (
    application: JukuBoardApplication,
    request: StatusChangeRequest,
  ) => {
    const res = await api.juku.applications.transition(application.id, {
      ...request,
      expectedRev: application.rev,
    })
    if (!res.success) {
      // 競合時は最新を取り直す。取り直さないと次の操作も同じ古い rev で送る
      if (res.code === 'conflict') await load()
      return { error: res.error }
    }
    // 成功後の再取得で、開いたままのモーダル・盤面・補欠リストが最新になる
    await load()
    return { error: null }
  }

  const changeRank = async (application: JukuBoardApplication, waitlistRank: number) => {
    const res = await api.juku.applications.patch(application.id, {
      expectedRev: application.rev,
      waitlistRank,
    })
    if (!res.success) setError(res.error)
    else setError(null)
    await load()
  }

  return (
    <div>
      <Header
        title="配席ボード"
        description={
          board
            ? `${board.cohort} 期 ・ 配席 ${seatedTotal} 名 / 空席 ${board.summary.emptySeats}`
            : undefined
        }
        action={
          <Link
            href={board?.cohort ? `/juku?cohort=${encodeURIComponent(board.cohort)}` : '/juku'}
            className="text-xs px-3 py-1.5 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
          >
            一覧へ
          </Link>
        }
      />

      {error && (
        <div className="mb-3 border border-red-200 bg-red-50 rounded px-3 py-2 text-sm text-red-700">
          {error}
        </div>
      )}
      {board && board.summary.overCapacityClasses.length > 0 && (
        <div className="mb-3 border border-red-200 bg-red-50 rounded px-3 py-2 text-sm text-red-700">
          ⚠ 定員超過: {board.summary.overCapacityClasses.join(' / ')}
        </div>
      )}

      {loading && !board && (
        <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-400">
          読み込み中…
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {groups.map((group) => (
          <section key={group.weekday} className="bg-white border border-gray-200 rounded-lg p-3">
            <h2 className="text-sm font-bold text-gray-700 mb-2">{group.weekday}</h2>
            {/*
              クラス列は 1fr で等分すると、曜日あたりのクラス数が増えたときに
              1 列が読めない幅まで潰れる。最小幅を持たせたうえで、収まらない分は
              この曜日カードの中だけを横スクロールさせる (ページ全体は横に伸ばさない)
            */}
            <div className="overflow-x-auto">
              <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${group.classes.length}, minmax(140px, 1fr))` }}>
                {group.classes.map((cls) => (
                  <ClassColumn
                    key={cls.code}
                    cls={cls}
                    cohort={board?.cohort}
                    applications={applications}
                    onOpenEmptySeat={() => setFillTargetCode(cls.code)}
                  />
                ))}
              </div>
            </div>
          </section>
        ))}
      </div>

      {/* 補欠リスト (順位順・グローバル) */}
      <section className="mt-4 bg-white border border-gray-200 rounded-lg p-3">
        <h2 className="text-sm font-bold text-gray-700 mb-2">補欠リスト（順位順）</h2>
        {waitlist.length === 0 ? (
          <p className="text-xs text-gray-400">補欠の方はいません。</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {waitlist.map((application) => {
              const openClass = classes.find(
                (cls) =>
                  cls.emptySeats > 0 &&
                  application.classChoices.some((choice) => classCodeOf(choice) === cls.code),
              )
              return (
                <li key={application.id} className="py-2 flex items-center gap-3 text-sm">
                  <span className="w-6 text-center tabular-nums text-gray-500">
                    {application.waitlistRank}
                  </span>
                  <Link
                    href={boardHref(board?.cohort, { q: application.applicantName ?? '' })}
                    className="w-40 truncate text-gray-800 hover:underline"
                  >
                    {application.applicantName ?? '（氏名なし）'}
                  </Link>
                  <span className="font-mono text-xs text-gray-500">
                    希望{' '}
                    {application.classChoices
                      .map((c) => classCodeOf(c))
                      .filter(Boolean)
                      .join(' › ')}
                  </span>
                  {openClass && (
                    <button
                      onClick={() => setFillTargetCode(openClass.code)}
                      className="text-[11px] px-1.5 py-0.5 rounded border border-green-300 text-green-800 bg-green-50 hover:bg-green-100"
                    >
                      {openClass.code} に空きあり
                    </button>
                  )}
                  {application.waitlistOpt === '希望しない' && (
                    <span className="text-[11px] text-amber-700">⚠ 補欠希望なし</span>
                  )}
                  <div className="ml-auto flex items-center gap-2">
                    <WaitlistRankCell
                      application={application}
                      maxRank={maxRank}
                      onChange={(rank) => void changeRank(application, rank)}
                    />
                    <div className="relative">
                      <button
                        onClick={() =>
                          setPromoting({ application, classCode: openClass?.code ?? null })
                        }
                        className="text-xs px-2 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                      >
                        繰り上げる
                      </button>
                      {promoting?.application.id === application.id && (
                        <StatusChangePopover
                          application={application}
                          classes={classes}
                          canAdminOverride={role === 'owner' || role === 'admin'}
                          presetClassCode={promoting.classCode}
                          onClose={() => setPromoting(null)}
                          onSubmit={(request) => applyTransition(application, request)}
                        />
                      )}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {fillTarget && (
        <SeatFillModal
          cls={fillTarget}
          cohort={board?.cohort}
          waitlist={waitlist}
          classes={classes}
          canAdminOverride={role === 'owner' || role === 'admin'}
          onClose={() => setFillTargetCode(null)}
          onSubmit={applyTransition}
        />
      )}
    </div>
  )
}

function ClassColumn({
  cls,
  cohort,
  applications,
  onOpenEmptySeat,
}: {
  cls: JukuClassStat
  cohort: string | undefined
  applications: JukuBoardApplication[]
  onOpenEmptySeat: () => void
}) {
  const seated = applications.filter((a) => a.classCode === cls.code && isSeated(a))
  // 仮置き = 当選系以外の状態で配席だけある行。4 席の枠外に置く (spec §7.4.2)
  const provisional = applications.filter((a) => a.classCode === cls.code && !isSeated(a))
  const emptySeats = Math.max(0, cls.capacity - seated.length)

  return (
    <div className="border border-gray-200 rounded">
      <div
        className={`px-2 py-1.5 border-b text-xs font-bold ${
          cls.isOver
            ? 'bg-red-50 text-red-700 border-red-200'
            : seated.length >= cls.capacity
              ? 'bg-green-50 text-green-800 border-green-200'
              : 'bg-gray-50 text-gray-700 border-gray-200'
        }`}
      >
        <div>{cls.code}</div>
        <div className="font-normal text-[10px] text-gray-500">{cls.weekdayTime}</div>
        <div className="tabular-nums">
          {seated.length}/{cls.capacity}
          {cls.isOver && ' ⚠'}
        </div>
      </div>

      <div className="divide-y divide-gray-100">
        {seated.map((application, index) => (
          <SeatCell
            key={application.id}
            application={application}
            code={cls.code}
            cohort={cohort}
            isOverflow={index >= cls.capacity}
            overflowIndex={index + 1}
          />
        ))}
        {Array.from({ length: emptySeats }, (_, i) => (
          <button
            key={`empty-${i}`}
            onClick={onOpenEmptySeat}
            className="w-full px-2 py-2 text-[11px] text-gray-400 border-dashed border-t border-gray-200 hover:bg-green-50 hover:text-green-700"
          >
            ＋ 空席
          </button>
        ))}
      </div>

      {provisional.length > 0 && (
        <div className="border-t border-dashed border-gray-300 bg-gray-50 px-2 py-1.5">
          <p className="text-[10px] text-gray-400 mb-1">仮置き（枠外・n/4 に数えません）</p>
          {provisional.map((application) => (
            <div key={application.id} className="text-[11px] text-gray-600 truncate">
              {application.applicantName ?? '（氏名なし）'}（
              {STATUS_SHORT_LABELS[application.status]}）
            </div>
          ))}
        </div>
      )}

      {cls.firstChoicePending > 0 && (
        <Link
          href={boardHref(cohort, {
            choiceClass: cls.code,
            choiceScope: 'first',
            status: 'applied,screening',
          })}
          className="block border-t border-gray-200 px-2 py-1.5 text-[11px] text-gray-500 hover:bg-gray-50 hover:text-green-700"
        >
          第1希望の未決定 {cls.firstChoicePending}
        </Link>
      )}
    </div>
  )
}

function SeatCell({
  application,
  code,
  cohort,
  isOverflow,
  overflowIndex,
}: {
  application: JukuBoardApplication
  code: string
  cohort: string | undefined
  isOverflow: boolean
  overflowIndex: number
}) {
  const rank = choiceRank(application, code)
  return (
    <div className={`px-2 py-1.5 text-[11px] ${isOverflow ? 'bg-red-50 border-l-2 border-red-400' : ''}`}>
      {/* truncate は flex 子の min-width:auto を外さないと効かず、長い氏名が列幅を押し広げる */}
      <div className="flex items-center gap-1 min-w-0">
        {rank ? (
          <span className="shrink-0 text-green-700 font-bold">{['①', '②', '③'][rank - 1] ?? `${rank}`}</span>
        ) : (
          <span className="shrink-0 px-1 rounded text-[9px] bg-amber-100 text-amber-800">希望外</span>
        )}
        <Link
          href={boardHref(cohort, { q: application.applicantName ?? '' })}
          className="min-w-0 truncate text-gray-800 hover:underline"
        >
          {application.applicantName ?? '（氏名なし）'}
        </Link>
      </div>
      <div className="text-[10px] text-gray-500">
        {application.status === 'confirmed'
          ? '✓確定'
          : application.status === 'promoted'
            ? '繰上'
            : '入金待'}
        {isOverflow && <span className="text-red-600"> ⚠ {overflowIndex}人目</span>}
      </div>
    </div>
  )
}

/** 空席起点の繰り上げ (screens §3-4)。書き込みは StatusChangePopover の T8 経路 */
function SeatFillModal({
  cls,
  cohort,
  waitlist,
  classes,
  canAdminOverride,
  onClose,
  onSubmit,
}: {
  cls: JukuClassStat
  cohort: string | undefined
  waitlist: JukuBoardApplication[]
  classes: JukuClassStat[]
  canAdminOverride: boolean
  onClose: () => void
  onSubmit: (
    application: JukuBoardApplication,
    request: StatusChangeRequest,
  ) => Promise<{ error: string | null }>
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  const wantsClass = waitlist.filter((a) =>
    a.classChoices.some((choice) => classCodeOf(choice) === cls.code),
  )
  const others = waitlist.filter(
    (a) => !a.classChoices.some((choice) => classCodeOf(choice) === cls.code),
  )

  // 繰り上げを実行すると席が埋まる。モーダルを開いたままでも、再取得した
  // 充足状態で「もう空いていない」ことが分かるようにする
  const isFull = cls.emptySeats === 0

  const renderRow = (application: JukuBoardApplication, warn: boolean) => (
    <li key={application.id} className="py-2 flex items-center gap-3 text-sm">
      <span className="w-6 text-center tabular-nums text-gray-500">{application.waitlistRank}</span>
      <span className="w-36 truncate text-gray-800">
        {application.applicantName ?? '（氏名なし）'}
      </span>
      <span className="font-mono text-xs text-gray-500">
        希望{' '}
        {application.classChoices
          .map((c) => classCodeOf(c))
          .filter(Boolean)
          .join(' › ')}
      </span>
      <div className="ml-auto relative">
        <button
          disabled={isFull}
          title={isFull ? 'この席は埋まりました' : undefined}
          onClick={() => setOpenId(openId === application.id ? null : application.id)}
          className="text-xs px-2 py-1 rounded border border-green-300 text-green-800 bg-green-50 hover:bg-green-100 disabled:border-gray-200 disabled:text-gray-400 disabled:bg-gray-50"
        >
          この席へ{warn && ' ⚠'}
        </button>
        {openId === application.id && (
          <StatusChangePopover
            application={application}
            classes={classes}
            canAdminOverride={canAdminOverride}
            presetClassCode={cls.code}
            // 開いている間に別の繰り上げで席が埋まることがある。サーバーは
            // 定員超過を止めない仕様 (仮置き運用) なので、UI 側で確定を止める
            blockedReason={
              isFull
                ? `${cls.code} は定員に達しました（${cls.filled}/${cls.capacity}）。この席への繰り上げはできません。`
                : null
            }
            onClose={() => setOpenId(null)}
            onSubmit={(request) => onSubmit(application, request)}
          />
        )}
      </div>
    </li>
  )

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[80vh] flex flex-col">
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-gray-900">
              {cls.code}（{cls.weekdayTime}）の空席に入れる
            </h2>
            <p className="text-xs text-gray-500 tabular-nums">
              現在 {cls.filled}/{cls.capacity} ・ 空席 {cls.emptySeats}
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-lg">
            ×
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {isFull && (
            <p className="mb-3 border border-amber-200 bg-amber-50 rounded px-3 py-2 text-xs text-amber-800">
              このクラスは定員に達しました（{cls.filled}/{cls.capacity}）。
              これ以上の繰り上げはできません。
            </p>
          )}
          {waitlist.length === 0 ? (
            <p className="text-sm text-gray-500">
              補欠の方がいません。選考中の応募者から選びますか？
            </p>
          ) : (
            <>
              <h3 className="text-xs font-bold text-gray-500">
                補欠（{cls.code} を希望に含む）順位順
              </h3>
              <ul className="divide-y divide-gray-100">
                {wantsClass.length === 0 ? (
                  <li className="py-2 text-xs text-gray-400">該当する補欠の方はいません</li>
                ) : (
                  wantsClass.map((a) => renderRow(a, false))
                )}
              </ul>

              {others.length > 0 && (
                <>
                  <h3 className="mt-4 text-xs font-bold text-gray-500">
                    補欠（{cls.code} を希望に含まない）
                  </h3>
                  <ul className="divide-y divide-gray-100">
                    {others.map((a) => renderRow(a, true))}
                  </ul>
                </>
              )}
            </>
          )}

          <Link
            href={boardHref(cohort, { choiceClass: cls.code, status: 'screening' })}
            className="mt-4 inline-block text-xs text-green-700 hover:underline"
          >
            一覧を {cls.code} 希望で絞り込んで開く →
          </Link>
        </div>
      </div>
    </div>
  )
}
