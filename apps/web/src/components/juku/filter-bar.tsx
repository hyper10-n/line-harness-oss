'use client'

import type { JukuBoardParams, JukuClassStat, JukuStatus } from '@/lib/api'
import { STATUS_LABELS, STATUS_ORDER } from './constants'

const MARK_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'industry', label: '同業' },
  { value: 'unwatched', label: '未視聴' },
  { value: 'duplicate', label: '重複' },
  { value: 'caution', label: '要注意' },
]

const SORT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'submitted_desc', label: '応募日時（新しい順）' },
  { value: 'submitted_asc', label: '応募日時（古い順）' },
  { value: 'furigana', label: '氏名かな順' },
  { value: 'entry_year', label: '入学予定年度' },
  { value: 'first_choice', label: '第1希望クラス' },
  { value: 'waitlist_rank', label: '補欠順位' },
]

const selectClass =
  'text-xs border border-gray-300 rounded px-2 py-1.5 bg-white text-gray-700 max-w-[9rem]'

/** 9 フィルタ + 並び替え + 検索 (screens §1-3)。値はすべて URL クエリに載る */
export default function SelectionFilterBar({
  params,
  classes,
  rounds,
  total,
  filtered,
  onChange,
  onClear,
}: {
  params: JukuBoardParams
  classes: JukuClassStat[]
  rounds: number[]
  total: number
  filtered: number
  onChange: (patch: Partial<JukuBoardParams>) => void
  onClear: () => void
}) {
  const hasConditions =
    (params.status?.length ?? 0) > 0 ||
    (params.classCode?.length ?? 0) > 0 ||
    (params.marks?.length ?? 0) > 0 ||
    Boolean(params.choiceClass) ||
    Boolean(params.q) ||
    (params.diagnosis && params.diagnosis !== 'all') ||
    (params.linked && params.linked !== 'all') ||
    (params.waitlistOpt && params.waitlistOpt !== 'all') ||
    (params.round !== undefined && params.round !== 'all') ||
    params.includeDuplicateOld === true

  const toggleIn = (list: string[] | undefined, value: string): string[] => {
    const current = list ?? []
    return current.includes(value)
      ? current.filter((v) => v !== value)
      : [...current, value]
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 mb-3">
      <div className="flex flex-wrap items-center gap-2">
        <MultiSelect
          label="状態"
          options={STATUS_ORDER.map((s) => ({ value: s, label: STATUS_LABELS[s as JukuStatus] }))}
          selected={params.status ?? []}
          onToggle={(value) => onChange({ status: toggleIn(params.status, value) })}
        />
        <MultiSelect
          label="配席"
          options={[
            { value: 'unassigned', label: '未配席' },
            ...classes.map((c) => ({ value: c.code, label: c.code })),
          ]}
          selected={params.classCode ?? []}
          onToggle={(value) => onChange({ classCode: toggleIn(params.classCode, value) })}
        />
        <select
          className={selectClass}
          value={params.diagnosis ?? 'all'}
          onChange={(e) => onChange({ diagnosis: e.target.value as JukuBoardParams['diagnosis'] })}
        >
          <option value="all">診断: すべて</option>
          <option value="done">診断: 済</option>
          <option value="none">診断: 未</option>
          <option value="unmatched">診断: 未突合あり</option>
          <option value="quality">診断: 品質フラグあり</option>
        </select>
        <select
          className={selectClass}
          value={params.linked ?? 'all'}
          onChange={(e) => onChange({ linked: e.target.value as JukuBoardParams['linked'] })}
        >
          <option value="all">紐づけ: すべて</option>
          <option value="unlinked">未紐づけのみ</option>
        </select>
        <select
          className={selectClass}
          value={params.waitlistOpt ?? 'all'}
          onChange={(e) =>
            onChange({ waitlistOpt: e.target.value as JukuBoardParams['waitlistOpt'] })
          }
        >
          <option value="all">補欠希望: すべて</option>
          <option value="yes">希望する</option>
          <option value="no">希望しない</option>
        </select>
        <MultiSelect
          label="特記"
          options={MARK_OPTIONS}
          selected={params.marks ?? []}
          onToggle={(value) => onChange({ marks: toggleIn(params.marks, value) })}
        />
        <select
          className={selectClass}
          value={params.choiceClass ?? ''}
          onChange={(e) => onChange({ choiceClass: e.target.value || undefined })}
        >
          <option value="">希望に含む: すべて</option>
          {classes.map((cls) => (
            <option key={cls.code} value={cls.code}>
              希望に {cls.code}
            </option>
          ))}
        </select>
        <select
          className={selectClass}
          value={params.choiceScope ?? 'any'}
          disabled={!params.choiceClass}
          onChange={(e) =>
            onChange({ choiceScope: e.target.value as JukuBoardParams['choiceScope'] })
          }
        >
          <option value="any">いずれかの希望</option>
          <option value="first">第1希望のみ</option>
        </select>
        <select
          className={selectClass}
          value={params.round === undefined ? 'all' : String(params.round)}
          onChange={(e) =>
            onChange({ round: e.target.value === 'all' ? 'all' : Number(e.target.value) })
          }
        >
          <option value="all">ラウンド: すべて</option>
          {rounds.map((round) => (
            <option key={round} value={round}>
              第{round}次
            </option>
          ))}
        </select>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-3">
        <select
          className={selectClass}
          value={params.sort ?? 'submitted_desc'}
          onChange={(e) => onChange({ sort: e.target.value })}
        >
          {SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>

        <label className="flex items-center gap-1.5 text-xs text-gray-600">
          <input
            type="checkbox"
            checked={params.includeDuplicateOld ?? false}
            onChange={(e) => onChange({ includeDuplicateOld: e.target.checked })}
          />
          重複(旧)も表示
        </label>

        <input
          type="search"
          value={params.q ?? ''}
          onChange={(e) => onChange({ q: e.target.value })}
          placeholder="氏名・かな・メール・電話"
          className="text-xs border border-gray-300 rounded px-2 py-1.5 w-56"
        />

        <span className="text-xs text-gray-500 tabular-nums ml-auto">
          {total} 件中 {filtered} 件を表示
        </span>
        <button
          onClick={onClear}
          disabled={!hasConditions}
          className="text-xs px-2 py-1 rounded border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:text-gray-300 disabled:border-gray-200"
        >
          条件をクリア
        </button>
      </div>
    </div>
  )
}

/** 複数選択は素の <select multiple> だと選考会で扱いづらいのでチップ列にする */
function MultiSelect({
  label,
  options,
  selected,
  onToggle,
}: {
  label: string
  options: Array<{ value: string; label: string }>
  selected: string[]
  onToggle: (value: string) => void
}) {
  return (
    <details className="relative">
      <summary
        className={`${selectClass} cursor-pointer list-none whitespace-nowrap ${
          selected.length > 0 ? 'border-emerald-700 text-emerald-800' : ''
        }`}
      >
        {label}
        {selected.length > 0 ? ` (${selected.length})` : ''} ▾
      </summary>
      <div className="absolute z-30 mt-1 w-44 bg-white border border-gray-200 rounded-lg shadow-lg p-2 space-y-1">
        {options.map((option) => (
          <label
            key={option.value}
            className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer"
          >
            <input
              type="checkbox"
              checked={selected.includes(option.value)}
              onChange={() => onToggle(option.value)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </details>
  )
}
