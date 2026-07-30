import { describe, expect, test } from 'vitest'
import type { JukuDashboardHealth } from '@line-crm/shared'
import {
  DASHBOARD_NOTES,
  EMPTY_VALUE,
  alignCounts,
  boardStatusHref,
  dailyChartGeometry,
  dashboardBanners,
  formatCount,
  formatRate,
  friendsTagFilterHref,
  funnelBarWidth,
  integrityPanelHref,
  seriesColor,
  seriesLabel,
} from './dashboard-logic'

// 集客ダッシュボードの表示ロジック (§8)。数字はサーバーで確定しているので、
// ここで見るのは「—」の判定・帯の出し分け・SVG 座標・導線 URL の組み立て。

const health = (overrides: Partial<JukuDashboardHealth> = {}): JukuDashboardHealth => ({
  lastSuccessAt: null,
  lastErrorAt: null,
  lastError: null,
  unassignedCount: 0,
  integrityCount: 0,
  configured: false,
  configBroken: false,
  accountMismatch: false,
  multiAccountCohort: false,
  ...overrides,
})

const NOW = new Date('2026-10-15T12:00:00.000+09:00')

describe('「—」の判定', () => {
  test('ゼロ分母の転換率は 0% ではなく「—」を出すべき', () => {
    expect(formatRate(null)).toBe(EMPTY_VALUE)
    expect(formatRate(0)).toBe('0.0%')
    expect(formatRate(0.5)).toBe('50.0%')
  });

  test('算出停止 (null) の人数も「—」で出すべき', () => {
    expect(formatCount(null)).toBe(EMPTY_VALUE)
    expect(formatCount(0)).toBe('0')
    expect(formatCount(1234)).toBe('1,234')
  })

  test('起点段が 0 の帯は幅 0 にすべき (0 除算にしない)', () => {
    expect(funnelBarWidth(3, 6)).toBe(50)
    expect(funnelBarWidth(0, 0)).toBe(0)
    expect(funnelBarWidth(null, 6)).toBe(0)
    // 訂正で下段が上段を超えても 100% で止める
    expect(funnelBarWidth(8, 6)).toBe(100)
  })
})

describe('警告帯の出し分け (Phase 1 §6-1 7)', () => {
  test('同期設定が無い間は鮮度の帯を出さないべき', () => {
    const banners = dashboardBanners(health(), { now: NOW })

    expect(banners).toEqual([])
  })

  test('成功が 24 時間より前なら警告、直近が失敗ならエラーにすべき', () => {
    const stale = dashboardBanners(
      health({ configured: true, lastSuccessAt: '2026-10-14T00:00:00.000+09:00' }),
      { now: NOW },
    )
    expect(stale.map((b) => [b.key, b.level])).toEqual([['syncStale', 'warning']])

    const fresh = dashboardBanners(
      health({ configured: true, lastSuccessAt: '2026-10-15T06:00:00.000+09:00' }),
      { now: NOW },
    )
    expect(fresh).toEqual([])

    const failing = dashboardBanners(
      health({
        configured: true,
        lastSuccessAt: '2026-10-15T06:00:00.000+09:00',
        lastErrorAt: '2026-10-15T11:00:00.000+09:00',
        lastError: 'timeout',
      }),
      { now: NOW },
    )
    expect(failing.map((b) => b.key)).toEqual(['syncError'])
    expect(failing[0].message).toContain('timeout')
  })

  test('期未割り当ては件数付きの警告にすべき', () => {
    const banners = dashboardBanners(health({ unassignedCount: 3 }), { now: NOW })

    expect(banners.map((b) => b.key)).toEqual(['unassigned'])
    expect(banners[0].message).toContain('3 件')
  })

  test('整合エラーは件数と整合エラーパネルへの導線を出すべき', () => {
    const banners = dashboardBanners(health({ integrityCount: 2 }), {
      cohort: '202610',
      now: NOW,
    })

    expect(banners[0].href).toBe('/juku?panel=integrity&cohort=202610')
  })

  test('ゼロ状態では突合停止の帯を出さず、原因側の帯は出すべき', () => {
    const zero = dashboardBanners(
      health({
        accountMismatch: true,
        configured: true,
        lastSuccessAt: '2026-10-14T00:00:00.000+09:00',
        unassignedCount: 1,
        integrityCount: 1,
      }),
      { seminarLinked: false, now: NOW },
    )

    // 突合する説明会データが無いので accountMismatch は出さない
    expect(zero.map((b) => b.key)).toEqual(['syncStale', 'unassigned', 'integrity'])

    const linked = dashboardBanners(health({ accountMismatch: true }), {
      seminarLinked: true,
      now: NOW,
    })
    expect(linked.map((b) => b.key)).toEqual(['accountMismatch'])
  })

  test('OA 不一致・複数 OA 混在・設定破損はエラーとして出すべき', () => {
    const banners = dashboardBanners(
      health({ accountMismatch: true, multiAccountCohort: true, configBroken: true }),
      { now: NOW },
    )

    expect(banners.map((b) => b.key)).toEqual([
      'multiAccountCohort',
      'accountMismatch',
      'configBroken',
    ])
    expect(banners.every((b) => b.level === 'error')).toBe(true)
  })
})

describe('導線 URL の構築 (§8 / §9)', () => {
  test('申込・参加はタグ 1 個、未参加は「不参加かつ参加なし」の 2 条件で組むべき', () => {
    expect(
      friendsTagFilterHref({ lineAccountId: 'acc-1', tagIdsAll: ['tag-applied'] }),
    ).toBe('/friends?lineAccountId=acc-1&tagIdsAll=tag-applied')

    expect(
      friendsTagFilterHref({
        lineAccountId: 'acc-1',
        tagIdsAll: ['tag-absent'],
        tagIdsNone: ['tag-attended'],
      }),
    ).toBe('/friends?lineAccountId=acc-1&tagIdsAll=tag-absent&tagIdsNone=tag-attended')
  })

  test('必要なタグが未作成なら null を返してリンクにしないべき', () => {
    expect(friendsTagFilterHref({ lineAccountId: 'acc-1', tagIdsAll: [null] })).toBeNull()
    expect(
      friendsTagFilterHref({
        lineAccountId: 'acc-1',
        tagIdsAll: ['tag-absent'],
        tagIdsNone: [null],
      }),
    ).toBeNull()
    expect(friendsTagFilterHref({ lineAccountId: 'acc-1', tagIdsAll: [] })).toBeNull()
  })

  test('OA が分からない場合でもタグ条件だけで開けるべき', () => {
    expect(friendsTagFilterHref({ lineAccountId: null, tagIdsAll: ['tag-applied'] })).toBe(
      '/friends?tagIdsAll=tag-applied',
    )
  })

  test('応募以降は選考ボードの状態フィルタへ期を引き継いで送るべき', () => {
    expect(boardStatusHref('202610', ['accepted', 'confirmed', 'promoted'])).toBe(
      '/juku?status=accepted%2Cconfirmed%2Cpromoted&cohort=202610',
    )
    expect(boardStatusHref(null, [])).toBe('/juku')
  })

  test('募集ラウンドで絞っている状態はリンク先にも引き継ぐべき', () => {
    // 落とすと、round 適用済みのカードの数字とリンク先の件数が食い違う
    expect(boardStatusHref('202610', ['confirmed'], 2)).toBe(
      '/juku?status=confirmed&cohort=202610&round=2',
    )
    expect(boardStatusHref('202610', [], null)).toBe('/juku?cohort=202610')
  })

  test('整合エラーの導線は panel=integrity を付けるべき', () => {
    expect(integrityPanelHref(null)).toBe('/juku?panel=integrity')
  })
})

describe('日次チャートの座標変換 (判断 #7)', () => {
  const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']

  test('ゼロ件日も点を打ち、最大値を上端・0 を下端に写すべき', () => {
    const geometry = dailyChartGeometry(days, [
      { key: 'seminar_registered', counts: [0, 4, 0, 2, 0], total: 6 },
    ])

    const points = geometry.lines[0].points.split(' ')
    expect(points).toHaveLength(days.length)
    expect(geometry.maxCount).toBe(4)
    // 0 件は下端 (top + innerHeight = 12 + 164)
    expect(points[0]).toBe('36.0,176.0')
    // 最大値は上端
    expect(points[1]).toBe('204.0,12.0')
    // 最後の点は右端
    expect(points[4]).toBe('708.0,176.0')
  })

  test('全系列が 0 でも 0 除算せず下端に並べるべき', () => {
    const geometry = dailyChartGeometry(days, [
      { key: 'applied', counts: [0, 0, 0, 0, 0], total: 0 },
    ])

    expect(geometry.maxCount).toBe(1)
    expect(geometry.lines[0].points.split(' ').every((p) => p.endsWith(',176.0'))).toBe(true)
  })

  test('友だち追加だけを破線にすべき (OA 全体の参考系列)', () => {
    const geometry = dailyChartGeometry(days, [
      { key: 'seminar_registered', counts: [1, 1, 1, 1, 1], total: 5 },
      { key: 'friend_add', counts: [2, 2, 2, 2, 2], total: 10 },
    ])

    expect(geometry.lines.map((line) => line.dashed)).toEqual([false, true])
  })

  test('系列の件数が日付より短くても 0 で埋めて長さを合わせるべき', () => {
    expect(alignCounts(days, [1, 2])).toEqual([1, 2, 0, 0, 0])

    const geometry = dailyChartGeometry(days, [
      { key: 'seminar_attended', counts: [1, 2], total: 3 },
    ])
    expect(geometry.lines[0].points.split(' ')).toHaveLength(5)
  })

  test('1 日だけの範囲では点マーカー用の座標を返すべき (polyline は描かれない)', () => {
    const geometry = dailyChartGeometry(['2026-10-01'], [
      { key: 'applied', counts: [3], total: 3 },
    ])

    expect(geometry.lines[0].points).toBe('36.0,12.0')
    expect(geometry.lines[0].singlePoint).toEqual({ x: 36, y: 12 })
    expect(geometry.ticks).toEqual([{ day: '2026-10-01', x: 36 }])
  })

  test('2 日以上あれば点マーカーは使わないべき', () => {
    const geometry = dailyChartGeometry(days, [
      { key: 'applied', counts: [1, 2, 3, 4, 5], total: 15 },
    ])

    expect(geometry.lines[0].singlePoint).toBeNull()
  })

  test('基準線の座標をジオメトリから取れるべき (描画側で再計算しない)', () => {
    const geometry = dailyChartGeometry(days, [
      { key: 'applied', counts: [0, 0, 0, 0, 0], total: 0 },
    ])

    expect(geometry.baselineY).toBe(176)
    expect(geometry.topY).toBe(12)
    expect(geometry.plotLeftX).toBe(36)
    expect(geometry.plotRightX).toBe(708)
  })

  test('目盛りは間引いても最後の日付を必ず含めるべき', () => {
    const long = Array.from({ length: 28 }, (_, i) =>
      `2026-10-${String(i + 1).padStart(2, '0')}`,
    )
    const geometry = dailyChartGeometry(long, [
      { key: 'applied', counts: long.map(() => 0), total: 0 },
    ])

    expect(geometry.ticks[0].day).toBe('2026-10-01')
    expect(geometry.ticks.at(-1)?.day).toBe('2026-10-28')
    expect(geometry.ticks.length).toBeLessThanOrEqual(7)
  })
})

describe('系列のラベルと色', () => {
  test('未知の系列キーでもラベルと色を返すべき (段追加後の worker との組み合わせ)', () => {
    expect(seriesLabel('applied')).toBe('塾 応募')
    expect(seriesLabel('accepted')).toBe('accepted')
    expect(seriesColor('friend_add')).toBe('#9CA3AF')
    expect(seriesColor('accepted')).toMatch(/^#[0-9A-F]{6}$/i)
  })
})

describe('注記 (Phase 1 §6-1)', () => {
  test('要求された 5 件の注記を持つべき', () => {
    expect(Object.keys(DASHBOARD_NOTES)).toEqual([
      'funnelVsCards',
      'dailyVsFunnel',
      'unlinked',
      'manualTagRemoval',
      'kpiVsTagLink',
    ])
    expect(Object.values(DASHBOARD_NOTES).every((note) => note.length > 20)).toBe(true)
    // 日次が動く唯一の経路 (帰属の訂正) を注記に含める — 動いた理由を人が追える
    expect(DASHBOARD_NOTES.dailyVsFunnel).toContain('帰属の訂正')
  })
})
