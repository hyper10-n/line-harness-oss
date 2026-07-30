'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { Tag } from '@line-crm/shared'
import { api } from '@/lib/api'
import type { FriendListItem } from '@/lib/api'
import Header from '@/components/layout/header'
import FriendListTable from '@/components/friends/friend-list-table'
import CcPromptButton from '@/components/cc-prompt-button'
import { useAccount } from '@/contexts/account-context'

const ccPrompts = [
  {
    title: '友だちのセグメント分析',
    prompt: `友だち一覧のデータを分析してください。
1. タグ別の友だち数を集計
2. アクティブ率の高いセグメントを特定
3. エンゲージメントが低い層への施策を提案
レポート形式で出力してください。`,
  },
  {
    title: 'タグ一括管理',
    prompt: `友だちのタグを一括管理してください。
1. 未タグの友だちを特定
2. 行動履歴に基づいたタグ付け提案
3. 不要タグの整理
作業手順を示してください。`,
  },
]

const PAGE_SIZE = 20

/** 複合タグ絞り込みの上限。サーバー (worker §9) と同じ 10 件 */
const MAX_TAG_FILTER = 10

type SortMode = 'recent' | 'oldest'
type ResponseFilter = 'all' | 'unhandled'

type UrlFilter = {
  accountId: string | null
  tagId: string
  tagIdsAll: string[]
  tagIdsNone: string[]
}

/**
 * URL から絞り込みを読む。集客ダッシュボードの段クリックはこの形で開く
 * (`/friends?lineAccountId=..&tagIdsAll=..&tagIdsNone=..` — 実装要件定義書 §8)。
 */
function readUrlFilter(): UrlFilter {
  if (typeof window === 'undefined') {
    return { accountId: null, tagId: '', tagIdsAll: [], tagIdsNone: [] }
  }
  const query = new URLSearchParams(window.location.search)
  const list = (key: string): string[] =>
    (query.get(key) ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, MAX_TAG_FILTER)
  return {
    accountId: query.get('lineAccountId'),
    tagId: query.get('tagId') ?? '',
    tagIdsAll: list('tagIdsAll'),
    tagIdsNone: list('tagIdsNone'),
  }
}

function writeUrlFilter(filter: UrlFilter): void {
  if (typeof window === 'undefined') return
  const query = new URLSearchParams()
  if (filter.accountId) query.set('lineAccountId', filter.accountId)
  if (filter.tagId) query.set('tagId', filter.tagId)
  if (filter.tagIdsAll.length > 0) query.set('tagIdsAll', filter.tagIdsAll.join(','))
  if (filter.tagIdsNone.length > 0) query.set('tagIdsNone', filter.tagIdsNone.join(','))
  const qs = query.toString()
  window.history.replaceState(
    null,
    '',
    qs ? `${window.location.pathname}?${qs}` : window.location.pathname,
  )
}

export default function FriendsPage() {
  const { selectedAccountId } = useAccount()
  const [friends, setFriends] = useState<FriendListItem[]>([])
  const [allTags, setAllTags] = useState<Tag[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [hasNextPage, setHasNextPage] = useState(false)
  const initialUrlFilter = useRef<UrlFilter>(readUrlFilter())
  const [selectedTagId, setSelectedTagId] = useState(initialUrlFilter.current.tagId)
  // 「含む」/「含まない」の複合条件。ダッシュボード導線から URL で渡ってくる
  const [tagIdsAll, setTagIdsAll] = useState<string[]>(initialUrlFilter.current.tagIdsAll)
  const [tagIdsNone, setTagIdsNone] = useState<string[]>(initialUrlFilter.current.tagIdsNone)
  /**
   * URL の `lineAccountId` は AccountContext の選択より優先する (§9) —
   * 別 OA を選択中にダッシュボードの導線を開くと、正しいタグでも別集合が出るため。
   * ヘッダーで OA を切り替えたらこの指定は捨てる。
   */
  const [accountOverride, setAccountOverride] = useState<string | null>(
    initialUrlFilter.current.accountId,
  )
  const [searchInput, setSearchInput] = useState('')
  const [searchSubmitted, setSearchSubmitted] = useState('')
  const [sortMode, setSortMode] = useState<SortMode>('recent')
  const [responseFilter, setResponseFilter] = useState<ResponseFilter>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const effectiveAccountId = accountOverride ?? selectedAccountId

  const loadTags = useCallback(async () => {
    try {
      const res = await api.tags.list()
      if (res.success) setAllTags(res.data)
    } catch {
      // Non-blocking — tags used for filter
    }
  }, [])

  const loadFriends = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api.friends.list({
        offset: String((page - 1) * PAGE_SIZE),
        limit: PAGE_SIZE,
        tagId: selectedTagId || undefined,
        accountId: effectiveAccountId || undefined,
        search: searchSubmitted || undefined,
        includeChatStatus: true,
        sort: sortMode,
        handled: responseFilter === 'unhandled' ? 'unhandled' : undefined,
        tagIdsAll,
        tagIdsNone,
      })
      if (res.success) {
        setFriends(res.data.items)
        setTotal(res.data.total)
        setHasNextPage(res.data.hasNextPage)
      } else {
        setError(res.error)
      }
    } catch {
      setError('友だちの読み込みに失敗しました。もう一度お試しください。')
    } finally {
      setLoading(false)
    }
  }, [
    page,
    selectedTagId,
    effectiveAccountId,
    searchSubmitted,
    sortMode,
    responseFilter,
    tagIdsAll,
    tagIdsNone,
  ])

  useEffect(() => {
    loadTags()
  }, [loadTags])

  // Reset the URL-style account context to page 1 in a separate effect.
  // For user-driven filter changes (search/sort/handled/tag) we reset
  // page synchronously inside the handlers below — that avoids the
  // double-fetch race where the old `page` request resolves after the
  // new `page=1` request and overwrites the correct page-1 rows.
  /** 直前の選択 OA。初回ロード (null → 実 id) を「切り替え」と誤検知しないため */
  const previousAccountId = useRef<string | null>(null)
  useEffect(() => {
    if (previousAccountId.current !== null && selectedAccountId !== previousAccountId.current) {
      setAccountOverride(null)
    }
    previousAccountId.current = selectedAccountId
    setPage(1)
  }, [selectedAccountId])

  // 絞り込みは URL に載せる (この条件のまま共有・再読み込みできる)
  useEffect(() => {
    writeUrlFilter({
      accountId: accountOverride,
      tagId: selectedTagId,
      tagIdsAll,
      tagIdsNone,
    })
  }, [accountOverride, selectedTagId, tagIdsAll, tagIdsNone])

  useEffect(() => {
    loadFriends()
  }, [loadFriends])

  // Fan-out helpers: changing a filter also resets pagination synchronously,
  // so React batches both state updates into one re-render and `loadFriends`
  // fires exactly once with the new filter + page=1.
  const updateAndResetPage = (cb: () => void) => {
    cb()
    setPage(1)
  }
  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    updateAndResetPage(() => setSearchSubmitted(searchInput.trim()))
  }
  // Clearing the input clears the active search even if the user doesn't
  // press 検索 again. Without this, "search Alice → clear input → change
  // tag" would keep filtering by Alice while the input box looks empty —
  // see codex feedback. Keeping a non-empty input that doesn't match
  // searchSubmitted is fine: the user is mid-edit, hasn't applied yet.
  const handleSearchInputChange = (v: string) => {
    setSearchInput(v)
    if (v.trim() === '' && searchSubmitted !== '') {
      updateAndResetPage(() => setSearchSubmitted(''))
    }
  }
  const handleSortChange = (v: SortMode) => updateAndResetPage(() => setSortMode(v))
  const handleResponseFilterChange = (v: ResponseFilter) => updateAndResetPage(() => setResponseFilter(v))
  const handleTagFilterChange = (v: string) => updateAndResetPage(() => setSelectedTagId(v))
  const addTagFilter = (mode: 'all' | 'none', tagId: string) => {
    if (!tagId) return
    const setter = mode === 'all' ? setTagIdsAll : setTagIdsNone
    updateAndResetPage(() =>
      setter((prev) =>
        prev.includes(tagId) || prev.length >= MAX_TAG_FILTER ? prev : [...prev, tagId],
      ),
    )
  }
  const removeTagFilter = (mode: 'all' | 'none', tagId: string) => {
    const setter = mode === 'all' ? setTagIdsAll : setTagIdsNone
    updateAndResetPage(() => setter((prev) => prev.filter((id) => id !== tagId)))
  }
  const tagNameOf = (tagId: string): string =>
    allTags.find((tag) => tag.id === tagId)?.name ?? tagId

  return (
    <div>
      <Header
        title="友だちリスト"
        description="友だちの検索や、詳細情報の確認ができます。"
      />

      {/* Search + sort bar — L-step style */}
      <div className="bg-white rounded-lg border border-gray-200 p-4 mb-4">
        <form onSubmit={handleSearchSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <input
            type="text"
            value={searchInput}
            onChange={(e) => handleSearchInputChange(e.target.value)}
            placeholder="友だち名を検索"
            className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-green-500"
          />
          <select
            value={sortMode}
            onChange={(e) => handleSortChange(e.target.value as SortMode)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
          >
            <option value="recent">友だち追加の新しい順</option>
            <option value="oldest">友だち追加の古い順</option>
          </select>
          <button
            type="submit"
            className="px-4 py-2 rounded-lg text-white text-sm font-medium"
            style={{ backgroundColor: '#06C755' }}
          >
            検索
          </button>
        </form>

        {/* Secondary filters — タグ + 対応マーク */}
        <div className="flex flex-wrap items-center gap-3 mt-3 pt-3 border-t border-gray-100">
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-600 font-medium whitespace-nowrap">タグ:</label>
            <select
              className="text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
              value={selectedTagId}
              onChange={(e) => handleTagFilterChange(e.target.value)}
            >
              <option value="">すべて</option>
              {allTags.map((tag) => (
                <option key={tag.id} value={tag.id}>{tag.name}</option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-600 font-medium whitespace-nowrap">対応マーク:</label>
            <select
              className="text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
              value={responseFilter}
              onChange={(e) => handleResponseFilterChange(e.target.value as ResponseFilter)}
            >
              <option value="all">すべて</option>
              <option value="unhandled">未対応のみ</option>
            </select>
          </div>
          <span className="text-xs text-gray-500 ml-auto">
            {loading ? '読み込み中...' : `${total.toLocaleString('ja-JP')} 件`}
          </span>
        </div>

        {/* 複合タグ絞り込み — 集客ダッシュボードの段クリックがこの条件で開く */}
        <div className="mt-3 pt-3 border-t border-gray-100 space-y-2">
          {(['all', 'none'] as const).map((mode) => {
            const selected = mode === 'all' ? tagIdsAll : tagIdsNone
            return (
              <div key={mode} className="flex flex-wrap items-center gap-2">
                <label className="text-xs text-gray-600 font-medium whitespace-nowrap">
                  {mode === 'all' ? 'タグを含む:' : 'タグを含まない:'}
                </label>
                <select
                  className="text-xs border border-gray-300 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-green-500"
                  value=""
                  onChange={(e) => addTagFilter(mode, e.target.value)}
                >
                  <option value="">タグを追加</option>
                  {allTags
                    .filter((tag) => !selected.includes(tag.id))
                    .map((tag) => (
                      <option key={tag.id} value={tag.id}>
                        {tag.name}
                      </option>
                    ))}
                </select>
                {selected.map((tagId) => (
                  <span
                    key={tagId}
                    className={`inline-flex items-center gap-1 text-xs rounded-full px-2 py-1 ${
                      mode === 'all'
                        ? 'bg-green-50 text-green-800 border border-green-200'
                        : 'bg-gray-100 text-gray-600 border border-gray-200'
                    }`}
                  >
                    {mode === 'none' && '除外: '}
                    {tagNameOf(tagId)}
                    <button
                      type="button"
                      onClick={() => removeTagFilter(mode, tagId)}
                      aria-label={`${tagNameOf(tagId)} を外す`}
                      className="text-gray-400 hover:text-gray-700"
                    >
                      ×
                    </button>
                  </span>
                ))}
                {selected.length >= MAX_TAG_FILTER && (
                  <span className="text-[10px] text-amber-700">最大 {MAX_TAG_FILTER} 件です</span>
                )}
              </div>
            )
          })}
          {accountOverride && (
            <p className="text-[10px] text-gray-500">
              このリンクで指定された LINE 公式アカウントで絞っています（ヘッダーでアカウントを切り替えると解除されます）
            </p>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}

      {loading ? (
        <div className="bg-white rounded-lg shadow-sm border border-gray-200 overflow-hidden">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="px-4 py-4 border-b border-gray-100 grid grid-cols-[80px_220px_120px_1fr_280px] gap-3 animate-pulse">
              <div className="h-5 bg-gray-100 rounded w-16" />
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 rounded-full bg-gray-200" />
                <div className="h-3 bg-gray-200 rounded w-24" />
              </div>
              <div className="h-3 bg-gray-100 rounded w-20" />
              <div className="space-y-2">
                <div className="h-3 bg-gray-100 rounded w-3/4" />
                <div className="h-2 bg-gray-100 rounded w-20" />
              </div>
              <div className="h-5 bg-gray-100 rounded w-32" />
            </div>
          ))}
        </div>
      ) : (
        <FriendListTable friends={friends} allTags={allTags} onRefresh={loadFriends} />
      )}

      {!loading && total > 0 && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mt-4">
          <p className="text-sm text-gray-500">
            {((page - 1) * PAGE_SIZE) + 1}〜{Math.min(page * PAGE_SIZE, total)} 件 / 全{total.toLocaleString('ja-JP')}件
          </p>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="px-3 py-2 min-h-[44px] text-sm border border-gray-300 rounded-lg bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              前へ
            </button>
            <span className="text-sm text-gray-600 px-1">{page} ページ</span>
            <button
              onClick={() => setPage((p) => p + 1)}
              disabled={!hasNextPage}
              className="px-3 py-2 min-h-[44px] text-sm border border-gray-300 rounded-lg bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              次へ
            </button>
          </div>
        </div>
      )}

      <CcPromptButton prompts={ccPrompts} />
    </div>
  )
}
