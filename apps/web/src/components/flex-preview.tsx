'use client'

import { Component, useMemo, type ReactNode } from 'react'

interface FlexPreviewProps {
  json: string
  className?: string
}

type FlexComponent = FlexBox | FlexText | FlexImage | FlexButton | FlexSeparator | FlexSpacer

interface FlexBox {
  type: 'box'
  layout: 'vertical' | 'horizontal' | 'baseline'
  contents: FlexComponent[]
  spacing?: string
  margin?: string
  paddingAll?: string
  paddingTop?: string
  paddingBottom?: string
  paddingStart?: string
  paddingEnd?: string
  backgroundColor?: string
  cornerRadius?: string
  flex?: number
}

interface FlexText {
  type: 'text'
  text: string
  size?: string
  weight?: 'regular' | 'bold'
  color?: string
  wrap?: boolean
  align?: 'start' | 'center' | 'end'
  flex?: number
  margin?: string
}

interface FlexImage {
  type: 'image'
  url: string
  size?: string
  aspectRatio?: string
  aspectMode?: 'cover' | 'fit'
  margin?: string
  flex?: number
}

interface FlexButton {
  type: 'button'
  style?: 'primary' | 'secondary' | 'link'
  color?: string
  action: { type?: string; label?: string; text?: string; uri?: string }
  height?: 'sm' | 'md'
  margin?: string
}

interface FlexSeparator {
  type: 'separator'
  margin?: string
  color?: string
}

interface FlexSpacer {
  type: 'spacer'
  size?: string
}

interface FlexBubble {
  type: 'bubble'
  size?: 'nano' | 'micro' | 'kilo' | 'mega' | 'giga'
  header?: FlexBox
  hero?: FlexImage
  body?: FlexBox
  footer?: FlexBox
}

interface FlexCarousel {
  type: 'carousel'
  contents: FlexBubble[]
}

type FlexContainer = FlexBubble | FlexCarousel

// ── Token mapping ───────────────────────────────────────────────────────────
// LINE Flex uses size keywords ("xs", "sm", "md", "lg", "xl", "xxl", "3xl"...)
// for both text sizing and spacing/margin/padding. We map them to CSS values.

function textSizePx(token: string | undefined): string {
  if (!token) return '14px'
  const map: Record<string, string> = {
    xxs: '10px',
    xs: '11px',
    sm: '13px',
    md: '14px',
    lg: '16px',
    xl: '19px',
    xxl: '22px',
    '3xl': '26px',
    '4xl': '30px',
    '5xl': '34px',
  }
  return map[token] ?? token
}

function spacingPx(token: string | undefined): string {
  if (!token) return '0px'
  const map: Record<string, string> = {
    none: '0px',
    xs: '2px',
    sm: '4px',
    md: '8px',
    lg: '12px',
    xl: '16px',
    xxl: '20px',
  }
  return map[token] ?? token
}

function bubbleWidthPx(size: FlexBubble['size']): number {
  const map: Record<NonNullable<FlexBubble['size']>, number> = {
    nano: 120,
    micro: 160,
    kilo: 260,
    mega: 300,
    giga: 386,
  }
  return map[size ?? 'mega'] ?? 300
}

// ── Renderers ───────────────────────────────────────────────────────────────

function RenderText({ node }: { node: FlexText }) {
  const align = node.align === 'center' ? 'center' : node.align === 'end' ? 'right' : 'left'
  return (
    <span
      style={{
        fontSize: textSizePx(node.size),
        fontWeight: node.weight === 'bold' ? 700 : 400,
        color: node.color ?? '#111111',
        textAlign: align,
        whiteSpace: node.wrap ? 'pre-wrap' : 'nowrap',
        overflow: node.wrap ? 'visible' : 'hidden',
        textOverflow: 'ellipsis',
        flex: node.flex,
        display: 'block',
        width: '100%',
      }}
    >
      {node.text}
    </span>
  )
}

function RenderImage({ node }: { node: FlexImage }) {
  const aspect = typeof node.aspectRatio === 'string' ? node.aspectRatio : '1:1'
  const [w, h] = aspect.split(':').map(Number)
  return (
    <div
      style={{
        width: '100%',
        aspectRatio: w && h ? `${w} / ${h}` : '1 / 1',
        backgroundImage: `url(${node.url})`,
        backgroundSize: node.aspectMode === 'fit' ? 'contain' : 'cover',
        backgroundPosition: 'center',
        backgroundRepeat: 'no-repeat',
        backgroundColor: '#f0f0f0',
        flex: node.flex,
      }}
    />
  )
}

function RenderButton({ node }: { node: FlexButton }) {
  const isPrimary = node.style === 'primary'
  const isSecondary = node.style === 'secondary'
  const bg = isPrimary ? node.color ?? '#06C755' : isSecondary ? '#EEEEEE' : 'transparent'
  const fg = isPrimary ? '#FFFFFF' : isSecondary ? '#111111' : node.color ?? '#06C755'
  return (
    <button
      type="button"
      disabled
      style={{
        backgroundColor: bg,
        color: fg,
        border: node.style === 'link' ? 'none' : '1px solid transparent',
        borderRadius: '6px',
        padding: node.height === 'sm' ? '6px 12px' : '10px 12px',
        fontSize: '13px',
        fontWeight: 600,
        width: '100%',
        cursor: 'default',
      }}
    >
      {node.action?.label ?? '(button)'}
    </button>
  )
}

function RenderSeparator({ node }: { node: FlexSeparator }) {
  return <hr style={{ border: 'none', borderTop: `1px solid ${node.color ?? '#E0E0E0'}`, margin: 0 }} />
}

function RenderSpacer({ node }: { node: FlexSpacer }) {
  return <div style={{ height: spacingPx(node.size), width: spacingPx(node.size), flexShrink: 0 }} />
}

function RenderBox({ node }: { node: FlexBox }) {
  const isHorizontal = node.layout === 'horizontal' || node.layout === 'baseline'

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: isHorizontal ? 'row' : 'column',
        backgroundColor: node.backgroundColor,
        borderRadius: node.cornerRadius ? spacingPx(node.cornerRadius) : undefined,
        padding: node.paddingAll ? spacingPx(node.paddingAll) : undefined,
        paddingTop: node.paddingTop ? spacingPx(node.paddingTop) : undefined,
        paddingBottom: node.paddingBottom ? spacingPx(node.paddingBottom) : undefined,
        paddingLeft: node.paddingStart ? spacingPx(node.paddingStart) : undefined,
        paddingRight: node.paddingEnd ? spacingPx(node.paddingEnd) : undefined,
        flex: node.flex,
        alignItems: node.layout === 'baseline' ? 'baseline' : undefined,
      }}
    >
      {node.contents?.map((child, i) => {
        if (!child || typeof child !== 'object') return null
        const childMargin = 'margin' in child ? child.margin : undefined
        const childFlex = 'flex' in child ? child.flex : undefined
        // LINE Flexのmarginは親のspacingより優先され、どちらも主軸方向の
        // 「直前のコンポーネントとの間隔」として働く（gapと加算しない）
        return (
          <div
            key={i}
            style={{
              [isHorizontal ? 'marginLeft' : 'marginTop']:
                i > 0 ? spacingPx(childMargin ?? node.spacing) : undefined,
              flex: childFlex,
            }}
          >
            <RenderComponent node={child} />
          </div>
        )
      })}
    </div>
  )
}

function RenderComponent({ node }: { node: FlexComponent }) {
  switch (node.type) {
    case 'box': return <RenderBox node={node} />
    case 'text': return <RenderText node={node} />
    case 'image': return <RenderImage node={node} />
    case 'button': return <RenderButton node={node} />
    case 'separator': return <RenderSeparator node={node} />
    case 'spacer': return <RenderSpacer node={node} />
    default: return null
  }
}

function RenderBubble({ bubble }: { bubble: FlexBubble }) {
  const width = bubbleWidthPx(bubble.size)
  return (
    <div
      style={{
        width,
        backgroundColor: '#FFFFFF',
        borderRadius: '12px',
        overflow: 'hidden',
        boxShadow: '0 1px 4px rgba(0,0,0,0.08)',
        flexShrink: 0,
      }}
    >
      {bubble.header && <div style={{ padding: '12px' }}><RenderBox node={bubble.header} /></div>}
      {bubble.hero && <RenderImage node={bubble.hero} />}
      {bubble.body && <div style={{ padding: '12px' }}><RenderBox node={bubble.body} /></div>}
      {bubble.footer && <div style={{ padding: '12px' }}><RenderBox node={bubble.footer} /></div>}
    </div>
  )
}

// bubble/carousel の分岐と contents の走査は、boundary の子コンポーネントの
// レンダー内で行う必要がある。FlexPreview 本体の JSX 式として書くと boundary の
// マウント前に評価され、例外を捕捉できない。
function RenderContainer({ container }: { container: FlexContainer }) {
  if (container.type === 'bubble') {
    return <RenderBubble bubble={container} />
  }
  if (!Array.isArray(container.contents)) {
    return (
      <p className="text-xs text-gray-400 py-8 text-center">
        carousel の contents は bubble の配列である必要があります
      </p>
    )
  }
  return (
    <div className="flex gap-3">
      {container.contents.map((b, i) => (
        <RenderBubble key={i} bubble={b} />
      ))}
    </div>
  )
}

// ── Main component ──────────────────────────────────────────────────────────

// ユーザー入力の JSON は型チェックを通らない形（aspectRatio に数値、contents に
// null 等）でもパースは成功するため、レンダー中の例外はここで堰き止めて
// ページ全体（入力中のフォーム状態）を巻き込まないようにする。
class PreviewErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <p className="text-xs text-gray-400 py-8 text-center">
          プレビューを描画できません: {this.state.error.message}
        </p>
      )
    }
    return this.props.children
  }
}

export default function FlexPreview({ json, className }: FlexPreviewProps) {
  const parsed = useMemo<{ ok: true; container: FlexContainer } | { ok: false; error: string }>(() => {
    if (!json.trim()) return { ok: false, error: 'JSONを入力するとプレビューが表示されます' }
    try {
      const obj = JSON.parse(json)
      if (obj?.type !== 'bubble' && obj?.type !== 'carousel') {
        return { ok: false, error: 'ルートは "bubble" または "carousel" である必要があります' }
      }
      return { ok: true, container: obj as FlexContainer }
    } catch (e) {
      return { ok: false, error: `JSONパースエラー: ${(e as Error).message}` }
    }
  }, [json])

  return (
    <div className={className}>
      <div className="text-xs font-medium text-gray-600 mb-2">プレビュー</div>
      <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 overflow-x-auto">
        {!parsed.ok ? (
          <p className="text-xs text-gray-400 py-8 text-center">{parsed.error}</p>
        ) : (
          // key={json} で入力が変わるたびに boundary をリセットし、修正後の
          // JSON でプレビューが復帰できるようにする
          <PreviewErrorBoundary key={json}>
            <RenderContainer container={parsed.container} />
          </PreviewErrorBoundary>
        )}
      </div>
      <p className="text-xs text-gray-400 mt-2">
        ※ 簡易プレビューです。実機での見え方は LINE 公式{' '}
        <a
          href="https://developers.line.biz/flex-simulator/"
          target="_blank"
          rel="noopener noreferrer"
          className="text-green-600 hover:underline"
        >
          Flex Message Simulator
        </a>{' '}
        でご確認ください。
      </p>
    </div>
  )
}
