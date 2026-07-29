/**
 * ナビの現在地判定。`/juku` と `/juku/seats` のように親子で href が並ぶと
 * 前方一致では親子の両方が光るため、一致した中で最長の href だけを現在地とする。
 * `/jukuxyz` が `/juku` に一致しないよう、一致は完全一致か `href + '/'` 始まりに限る。
 */
export function resolveActiveHref(pathname: string, hrefs: readonly string[]): string | null {
  const path = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname

  let active: string | null = null
  for (const href of hrefs) {
    const matches = href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`)
    if (matches && (active === null || href.length > active.length)) active = href
  }
  return active
}
