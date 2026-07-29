import { describe, expect, it } from 'vitest'
import { resolveActiveHref } from './nav-active'

const HREFS = [
  '/',
  '/friends',
  '/chats',
  '/notifications',
  '/booking/bookings',
  '/booking/menus',
  '/booking/staff',
  '/juku',
  '/juku/seats',
  '/juku/notifications',
  '/juku/links',
  '/staff',
]

describe('resolveActiveHref', () => {
  const cases: Array<{ name: string; pathname: string; expected: string | null }> = [
    {
      name: '親子の href が並ぶとき、子のパスでは子だけをアクティブにするべき',
      pathname: '/juku/seats',
      expected: '/juku/seats',
    },
    {
      name: '親のパスちょうどのときは親をアクティブにするべき',
      pathname: '/juku',
      expected: '/juku',
    },
    {
      name: '子のさらに下の階層でも最長一致の子をアクティブにするべき',
      pathname: '/juku/links/detail',
      expected: '/juku/links',
    },
    {
      name: 'href と前方の文字列が同じでも区切りが違う場合はアクティブにしないべき',
      pathname: '/jukuxyz',
      expected: null,
    },
    {
      name: 'ルートは完全一致のときだけアクティブにするべき',
      pathname: '/',
      expected: '/',
    },
    {
      name: 'ルート以外のパスでルートをアクティブにしないべき',
      pathname: '/friends',
      expected: '/friends',
    },
    {
      name: '詳細ページでは既存どおり親の一覧をアクティブにするべき',
      pathname: '/friends/abc-123',
      expected: '/friends',
    },
    {
      name: '同名の子を持つ別ツリーでも正しい href を選ぶべき',
      pathname: '/notifications',
      expected: '/notifications',
    },
    {
      name: 'juku 配下の通知は親の選考ボードではなく juku の通知を選ぶべき',
      pathname: '/juku/notifications',
      expected: '/juku/notifications',
    },
    {
      name: '中間セグメントが一致しても最長一致の href を選ぶべき',
      pathname: '/booking/menus/staff',
      expected: '/booking/menus',
    },
    {
      name: '末尾スラッシュ付きでも同じ href をアクティブにするべき',
      pathname: '/juku/seats/',
      expected: '/juku/seats',
    },
    {
      name: 'ナビに無いパスではどの href もアクティブにしないべき',
      pathname: '/login',
      expected: null,
    },
  ]

  for (const { name, pathname, expected } of cases) {
    it(name, () => {
      // Arrange / Act
      const actual = resolveActiveHref(pathname, HREFS)

      // Assert
      expect(actual).toBe(expected)
    })
  }

  it('href の並び順に依存せず最長一致を選ぶべき', () => {
    // Arrange
    const reversed = [...HREFS].reverse()

    // Act
    const actual = resolveActiveHref('/juku/seats', reversed)

    // Assert
    expect(actual).toBe('/juku/seats')
  })
})
