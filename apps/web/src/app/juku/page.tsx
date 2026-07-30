'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import Header from '@/components/layout/header'
import ApplicantTable from '@/components/juku/applicant-table'
import ApplicantDetailPanel from '@/components/juku/detail-panel'
import BulkActionBar from '@/components/juku/bulk-action-bar'
import IntegrityErrorList from '@/components/juku/integrity-error-list'
import SelectionFilterBar from '@/components/juku/filter-bar'
import SelectionSummaryBar from '@/components/juku/summary-bar'
import type { StatusChangeRequest } from '@/components/juku/cells'
import { isDiagnosisSyncStopped } from '@/components/juku/diagnosis-logic'
import { api } from '@/lib/api'
import type {
  JukuBoardApplication,
  JukuBoardParams,
  JukuWriteResult,
  JukuBoardResponse,
  JukuRejectionReasonCode,
  JukuStatus,
  JukuTransitionAction,
} from '@/lib/api'

/** URL に載せるフィルタ。選考会で「この条件のまま共有」ができるようにする */
function readParamsFromUrl(): JukuBoardParams {
  if (typeof window === 'undefined') return {}
  const q = new URLSearchParams(window.location.search)
  const list = (key: string): string[] | undefined => {
    const raw = q.get(key)
    return raw ? raw.split(',').filter(Boolean) : undefined
  }
  const round = q.get('round')
  return {
    cohort: q.get('cohort') ?? undefined,
    round: round === null ? undefined : round === 'all' ? 'all' : Number(round),
    status: list('status'),
    classCode: list('classCode'),
    diagnosis: (q.get('diagnosis') as JukuBoardParams['diagnosis']) ?? undefined,
    linked: (q.get('linked') as JukuBoardParams['linked']) ?? undefined,
    waitlistOpt: (q.get('waitlistOpt') as JukuBoardParams['waitlistOpt']) ?? undefined,
    marks: list('marks'),
    choiceClass: q.get('choiceClass') ?? undefined,
    choiceScope: (q.get('choiceScope') as JukuBoardParams['choiceScope']) ?? undefined,
    q: q.get('q') ?? undefined,
    sort: q.get('sort') ?? undefined,
    includeDuplicateOld: q.get('includeDuplicateOld') === '1',
  }
}

function writeParamsToUrl(params: JukuBoardParams): void {
  if (typeof window === 'undefined') return
  const q = new URLSearchParams()
  const put = (key: string, value: string | undefined) => {
    if (value) q.set(key, value)
  }
  put('cohort', params.cohort)
  put('round', params.round === undefined ? undefined : String(params.round))
  put('status', params.status?.join(','))
  put('classCode', params.classCode?.join(','))
  put('diagnosis', params.diagnosis === 'all' ? undefined : params.diagnosis)
  put('linked', params.linked === 'all' ? undefined : params.linked)
  put('waitlistOpt', params.waitlistOpt === 'all' ? undefined : params.waitlistOpt)
  put('marks', params.marks?.join(','))
  put('choiceClass', params.choiceClass)
  put('choiceScope', params.choiceScope === 'any' ? undefined : params.choiceScope)
  put('q', params.q)
  put('sort', params.sort === 'submitted_desc' ? undefined : params.sort)
  if (params.includeDuplicateOld) q.set('includeDuplicateOld', '1')
  const qs = q.toString()
  window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
}

export default function JukuBoardPage() {
  const [params, setParams] = useState<JukuBoardParams>(() => readParamsFromUrl())
  const [board, setBoard] = useState<JukuBoardResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [role, setRole] = useState<string | null>(null)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [activeId, setActiveId] = useState<string | null>(null)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null)
  const [bulkRunning, setBulkRunning] = useState(false)
  const [bulkNote, setBulkNote] = useState<string | null>(null)
  // `?panel=integrity` で整合エラーパネルを開いた状態で開始する (§8 の導線契約 —
  // ダッシュボードの警告帯から飛んできたとき、一覧が開く保証まで含めて契約にする)
  const [integrityOpen, setIntegrityOpen] = useState(
    () =>
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('panel') === 'integrity',
  )
  const lastCheckedIndex = useRef<number | null>(null)

  useEffect(() => {
    setRole(localStorage.getItem('lh_staff_role'))
  }, [])

  const canManage = role === 'owner' || role === 'admin'

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await api.juku.applications.list(params)
      if (res.success) setBoard(res.data)
      else setLoadError(res.error ?? '読み込みに失敗しました')
    } catch {
      setLoadError('読み込みに失敗しました')
    } finally {
      setLoading(false)
    }
  }, [params])

  useEffect(() => {
    void load()
    writeParamsToUrl(params)
  }, [load, params])

  const applications = board?.applications ?? []
  const classes = board?.classes ?? []
  // 補欠順位は期全体で 1 本のグローバル順位 (screens §1-6)。梯子には重複(旧) の
  // 行も並ぶので、件数ではなくサーバーが返す実際の最大順位を端の判定に使う
  const maxRank = board?.summary.maxWaitlistRank ?? 0
  const rounds = useMemo(
    () => [...new Set(applications.map((a) => a.round))].sort((a, b) => a - b),
    [applications],
  )

  const activeIndex = applications.findIndex((a) => a.id === activeId)
  const activeApplication = activeIndex >= 0 ? applications[activeIndex] : null

  const patch = (next: Partial<JukuBoardParams>) => setParams((prev) => ({ ...prev, ...next }))

  // ─── 行内の書き込み。楽観更新はしない (保存できていないのに変わって見えるのが最悪) ───

  const runRowWrite = async (
    application: JukuBoardApplication,
    fn: () => Promise<JukuWriteResult<unknown>>,
  ): Promise<{ error: string | null }> => {
    setSavingId(application.id)
    setRowError(null)
    try {
      const res = await fn()
      if (res.success) {
        await load()
        return { error: null }
      }
      // 楽観競合はサーバーが最新状態を同梱して返す。行の値を取り直さないと
      // 次の操作も同じ古い rev で送ることになり、何度でも失敗する
      const message =
        res.code === 'conflict'
          ? '他の操作と競合しました。最新の状態に更新しました。内容を確認して再実行してください'
          : res.error
      setRowError({ id: application.id, message })
      if (res.code === 'conflict') await load()
      return { error: message }
    } finally {
      setSavingId(null)
    }
  }

  const handleStatusChange = (
    application: JukuBoardApplication,
    request: StatusChangeRequest,
  ) =>
    runRowWrite(application, () =>
      api.juku.applications.transition(application.id, {
        ...request,
        expectedRev: application.rev,
      }),
    )

  const handleSeatChange = (application: JukuBoardApplication, classCode: string | null) => {
    void runRowWrite(application, () =>
      api.juku.applications.patch(application.id, {
        expectedRev: application.rev,
        classCode,
      }),
    )
  }

  const handleRankChange = (application: JukuBoardApplication, waitlistRank: number) => {
    void runRowWrite(application, () =>
      api.juku.applications.patch(application.id, {
        expectedRev: application.rev,
        waitlistRank,
      }),
    )
  }

  // ─── 一括操作 ───

  const selected = applications.filter((a) => selectedIds.has(a.id))

  const runBulk = async (
    action: JukuTransitionAction,
    rejectionReason?: JukuRejectionReasonCode,
  ) => {
    setBulkRunning(true)
    setBulkNote(null)
    try {
      const res = await api.juku.applications.bulkTransition({
        action,
        rejectionReason,
        targets: selected.map((a) => ({ id: a.id, expectedRev: a.rev })),
      })
      if (res.success) {
        setSelectedIds(new Set())
      } else if (res.code === 'ineligible_targets') {
        // 全件拒否モデル。1 件も実行していないので、対象外だけを選択に残して
        // 「どれが弾かれたか」を画面で追えるようにする
        const ineligible = (res.data as { ineligible?: Array<{ id: string }> } | undefined)
          ?.ineligible
        if (ineligible?.length) setSelectedIds(new Set(ineligible.map((i) => i.id)))
        setBulkNote(res.error)
      } else if (res.code === 'conflict') {
        // 途中停止。適用済みと未適用の内訳を出さないと、何が変わったのか
        // 履歴を見に行かないと分からなくなる
        const detail = res.data as
          | { applied?: string[]; conflicted?: string; remaining?: string[] }
          | undefined
        const applied = detail?.applied?.length ?? 0
        const remaining = detail?.remaining?.length ?? 0
        setBulkNote(
          `${applied} 件を適用したところで競合しました。未適用は ${remaining + 1} 件です。` +
            '最新の状態を確認して残りを再実行してください',
        )
        const pending = [...(detail?.conflicted ? [detail.conflicted] : []), ...(detail?.remaining ?? [])]
        setSelectedIds(new Set(pending))
      } else {
        setBulkNote(res.error)
      }
    } finally {
      setBulkRunning(false)
      await load()
    }
  }

  const toggleSelect = (id: string, shiftKey: boolean) => {
    const index = applications.findIndex((a) => a.id === id)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      const anchor = lastCheckedIndex.current
      // 起点が現在の行数に収まっているときだけ範囲選択にする。フィルタで行が
      // 縮んだ後の起点は別の行を指すので、範囲ではなく単独選択として扱う
      if (shiftKey && anchor !== null && anchor >= 0 && anchor < applications.length) {
        const [from, to] = [anchor, index].sort((a, b) => a - b)
        for (let i = from; i <= to; i++) next.add(applications[i].id)
      } else if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
    lastCheckedIndex.current = index
  }

  // 表示中の行が入れ替わったら範囲選択の起点は意味を失う
  useEffect(() => {
    lastCheckedIndex.current = null
  }, [params])

  // ─── キーボードでの前後移動 (入力要素にフォーカスがある間は無効) ───

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (activeIndex < 0) return
      e.preventDefault()
      const next = e.key === 'ArrowUp' ? activeIndex - 1 : activeIndex + 1
      if (next >= 0 && next < applications.length) setActiveId(applications[next].id)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [activeIndex, applications])

  const jumpToDuplicate = (application: JukuBoardApplication) => {
    if (!application.duplicateOf) return
    // 相手が重複(旧) で既定非表示なら、トグルを ON にしてから移動する
    if (!applications.some((a) => a.id === application.duplicateOf)) {
      patch({ includeDuplicateOld: true })
    }
    setActiveId(application.duplicateOf)
  }

  return (
    <div>
      <Header
        title="志望校選び塾 選考"
        description={board ? `${board.cohort} 期の応募一覧` : undefined}
        action={
          <div className="flex items-center gap-2">
            {(board?.cohorts.length ?? 0) > 1 && (
              <select
                value={params.cohort ?? board?.cohort ?? ''}
                onChange={(e) => patch({ cohort: e.target.value })}
                className="text-xs border border-gray-300 rounded px-2 py-1.5 bg-white"
              >
                {board?.cohorts.map((cohort) => (
                  <option key={cohort} value={cohort}>
                    {cohort} 期
                  </option>
                ))}
              </select>
            )}
            <Link
              href={
                board?.cohort ? `/juku/seats?cohort=${encodeURIComponent(board.cohort)}` : '/juku/seats'
              }
              className="text-xs px-3 py-1.5 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
            >
              配席ボード
            </Link>
          </div>
        }
      />

      {loadError && (
        <div className="mb-3 border border-red-200 bg-red-50 rounded px-3 py-2 text-sm text-red-700">
          {loadError}
        </div>
      )}

      {/* 診断連携の帯は「キーが存在し、停止している」ときだけ出す (§2.3) */}
      {isDiagnosisSyncStopped(board?.diagnosisSyncStatus ?? null) && (
        <div className="mb-3 border border-amber-200 bg-amber-50 rounded px-3 py-2 text-xs text-amber-800">
          診断結果の連携が停止しています。他の情報は最新です。
        </div>
      )}

      {board && (
        <>
          <SelectionSummaryBar
            board={board}
            canManage={canManage}
            onFilterStatus={(status: JukuStatus) => patch({ status: [status] })}
            onFilterUnlinked={() => patch({ linked: 'unlinked' })}
            onFilterClass={(code) => patch({ classCode: [code] })}
            onOpenIntegrity={() => setIntegrityOpen(true)}
          />

          <SelectionFilterBar
            params={params}
            classes={classes}
            rounds={rounds}
            total={board.total}
            filtered={board.filtered}
            onChange={patch}
            onClear={() => setParams({ cohort: params.cohort })}
          />
        </>
      )}

      <div className="flex gap-4 items-start">
        <main className="flex-1 min-w-0">
          {loading && !board ? (
            <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-400">
              読み込み中…
            </div>
          ) : board && board.summary.total === 0 ? (
            <div className="bg-white border border-gray-200 rounded-lg p-10 text-center text-sm text-gray-500">
              <p>
                まだ応募がありません。応募フォームが LINE
                に配信されると、ここに応募者が並びます。
              </p>
              <Link href="/form-submissions" className="mt-2 inline-block text-green-700 hover:underline">
                フォーム設定を見る
              </Link>
            </div>
          ) : (
            <ApplicantTable
              applications={applications}
              classes={classes}
              maxRank={maxRank}
              selectedIds={selectedIds}
              activeId={activeId}
              canAdminOverride={canManage}
              savingId={savingId}
              errorId={rowError}
              showRoundBadge={rounds.length > 1}
              onToggleSelect={toggleSelect}
              onToggleSelectAll={() =>
                setSelectedIds((prev) =>
                  prev.size === applications.length
                    ? new Set()
                    : new Set(applications.map((a) => a.id)),
                )
              }
              onSelectRow={setActiveId}
              onStatusChange={handleStatusChange}
              onSeatChange={handleSeatChange}
              onRankChange={handleRankChange}
              onJumpToDuplicate={jumpToDuplicate}
            />
          )}

          <BulkActionBar
            selected={selected}
            running={bulkRunning}
            failureNote={bulkNote}
            onRun={(action, reason) => void runBulk(action, reason)}
            onClear={() => setSelectedIds(new Set())}
            onShowIneligible={(ids) => setSelectedIds(new Set(ids))}
          />
        </main>

        {activeApplication && (
          <ApplicantDetailPanel
            key={activeApplication.id}
            application={activeApplication}
            classes={classes}
            maxRank={maxRank}
            position={{ index: activeIndex, total: applications.length }}
            canManage={canManage}
            onClose={() => setActiveId(null)}
            onPrev={() => activeIndex > 0 && setActiveId(applications[activeIndex - 1].id)}
            onNext={() =>
              activeIndex < applications.length - 1 &&
              setActiveId(applications[activeIndex + 1].id)
            }
            onStatusChange={handleStatusChange}
            onSeatChange={handleSeatChange}
            onRankChange={handleRankChange}
            onChanged={() => void load()}
          />
        )}
      </div>

      {integrityOpen && board && (
        <IntegrityErrorList
          cohort={board.cohort}
          canManage={canManage}
          onClose={() => setIntegrityOpen(false)}
          onResolved={() => void load()}
        />
      )}
    </div>
  )
}
