import type {
  JukuDashboardDailySeries,
  JukuDashboardHealth,
  JukuFunnelStageKey,
} from '@line-crm/shared'

// 集客ダッシュボード (実装要件定義書 §8) の表示ロジック。
// 数字はすべてサーバーで確定済み (Phase 1 §6-3) なので、ここは「どう見せるか」だけ:
// ゼロ分母の「—」・警告帯の出し分け・SVG の座標変換・導線 URL の組み立て。

/** ゼロ分母は 0% と区別して「—」を出す (Phase 1 §4-2) */
export const EMPTY_VALUE = '—'

/** 6h tick なので 24h 成功が途切れていれば異常 (Phase 1 §6-1 7) */
const SYNC_STALE_MS = 24 * 60 * 60 * 1000

export const FUNNEL_STAGE_LABELS: Record<JukuFunnelStageKey, string> = {
  seminar_registered_held: '説明会 申込（開催済み分）',
  seminar_attended: '説明会 参加',
  applied: '塾 応募',
  accepted: '当選（現在）',
  confirmed: '受講確定',
}

export const DAILY_SERIES_LABELS: Record<JukuDashboardDailySeries['key'], string> = {
  seminar_registered: '説明会 申込',
  seminar_attended: '説明会 参加',
  applied: '塾 応募',
  friend_add: '友だち追加（OA 全体）',
}

export const DAILY_SERIES_COLORS: Record<JukuDashboardDailySeries['key'], string> = {
  seminar_registered: '#06C755',
  seminar_attended: '#0F766E',
  applied: '#2563EB',
  friend_add: '#9CA3AF',
}

/** 段が増えた新しい worker と古い web が組み合わさっても描けるようにする */
const UNKNOWN_SERIES_COLOR = '#6B7280'

export function seriesLabel(key: string): string {
  return DAILY_SERIES_LABELS[key as JukuDashboardDailySeries['key']] ?? key
}

export function seriesColor(key: string): string {
  return DAILY_SERIES_COLORS[key as JukuDashboardDailySeries['key']] ?? UNKNOWN_SERIES_COLOR
}

/**
 * 画面に出す注記 (Phase 1 §6-1 が要求する 5 件)。
 * 定数にしておくのは、数字の意味の食い違いが「仕様どおりの差」であることを
 * 運用者が読める形で必ず残すため (画面から落ちたことに気づけるようテストで固定する)。
 */
export const DASHBOARD_NOTES = {
  funnelVsCards:
    'ファネルバーは「開催済みの説明会に申し込んだ人」を起点にした一本の流れです。説明会を経ずに応募した人は含まれないため、下の補助指標カード（全体の実績）とは母集団が違います。',
  dailyVsFunnel:
    '日次推移は「その日に初めてその段に到達した人数」（経験ベース）です。取り消し・参加実績の後退・応募の正本再選定では過去の日付を書き換えません。ただし帰属の訂正（LINE ユーザー ID の訂正・応募の紐づけ変更・期の移動・申込の削除）では、記録の宛先が直るため日付が移る・消えることがあります。現在状態で数えるファネルバーとは合計が一致しないことがあります。',
  unlinked:
    '未紐づけの応募は人単位に畳めないため件数で併記しています。同じ人が 2 回応募すると 2 件として出ます。転換率の分子と日次推移には含まれません。',
  manualTagRemoval:
    '説明会・塾ファネルのタグは同期が自動で付けます。手作業で外しても次回の自動修復で付き直すため、手動削除は運用上の想定外です。',
  kpiVsTagLink:
    'KPI は現在状態、タグ導線は経験の累積（剥奪しない）です。友だち未解決の人はタグ導線に出ないので、数字と絞り込みの件数は一致しないことがあります。',
} as const

/** ゼロ分母 (null) は「—」。0% は「対象がいて全員が通過しなかった」を意味してしまう */
export function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return EMPTY_VALUE
  return `${(rate * 100).toFixed(1)}%`
}

/** 算出できない値 (OA スコープ異常で停止した集計) も「—」で出す */
export function formatCount(count: number | null | undefined): string {
  if (count === null || count === undefined) return EMPTY_VALUE
  return count.toLocaleString('ja-JP')
}

/** 横棒の幅。起点段 (最初の段) を 100% にした相対値 */
export function funnelBarWidth(count: number | null, base: number | null): number {
  if (count === null || base === null || base <= 0) return 0
  return Math.min(100, Math.max(0, (count / base) * 100))
}

export type DashboardBannerLevel = 'error' | 'warning'

export interface DashboardBanner {
  key: string
  level: DashboardBannerLevel
  message: string
  /** 対処のための導線 (期設定パネル・整合エラー一覧) */
  href?: string
}

/**
 * 同期の健全性帯 (Phase 1 §6-1 7)。
 *
 * **同期設定キーが無い間は鮮度の帯を出さない** — 取り込み経路が未開通なだけの
 * 状態を「停止」と誤表示しないため (診断連携の `isDiagnosisSyncStopped` と同じ規律)。
 * 設定破損・OA 不一致・期未割り当て・整合エラーは設定の有無に関係なく出す。
 */
export function dashboardBanners(
  health: JukuDashboardHealth,
  options: { cohort?: string | null; seminarLinked?: boolean; now?: Date } = {},
): DashboardBanner[] {
  const now = options.now ?? new Date()
  // 既定は「連携あり」= 帯を落とさない (呼び出し側が渡し忘れても情報を隠さない)
  const seminarLinked = options.seminarLinked ?? true
  const banners: DashboardBanner[] = []

  if (health.multiAccountCohort) {
    banners.push({
      key: 'multiAccountCohort',
      level: 'error',
      message:
        'この期の応募フォームが複数の LINE 公式アカウントに分かれています。応募・突合の集計を停止しました（募集ラウンド設定を 1 アカウントに揃えてください）。',
    })
  }
  // ゼロ状態では突合する説明会データがそもそも無い。停止のお知らせは
  // 「この期のデータが来たら効く」話なので、未連携の画面では出さない
  // (鮮度・設定破損・期未割り当て・整合エラーは原因側なので出す)
  if (health.accountMismatch && seminarLinked) {
    banners.push({
      key: 'accountMismatch',
      level: 'error',
      message:
        '説明会の取り込み先アカウントと応募フォームのアカウントが一致していません。説明会と応募の突合（転換率・応募段以降）を停止しました。',
    })
  }
  if (health.configBroken) {
    banners.push({
      key: 'configBroken',
      level: 'error',
      message:
        '説明会同期の設定が読めません（設定が壊れている、または複数のアカウントに設定があります）。期の割り当てが止まっています。',
    })
  }
  if (health.configured) {
    const success = health.lastSuccessAt ? Date.parse(health.lastSuccessAt) : NaN
    const error = health.lastErrorAt ? Date.parse(health.lastErrorAt) : NaN
    if (!Number.isNaN(error) && (Number.isNaN(success) || error > success)) {
      banners.push({
        key: 'syncError',
        level: 'error',
        message: `直近の説明会同期が失敗しています${health.lastError ? `（${health.lastError}）` : ''}。数字が過少になっている可能性があります。`,
      })
    } else if (Number.isNaN(success) || now.getTime() - success > SYNC_STALE_MS) {
      banners.push({
        key: 'syncStale',
        level: 'warning',
        message:
          '説明会同期の成功が 24 時間以上ありません。数字が過少になっている可能性があります。',
      })
    }
  }
  if (health.unassignedCount > 0) {
    banners.push({
      key: 'unassigned',
      level: 'warning',
      message: `期設定に該当しない申込が ${health.unassignedCount} 件あります（この分は KPI に入りません）。期設定を確認してください。`,
    })
  }
  if (health.integrityCount > 0) {
    banners.push({
      key: 'integrity',
      level: 'warning',
      message: `人の確認が必要な不整合が ${health.integrityCount} 件あります。`,
      // ボード画面が読む導線契約 (§8)。単に /juku へ送ると一覧が開く保証がない
      href: integrityPanelHref(options.cohort ?? null),
    })
  }
  return banners
}

/** 整合エラーパネルを開いた状態でボードへ送る (§8 の `?panel=integrity` 規約) */
export function integrityPanelHref(cohort: string | null): string {
  const query = new URLSearchParams({ panel: 'integrity' })
  if (cohort) query.set('cohort', cohort)
  return `/juku?${query}`
}

/**
 * 選考ボードの状態フィルタへ送る (応募以降の段・カードの導線)。
 * **募集ラウンドで絞っている状態はそのまま引き継ぐ** — 落とすと、カードの数字
 * (round 適用済み) とリンク先の一覧 (期全体) で件数が食い違う。
 */
export function boardStatusHref(
  cohort: string | null,
  statuses: string[],
  round?: number | null,
): string {
  const query = new URLSearchParams()
  if (statuses.length > 0) query.set('status', statuses.join(','))
  if (cohort) query.set('cohort', cohort)
  if (round != null) query.set('round', String(round))
  const qs = query.toString()
  return qs ? `/juku?${qs}` : '/juku'
}

/**
 * 友だち一覧の複合タグ絞り込みへ送る (§9)。
 *
 * **`lineAccountId` を必ず付ける** — 友だち一覧は選択中の OA で絞るので、
 * 別 OA を選択していると正しいタグでも別の集合が出る。タグが未作成 (null) の
 * ときは絞り込めないので null を返し、呼び出し側はリンクにしない。
 */
export function friendsTagFilterHref(input: {
  lineAccountId: string | null
  tagIdsAll: Array<string | null>
  tagIdsNone?: Array<string | null>
}): string | null {
  const all = input.tagIdsAll.filter((id): id is string => Boolean(id))
  const none = (input.tagIdsNone ?? []).filter((id): id is string => Boolean(id))
  if (all.length !== input.tagIdsAll.length) return null
  if (none.length !== (input.tagIdsNone ?? []).length) return null
  if (all.length === 0 && none.length === 0) return null

  const query = new URLSearchParams()
  if (input.lineAccountId) query.set('lineAccountId', input.lineAccountId)
  if (all.length > 0) query.set('tagIdsAll', all.join(','))
  if (none.length > 0) query.set('tagIdsNone', none.join(','))
  return `/friends?${query}`
}

/**
 * 日付軸に合わせて件数を並べる。サーバーは days と同じ長さで返す契約だが、
 * 旧 worker が動いているローリングデプロイ中に短い配列が来ても
 * **ゼロ件日を 0 として描く** (欠けた日で折れ線がずれないようにする)。
 */
export function alignCounts(days: string[], counts: number[]): number[] {
  return days.map((_, index) => counts[index] ?? 0)
}

export interface ChartGeometry {
  width: number
  height: number
  maxCount: number
  /** 0 の基準線 (下端) と最大値の線 (上端)。描画側で座標を再計算させない */
  baselineY: number
  topY: number
  /** 折れ線の左端 x (y 軸ラベルの右) */
  plotLeftX: number
  plotRightX: number
  lines: Array<{
    key: JukuDashboardDailySeries['key']
    /** SVG polyline の points 属性 */
    points: string
    /** 参考系列 (友だち追加) は破線で描き分ける */
    dashed: boolean
    /**
     * 点が 1 つだけのとき (1 日分の範囲) の座標。polyline は 2 点未満では
     * 何も描かれないので、描画側はここを見て点マーカーを打つ
     */
    singlePoint: { x: number; y: number } | null
  }>
  /** x 軸に出す目盛り (最初・最後 + 等間隔) */
  ticks: Array<{ day: string; x: number }>
}

/** SVG の寸法。描画側 (daily-chart.tsx) も同じ値を使う (座標の二重定義を避ける) */
export const CHART_WIDTH = 720
export const CHART_HEIGHT = 200
export const CHART_PADDING = { top: 12, right: 12, bottom: 24, left: 36 } as const
/** 目盛りの本数。日数が少なければその分だけ */
const MAX_TICKS = 6

/**
 * 折れ線の座標変換 (判断 #7 — ライブラリを追加せずインライン SVG で描く)。
 * ゼロ件日も 0 として全日付を描く (詰めない)。
 */
export function dailyChartGeometry(
  days: string[],
  series: JukuDashboardDailySeries[],
): ChartGeometry {
  const innerWidth = CHART_WIDTH - CHART_PADDING.left - CHART_PADDING.right
  const innerHeight = CHART_HEIGHT - CHART_PADDING.top - CHART_PADDING.bottom
  const maxCount = Math.max(
    1,
    ...series.flatMap((entry) => alignCounts(days, entry.counts)),
  )
  // 1 日だけの範囲では点が 1 つなので分母を 1 にして左端へ置く
  const step = days.length > 1 ? innerWidth / (days.length - 1) : 0

  const x = (index: number): number => CHART_PADDING.left + index * step
  const y = (count: number): number =>
    CHART_PADDING.top + innerHeight - (count / maxCount) * innerHeight

  const tickStride = Math.max(1, Math.ceil(days.length / MAX_TICKS))

  return {
    width: CHART_WIDTH,
    height: CHART_HEIGHT,
    maxCount,
    baselineY: CHART_PADDING.top + innerHeight,
    topY: CHART_PADDING.top,
    plotLeftX: CHART_PADDING.left,
    plotRightX: CHART_WIDTH - CHART_PADDING.right,
    lines: series.map((entry) => {
      const counts = alignCounts(days, entry.counts)
      return {
        key: entry.key,
        points: counts.map((count, index) => `${x(index).toFixed(1)},${y(count).toFixed(1)}`).join(' '),
        dashed: entry.key === 'friend_add',
        singlePoint:
          counts.length === 1 ? { x: x(0), y: Number(y(counts[0]).toFixed(1)) } : null,
      }
    }),
    ticks: days
      .map((day, index) => ({ day, x: x(index), index }))
      .filter(({ index }) => index % tickStride === 0 || index === days.length - 1)
      .map(({ day, x: position }) => ({ day, x: position })),
  }
}

/** 期設定パネルの入力を PUT の形へ。空欄・不正な日時は呼び出し側で弾く */
export function toCohortWindowInput(
  rows: Array<{ cohort: string; from: string; to: string }>,
): Array<{ cohort: string; from: string; to: string }> {
  return rows.map((row) => ({
    cohort: row.cohort.trim(),
    from: row.from.trim(),
    to: row.to.trim(),
  }))
}
