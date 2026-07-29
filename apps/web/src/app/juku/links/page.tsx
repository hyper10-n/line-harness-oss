'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import Header from '@/components/layout/header'
import {
  AnswerPreview,
  ApplicationCandidateSearch,
  DiagnosisPreview,
  EmptyResolverState,
  FriendCandidateSearch,
  LinkConfirmDialog,
  LinkResolverTabs,
  ResolverPreview,
  UnlinkedApplicationList,
  UnmatchedDiagnosisList,
} from '@/components/juku/link-panels'
import { isDiagnosisSyncStopped } from '@/components/juku/diagnosis-logic'
import {
  filterDiagnosisForApplication,
  initialApplicationQuery,
  initialFriendQuery,
  matchApplicationCandidates,
  preselectDiagnosisFor,
  rankFriendCandidates,
  unlinkedApplications,
  type RankedApplicationCandidate,
  type RankedFriendCandidate,
} from '@/components/juku/links-logic'
import { api } from '@/lib/api'
import type {
  JukuBoardApplication,
  JukuBoardResponse,
  JukuFriendCandidate,
  JukuUnmatchedDiagnosis,
} from '@/lib/api'

// 紐づけ解消 (UC5 / screens §5)。左に「解消したいもの」・右に「候補」の 2 ペイン。
// 誤紐づけが別人の当落通知に直結するため owner / admin 限定 (spec §3)。

type Tab = 'applications' | 'diagnosis'

type PendingLink =
  | { kind: 'friend'; application: JukuBoardApplication; candidate: RankedFriendCandidate }
  | {
      kind: 'diagnosis'
      diagnosis: JukuUnmatchedDiagnosis
      candidate: RankedApplicationCandidate
    }

type Preview =
  | { kind: 'answers'; title: string; answers: Record<string, unknown> }
  | { kind: 'diagnosis'; title: string; result: JukuUnmatchedDiagnosis }

export default function JukuLinksPage() {
  const [role, setRole] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('applications')
  const [cohort, setCohort] = useState<string | null>(null)
  const [board, setBoard] = useState<JukuBoardResponse | null>(null)
  const [unmatched, setUnmatched] = useState<JukuUnmatchedDiagnosis[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [fromNotifications, setFromNotifications] = useState(false)

  const [selectedApplicationId, setSelectedApplicationId] = useState<string | null>(null)
  const [selectedDiagnosisId, setSelectedDiagnosisId] = useState<string | null>(null)
  const [friendQuery, setFriendQuery] = useState('')
  const [friendCandidates, setFriendCandidates] = useState<JukuFriendCandidate[]>([])
  const [searchingFriends, setSearchingFriends] = useState(false)
  const [applicationQuery, setApplicationQuery] = useState('')

  const [pending, setPending] = useState<PendingLink | null>(null)
  const [pendingError, setPendingError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  /** 応募起点モードの絞り込み対象 (screens §5-1)。解除すると全件に戻る */
  const [originApplication, setOriginApplication] = useState<JukuBoardApplication | null>(null)
  /** 競合後に確認ダイアログの対象を最新へ差し替えるための待ち行列 */
  const [pendingRefreshId, setPendingRefreshId] = useState<string | null>(null)

  /** 応募起点で開かれたとき (screens §5-1 / §5-4) に最初に選ぶ応募 */
  const initialApplicationRef = useRef<string | null>(null)

  useEffect(() => {
    setRole(localStorage.getItem('lh_staff_role'))
    const params = new URLSearchParams(window.location.search)
    const fromUrl = params.get('cohort')
    if (fromUrl) setCohort(fromUrl)
    if (params.get('tab') === 'diagnosis') setTab('diagnosis')
    initialApplicationRef.current = params.get('application')
    setFromNotifications(params.get('from') === 'notifications')
  }, [])

  /** 取得の発行順。期・トグルを続けて切り替えても古い応答で上書きしない */
  const boardSeq = useRef(0)
  const poolSeq = useRef(0)

  // 期は「サーバー既定 (最新の期)」を初回応答で確定させる。cohort を依存に取ると
  // 確定した瞬間に取得関数が作り直され、同じ内容をもう一度取りに行ってしまう
  const cohortRef = useRef<string | null>(null)
  cohortRef.current = cohort

  const loadBoard = useCallback(async (): Promise<boolean> => {
    const seq = ++boardSeq.current
    try {
      const current = cohortRef.current
      const res = await api.juku.applications.list(current ? { cohort: current } : {})
      if (seq !== boardSeq.current) return false
      if (res.success) {
        setBoard(res.data)
        setCohort((value) => value ?? res.data.cohort)
        return true
      }
      setError('応募の読み込みに失敗しました')
      return false
    } catch {
      if (seq === boardSeq.current) setError('応募の読み込みに失敗しました')
      return false
    }
  }, [])

  const archivedRef = useRef(false)
  archivedRef.current = showArchived

  const loadPool = useCallback(async (): Promise<boolean> => {
    const seq = ++poolSeq.current
    try {
      const res = await api.juku.diagnosis.unmatched(archivedRef.current)
      if (seq !== poolSeq.current) return false
      if (res.success) {
        setUnmatched(res.data.results)
        return true
      }
      setError('診断結果の読み込みに失敗しました')
      return false
    } catch {
      if (seq === poolSeq.current) setError('診断結果の読み込みに失敗しました')
      return false
    }
  }, [])

  useEffect(() => {
    if (role === null || role === 'staff') return
    setLoading(true)
    void Promise.all([loadBoard(), loadPool()]).finally(() => setLoading(false))
  }, [role, loadBoard, loadPool])

  // 対象外の表示切替はプールだけ取り直す (板は変わらない)
  const archivedInitialized = useRef(false)
  useEffect(() => {
    if (!archivedInitialized.current) {
      archivedInitialized.current = true
      return
    }
    void loadPool()
  }, [showArchived, loadPool])

  const applications = useMemo(() => board?.applications ?? [], [board])
  const unlinked = useMemo(() => unlinkedApplications(applications), [applications])

  const selectedApplication = useMemo(
    () => applications.find((a) => a.id === selectedApplicationId) ?? null,
    [applications, selectedApplicationId],
  )
  const selectedDiagnosis = useMemo(
    () => unmatched.find((d) => d.id === selectedDiagnosisId) ?? null,
    [unmatched, selectedDiagnosisId],
  )

  // 応募起点の遷移 (通知画面の「紐づけを解消する」・詳細パネルの「紐づけ画面で
  // 確認する」)。該当の応募を選択済みにして開く
  useEffect(() => {
    const initialId = initialApplicationRef.current
    // 両方の取得が終わってから選ぶ。応募だけ届いた時点で走ると、診断プールが
    // まだ空で「候補なし」と判断してしまう
    if (!initialId || loading || applications.length === 0) return
    const application = applications.find((a) => a.id === initialId)
    initialApplicationRef.current = null
    if (!application) return

    if (application.friendId === null) {
      setTab('applications')
      selectApplication(application)
      return
    }
    // 友だちは付いている = 解消したいのは診断側。左ペインを当該応募の候補で
    // 絞り込み、最上位を選択済みにする (screens §5-1 応募起点モード)
    setTab('diagnosis')
    setOriginApplication(application)
    const candidate = preselectDiagnosisFor(unmatched, application)
    if (candidate) selectDiagnosis(candidate)
    setApplicationQuery(application.applicantName ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applications, unmatched, loading])

  // 競合で取り直した後、確認ダイアログが握っている応募を最新に差し替える。
  // rev が古いままだと再試行も 409 になり、diagnosis が動いていれば差し替え警告
  // (willReplace) も出し直す必要がある
  useEffect(() => {
    if (!pendingRefreshId) return
    const latest = applications.find((a) => a.id === pendingRefreshId)
    setPendingRefreshId(null)
    if (!latest) {
      // 対象が消えた (別ラウンドへ移動・重複扱い等)。ダイアログと一緒にエラーも
      // 畳むと理由が残らないので、画面側のエラー表示に引き継ぐ
      closePendingWithError(pendingError ?? '対象の応募が一覧から外れました')
      return
    }
    setPending((current) => {
      if (!current) return current
      if (current.kind === 'friend') return { ...current, application: latest }
      return {
        ...current,
        candidate: {
          ...current.candidate,
          application: latest,
          willReplace: latest.diagnosis !== null,
        },
      }
    })
  }, [applications, pendingRefreshId])

  /** 友だち候補の検索。サーバーが応募の OA でスコープする (別 OA への誤紐づけ防止) */
  const friendSeq = useRef(0)
  const searchFriends = useCallback(async (applicationId: string, query: string) => {
    const seq = ++friendSeq.current
    if (!query.trim()) {
      // 検索中に入力を空にした経路。ここで下ろさないと、先行の応答は seq 違いで
      // 無視されるため「検索中…」が消えないまま残る
      setSearchingFriends(false)
      setFriendCandidates([])
      return
    }
    setSearchingFriends(true)
    try {
      const res = await api.juku.friendCandidates(applicationId, query)
      if (seq !== friendSeq.current) return
      setFriendCandidates(res.success ? res.data.candidates : [])
    } catch {
      if (seq === friendSeq.current) setFriendCandidates([])
    } finally {
      if (seq === friendSeq.current) setSearchingFriends(false)
    }
  }, [])

  function selectApplication(application: JukuBoardApplication) {
    setSelectedApplicationId(application.id)
    setPreview(null)
    const query = initialFriendQuery(application)
    setFriendQuery(query)
    void searchFriends(application.id, query)
  }

  function selectDiagnosis(result: JukuUnmatchedDiagnosis) {
    setSelectedDiagnosisId(result.id)
    setPreview(null)
    setApplicationQuery(initialApplicationQuery(result))
  }

  const rankedFriends = useMemo(
    () =>
      selectedApplication
        ? rankFriendCandidates(friendCandidates, {
            applicantName: selectedApplication.applicantName,
            furigana: selectedApplication.furigana,
          })
        : [],
    [friendCandidates, selectedApplication],
  )

  const rankedApplications = useMemo(
    () =>
      selectedDiagnosis
        ? matchApplicationCandidates(applications, {
            query: applicationQuery,
            friendId: selectedDiagnosis.friendId,
          })
        : [],
    [applications, applicationQuery, selectedDiagnosis],
  )

  /** プレビューの発行順。続けて開いたとき、古い応答が新しい回答を上書きしない */
  const previewSeq = useRef(0)

  const openAnswers = async (application: JukuBoardApplication) => {
    const seq = ++previewSeq.current
    const title = `${application.applicantName ?? '応募'} の回答`
    setPreview({ kind: 'answers', title, answers: {} })
    try {
      const res = await api.juku.applications.get(application.id)
      if (seq !== previewSeq.current) return
      if (res.success) setPreview({ kind: 'answers', title, answers: res.data.answers })
    } catch {
      if (seq === previewSeq.current) setError('回答の読み込みに失敗しました')
    }
  }

  const openDiagnosisPreview = (result: JukuUnmatchedDiagnosis) => {
    previewSeq.current += 1
    setPreview({ kind: 'diagnosis', title: '診断の内容', result })
  }

  /** 最新を取り直せないときはダイアログを閉じる (古い状態での再試行ループを作らない) */
  const closePendingWithError = (message: string) => {
    setPending(null)
    setPendingError(null)
    setError(message)
  }

  const runLink = async () => {
    if (!pending) return
    setBusy(true)
    setPendingError(null)
    try {
      if (pending.kind === 'friend') {
        const res = await api.juku.applications.linkFriend(pending.application.id, {
          friendId: pending.candidate.id,
          expectedRev: pending.application.rev,
        })
        if (!res.success) {
          setPendingError(res.error)
          // 楽観競合なら手元の rev が古い。取り直したうえで確認ダイアログの対象も
          // 最新の応募に差し替える (古い rev のまま再試行させない)
          // 取り直せなければ古い rev のままなので、再試行の入口ごと閉じる
          if (res.code === 'conflict') {
            if (await loadBoard()) setPendingRefreshId(pending.application.id)
            else closePendingWithError(res.error)
          }
          return
        }
        setNotice(
          `${pending.application.applicantName ?? '応募'} を ${
            pending.candidate.displayName ?? 'LINE 友だち'
          } に紐づけました`,
        )
        setSelectedApplicationId(null)
        setFriendCandidates([])
        await loadBoard()
      } else {
        // 差し替え確認の CAS。画面が「現在この診断が付いている」と認識した値を
        // そのまま送り、ずれていればサーバーが 409 を返す
        const res = await api.juku.diagnosis.link(
          pending.diagnosis.id,
          pending.candidate.application.id,
          pending.candidate.application.diagnosis?.id ?? null,
        )
        if (!res.success) {
          setPendingError(res.error)
          // 現在診断が動いていた。取り直して確認ダイアログの警告を出し直す
          // どちらか一方でも取り直せなければ、警告を出し直す材料が揃わない
          if (res.code === 'conflict') {
            const [poolOk, boardOk] = await Promise.all([loadPool(), loadBoard()])
            if (poolOk && boardOk) setPendingRefreshId(pending.candidate.application.id)
            else closePendingWithError(res.error)
          }
          return
        }
        setNotice(
          res.data.replaced
            ? '診断結果を紐づけました（旧結果は過去受診として残ります）'
            : '診断結果を紐づけました',
        )
        setSelectedDiagnosisId(null)
        await Promise.all([loadPool(), loadBoard()])
      }
      setPending(null)
    } catch {
      setPendingError('紐づけに失敗しました')
    } finally {
      setBusy(false)
    }
  }

  const changeArchive = async (result: JukuUnmatchedDiagnosis, archive: boolean) => {
    setBusyId(result.id)
    setError(null)
    try {
      const res = archive
        ? await api.juku.diagnosis.archive(result.id)
        : await api.juku.diagnosis.unarchive(result.id)
      if (!res.success) setError(res.error)
      else {
        if (selectedDiagnosisId === result.id) setSelectedDiagnosisId(null)
        // 一覧のバッジ件数とタブの残件はどちらも board のサマリー由来。プールだけ
        // 取り直すと、左の一覧が減ったのにバッジが処分前の数のまま残る
        await Promise.all([loadPool(), loadBoard()])
      }
    } catch {
      setError(archive ? '対象外にできませんでした' : '未突合に戻せませんでした')
    } finally {
      setBusyId(null)
    }
  }

  if (role === 'staff') {
    return (
      <div>
        <Header title="紐づけの解消" />
        <div className="p-6">
          <p className="text-sm text-gray-700">この画面を開く権限がありません（owner / admin 限定）</p>
          <Link href="/juku" className="text-xs underline text-green-800">
            選考ボードへ
          </Link>
        </div>
      </div>
    )
  }

  const bothEmpty = unlinked.length === 0 && unmatched.length === 0 && !showArchived
  const syncStopped = isDiagnosisSyncStopped(board?.diagnosisSyncStatus ?? null)
  // 応募起点で開いたときだけ左ペインを当該応募の候補に絞る (§5-1)
  const visibleDiagnosis = originApplication
    ? filterDiagnosisForApplication(unmatched, originApplication)
    : unmatched

  return (
    <div>
      <Header title="紐づけの解消" />
      <div className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <LinkResolverTabs
            tab={tab}
            unlinkedCount={unlinked.length}
            // 対象外表示に切り替えても残件数は変わらない。バッジはサマリーの
            // 未突合件数 (対象外を除いた総数) を出す
            unmatchedCount={board?.summary.unmatchedDiagnosisCount ?? unmatched.length}
            onChange={(next) => {
              setTab(next)
              setPreview(null)
            }}
          />
          <div className="flex items-center gap-3">
            {cohort && <span className="text-xs text-gray-500">{cohort}</span>}
            {fromNotifications && (
              <Link
                href={`/juku/notifications${cohort ? `?cohort=${encodeURIComponent(cohort)}` : ''}`}
                className="text-xs underline text-green-800"
              >
                通知に戻る
              </Link>
            )}
            <Link
              href={`/juku${cohort ? `?cohort=${encodeURIComponent(cohort)}` : ''}`}
              className="text-xs underline text-green-800"
            >
              選考ボードへ
            </Link>
          </div>
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
        {notice && <p className="text-sm text-green-800">{notice}</p>}
        {loading && <p className="text-sm text-gray-500">読み込み中…</p>}

        {/* 解消済みでもペインは畳まない。対象外の取り消し (未突合に戻す) は
            左ペインのトグルからしか辿れず、閉じると到達できなくなる (§5-3) */}
        {!loading && bothEmpty && <EmptyResolverState />}
        {!loading && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
              <p className="px-2.5 py-1.5 text-xs font-bold text-gray-500 border-b border-gray-100">
                {tab === 'applications' ? '応募（LINE 友だち未特定）' : '診断結果（応募に未紐づけ）'}
              </p>
              {tab === 'applications' ? (
                <UnlinkedApplicationList
                  applications={unlinked}
                  selectedId={selectedApplicationId}
                  onSelect={selectApplication}
                  onPreview={(application) => void openAnswers(application)}
                />
              ) : (
                <>
                  {originApplication && (
                    <div className="px-2.5 py-1.5 bg-green-50 border-b border-green-100 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-green-900 truncate">
                        {originApplication.applicantName ?? '応募'} さんの候補で絞り込み中
                      </span>
                      <button
                        type="button"
                        onClick={() => setOriginApplication(null)}
                        className="shrink-0 text-[11px] underline text-green-800"
                      >
                        絞り込みを解除
                      </button>
                    </div>
                  )}
                  <UnmatchedDiagnosisList
                    results={visibleDiagnosis}
                    selectedId={selectedDiagnosisId}
                    busyId={busyId}
                    showArchived={showArchived}
                    syncStopped={syncStopped}
                    onSelect={selectDiagnosis}
                    onPreview={openDiagnosisPreview}
                    onArchive={(result) => void changeArchive(result, true)}
                    onUnarchive={(result) => void changeArchive(result, false)}
                    onToggleArchived={(value) => {
                      setShowArchived(value)
                      setSelectedDiagnosisId(null)
                    }}
                  />
                </>
              )}
            </div>

            <div className="space-y-3">
              <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
                <p className="px-2.5 py-1.5 text-xs font-bold text-gray-500 border-b border-gray-100">
                  {tab === 'applications' ? '友だちの候補' : '応募の候補'}
                </p>
                {tab === 'applications' ? (
                  <FriendCandidateSearch
                    query={friendQuery}
                    candidates={rankedFriends}
                    searching={searchingFriends}
                    application={selectedApplication}
                    busy={busy}
                    onQueryChange={(value) => {
                      setFriendQuery(value)
                      if (selectedApplication) void searchFriends(selectedApplication.id, value)
                    }}
                    onLink={(candidate) => {
                      if (!selectedApplication) return
                      setPendingError(null)
                      setPending({ kind: 'friend', application: selectedApplication, candidate })
                    }}
                  />
                ) : (
                  <ApplicationCandidateSearch
                    query={applicationQuery}
                    candidates={rankedApplications}
                    diagnosis={selectedDiagnosis}
                    busy={busy}
                    onQueryChange={setApplicationQuery}
                    onLink={(candidate) => {
                      if (!selectedDiagnosis) return
                      setPendingError(null)
                      setPending({ kind: 'diagnosis', diagnosis: selectedDiagnosis, candidate })
                    }}
                    onPreview={(application) => void openAnswers(application)}
                  />
                )}
              </div>

              {preview && (
                <ResolverPreview title={preview.title} onClose={() => setPreview(null)}>
                  {preview.kind === 'answers' ? (
                    <AnswerPreview answers={preview.answers} />
                  ) : (
                    <DiagnosisPreview result={preview.result} />
                  )}
                </ResolverPreview>
              )}
            </div>
          </div>
        )}
      </div>

      {pending && (
        <LinkConfirmDialog
          /* 競合で対象が差し替わったら作り直す — 前回のチェック済み状態を
             引き継ぐと、新しく出た差し替え警告を確認せずに実行できてしまう */
          key={
            pending.kind === 'friend'
              ? `friend-${pending.application.id}-${pending.application.rev}`
              : `diagnosis-${pending.diagnosis.id}-${pending.candidate.application.id}-${
                  pending.candidate.application.diagnosis?.id ?? 'none'
                }`
          }
          title={pending.kind === 'friend' ? 'この応募を紐づけます' : 'この応募に紐づけます'}
          message={
            pending.kind === 'friend'
              ? `この応募が ${
                  pending.candidate.displayName ?? 'この友だち'
                } さんの LINE と結びつきます。以後この方に通知が届くようになります。`
              : `${
                  pending.candidate.application.applicantName ?? 'この応募'
                } の診断結果として登録します。`
          }
          warning={
            pending.kind === 'diagnosis' && pending.candidate.willReplace
              ? '⚠ 既存の診断結果と差し替えになります（旧結果はこの応募の過去受診として残ります）'
              : null
          }
          requireAcknowledge={pending.kind === 'diagnosis' && pending.candidate.willReplace}
          busy={busy}
          error={pendingError}
          confirmLabel="紐づける"
          onConfirm={() => void runLink()}
          onCancel={() => {
            setPending(null)
            setPendingError(null)
          }}
        />
      )}
    </div>
  )
}
