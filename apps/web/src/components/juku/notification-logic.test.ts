import { describe, expect, test } from 'vitest'
import type { JukuNotificationTypeSummary } from '@/lib/api'
import {
  breakdownRows,
  breakdownTotal,
  countsBalance,
  collectPlaceholders,
  PAYMENT_URL_PLACEHOLDER,
  formatDeadlineText,
  isTestPassed,
  isTypeSelectable,
  manualVariableKeys,
  missingVariableKeys,
  renderPreview,
  stepGates,
  usesPaymentUrl,
} from './notification-logic'

function summary(
  overrides: Partial<JukuNotificationTypeSummary> = {},
): JukuNotificationTypeSummary {
  return {
    type: 'accepted',
    targetCount: 13,
    sendableCount: 12,
    counts: {
      duplicateOld: 0,
      duplicateNew: 0,
      alreadySent: 0,
      failed: 0,
      unknown: 0,
      unlinked: 1,
      blocked: 0,
    },
    capacityBlocked: false,
    sendable: [],
    breakdown: {
      duplicateOld: [],
      duplicateNew: [],
      alreadySent: [],
      failed: [],
      unknown: [],
      unlinked: [],
      blocked: [],
    },
    activeRun: null,
    ...overrides,
  }
}

describe('件数の突き合わせ (screens §4-3)', () => {
  test('対象 − 内訳合計 = 送信できる が成立していれば真を返すべき', () => {
    expect(countsBalance(summary())).toBe(true)
    expect(breakdownTotal(summary())).toBe(1)
  })

  test('恒等式が崩れている summary は偽を返すべき', () => {
    expect(countsBalance(summary({ sendableCount: 13 }))).toBe(false)
  })

  test('0 件の内訳行も落とさず 7 行すべて返すべき (黙って除外しない)', () => {
    const rows = breakdownRows(summary())

    expect(rows).toHaveLength(7)
    expect(rows.map((r) => r.key)).toEqual([
      'duplicateOld',
      'duplicateNew',
      'alreadySent',
      'failed',
      'unknown',
      'unlinked',
      'blocked',
    ])
    expect(rows.find((r) => r.key === 'unlinked')!.count).toBe(1)
  })
})

const activeRun = {
  id: 'run-1',
  cohort: '202610',
  round: 1,
  type: 'accepted' as const,
  status: 'running',
  startedAt: '2026-08-21T18:00:00.000+09:00',
  actorName: '高木',
  untouchedCount: 0,
  unresolved: [],
}

describe('種別カードの選択可否 (screens §4-5)', () => {
  test('対象 0 名のカードだけ選択できないべき', () => {
    expect(isTypeSelectable(summary({ targetCount: 0, sendableCount: 0 }))).toBe(false)
  })

  test('未解消の run が残っていれば対象 0 名でも選択できるべき', () => {
    // 選べないと、未確定宛先の記録にも実行の終了にも到達できなくなる
    expect(
      isTypeSelectable(summary({ targetCount: 0, sendableCount: 0, counts: {}, activeRun })),
    ).toBe(true)
  })

  test('全員送信済み (送信できる 0 名・対象あり) は記録確認のため選択できるべき', () => {
    expect(
      isTypeSelectable(
        summary({
          targetCount: 12,
          sendableCount: 0,
          counts: { alreadySent: 12 },
        }),
      ),
    ).toBe(true)
  })
})

describe('差し込み変数', () => {
  test('テンプレートの変数から自動変数を除いたものが手入力になるべき', () => {
    expect(manualVariableKeys('{{name}} 様 {{class}} / 期限 {{deadline}}')).toEqual(['deadline'])
    expect(collectPlaceholders('{{name}} {{name}} {{deadline}}')).toEqual(['name', 'deadline'])
  })

  test('空文字・空白だけの入力は未入力として扱うべき', () => {
    expect(missingVariableKeys(['deadline'], { deadline: '  ' })).toEqual(['deadline'])
    expect(missingVariableKeys(['deadline'], { deadline: '2026-08-26' })).toEqual([])
  })
})

describe('プレビューの展開 (送信本文と同じ規則で描く)', () => {
  test('text は単純置換すべき', () => {
    const result = renderPreview('text', '{{name}} 様 期限 {{deadline}}', {
      name: '山田 花子',
      deadline: '8/26',
    })
    expect(result).toEqual({ ok: true, messageType: 'text', content: '山田 花子 様 期限 8/26' })
  })

  test('Flex は JSON を壊さず文字列ノードだけ置換すべき', () => {
    const template = JSON.stringify({
      type: 'bubble',
      body: { type: 'box', contents: [{ type: 'text', text: '{{name}} 様' }] },
    })
    const result = renderPreview('flex', template, { name: '引用"付き\n改行' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    const parsed = JSON.parse(result.content) as { body: { contents: Array<{ text: string }> } }
    expect(parsed.body.contents[0].text).toBe('引用"付き\n改行 様')
  })

  test('壊れた Flex は生文字列に落とさずエラーを返すべき', () => {
    expect(renderPreview('flex', '{"type":"bubble",', {})).toEqual({
      ok: false,
      reason: 'invalid_flex',
    })
  })

  test('通知に使えない種別はエラーを返すべき', () => {
    expect(renderPreview('image', '{}', {})).toEqual({ ok: false, reason: 'unsupported_type' })
  })

  test('未入力の変数はプレースホルダのまま残すべき (何が抜けているか見える)', () => {
    const result = renderPreview('text', '{{name}} 様 期限 {{deadline}}', { name: '山田' })
    expect(result.ok && result.content).toBe('山田 様 期限 {{deadline}}')
  })
})

describe('ステップのゲート (誤送信ガード)', () => {
  const base = {
    summary: summary(),
    templateContent: '{{name}} 様 期限 {{deadline}}',
    variables: { deadline: '2026年8月26日' },
    testPassed: true,
  }

  test('すべて揃えば ⑤ まで到達できるべき', () => {
    const gates = stepGates(base)
    expect(gates[5].reachable).toBe(true)
  })

  test('種別未選択では ② 以降に進めないべき', () => {
    const gates = stepGates({ ...base, summary: null })
    expect(gates[2].reachable).toBe(false)
    expect(gates[5].reachable).toBe(false)
  })

  test('定員超過の間は ③〜⑤ がロックされるべき (ガード④)', () => {
    const gates = stepGates({ ...base, summary: summary({ capacityBlocked: true }) })

    expect(gates[2].reachable).toBe(true)
    expect(gates[3].reachable).toBe(false)
    expect(gates[5].reachable).toBe(false)
    expect(gates[3].reason).toContain('定員')
  })

  test('差し込み変数が未入力なら ④ に進めないべき', () => {
    const gates = stepGates({ ...base, variables: {} })
    expect(gates[4].reachable).toBe(false)
    expect(gates[4].reason).toContain('差し込み変数')
  })

  test('繰り上げ当選の文面に期限の変数があれば ④ に進めないべき', () => {
    const gates = stepGates({
      ...base,
      summary: summary({ type: 'promoted' }),
      templateContent: '{{name}} 様 期限 {{deadline}}',
    })

    expect(gates[3].reachable).toBe(true)
    expect(gates[4].reachable).toBe(false)
    expect(gates[4].reason).toContain('{{deadline}}')
  })

  test('当選通知では期限の変数を使えるべき', () => {
    const gates = stepGates({ ...base, summary: summary({ type: 'accepted' }) })
    expect(gates[4].reachable).toBe(true)
  })

  test('テンプレート未選択なら ④ に進めないべき', () => {
    const gates = stepGates({ ...base, templateContent: null })
    expect(gates[4].reachable).toBe(false)
  })

  test('テスト送信を経ない ⑤ は開かないべき (ガード③)', () => {
    const gates = stepGates({ ...base, testPassed: false })

    expect(gates[4].reachable).toBe(true)
    expect(gates[5].reachable).toBe(false)
    expect(gates[5].reason).toContain('テスト送信')
  })

  test('未解消の run が残っている間は ⑤ を開かないべき (ガード⑥)', () => {
    const gates = stepGates({ ...base, summary: summary({ activeRun }) })

    expect(gates[5].reachable).toBe(false)
    expect(gates[5].reason).toContain('未確定')
  })

  test('件数の内訳が対象数と合わない間は ③ 以降に進めないべき (数が合わない画面で送らせない)', () => {
    const gates = stepGates({ ...base, summary: summary({ sendableCount: 13 }) })

    expect(gates[2].reachable).toBe(true)
    expect(gates[3].reachable).toBe(false)
    expect(gates[5].reachable).toBe(false)
    expect(gates[3].reason).toContain('内訳')
  })

  test('送信できる相手が 0 名なら ⑤ を開かないべき', () => {
    const gates = stepGates({
      ...base,
      summary: summary({ sendableCount: 0, counts: { alreadySent: 13 }, targetCount: 13 }),
    })
    expect(gates[5].reachable).toBe(false)
  })
})

describe('テスト送信の成功判定 (screens §4-1)', () => {
  test('1 件も届いていないテストは成功にしないべき', () => {
    expect(isTestPassed({ sent: 0, failed: 0 })).toBe(false)
  })

  test('失敗が 1 件でもあれば成功にしないべき', () => {
    expect(isTestPassed({ sent: 1, failed: 1 })).toBe(false)
  })

  test('1 件以上送達・失敗 0 のときだけ成功にすべき', () => {
    expect(isTestPassed({ sent: 2, failed: 0 })).toBe(true)
  })
})


describe('決済リンクの入力 (決済 §7)', () => {
  test('payment_url は手入力欄に出さないべき', () => {
    // 手入力できると、運用者の値が送信時に発行される実 URL を上書きしかねない
    expect(manualVariableKeys('{{name}} 様 {{payment_url}}')).toEqual([])
    expect(manualVariableKeys('{{name}} 様 {{payment_url}} 期限 {{deadline}}')).toEqual([
      'deadline',
    ])
  })

  test('プレースホルダは worker の PAYMENT_URL_PLACEHOLDER と同一であるべき', () => {
    // ずれるとプレビューとテスト送信の実物が食い違い、運用者が「本番でもこの
    // 文字列が出る」と誤解する。worker 側は juku-notifier.ts が正
    expect(PAYMENT_URL_PLACEHOLDER).toBe(
      'https://example.com/pay/xxxxxxxx （実際のリンクは送信時に発行されます）',
    )
  })

  test('本文が決済リンクを使うかを判定できるべき', () => {
    expect(usesPaymentUrl('{{name}} 様 {{payment_url}}')).toBe(true)
    expect(usesPaymentUrl('{{name}} 様 {{ payment_url }}')).toBe(true)
    expect(usesPaymentUrl('{{name}} 様')).toBe(false)
  })

  test('入金締切から本文の既定文面を導出できるべき', () => {
    expect(formatDeadlineText('2026-08-26')).toBe('2026年8月26日')
    expect(formatDeadlineText('2026-08-06')).toBe('2026年8月6日')
    expect(formatDeadlineText('')).toBe('')
    expect(formatDeadlineText('八月二十六日')).toBe('')
  })

  test('決済リンク付きの当選通知は入金締切が無いと ④ に進めないべき', () => {
    const withPaymentLink = {
      summary: summary(),
      templateContent: '{{name}} 様 お支払いはこちら {{payment_url}}',
      variables: {},
      testPassed: true,
    }

    const withoutDueAt = stepGates({ ...withPaymentLink, paymentDueAt: null })
    expect(withoutDueAt[4].reachable).toBe(false)
    expect(withoutDueAt[4].reason).toContain('入金締切')

    const withDueAt = stepGates({ ...withPaymentLink, paymentDueAt: '2026-08-26' })
    expect(withDueAt[4].reachable).toBe(true)
  })

  test('決済リンクを使わない文面では入金締切を求めないべき', () => {
    const gates = stepGates({
      summary: summary(),
      templateContent: '{{name}} 様 当選しました',
      variables: {},
      testPassed: true,
      paymentDueAt: null,
    })
    expect(gates[4].reachable).toBe(true)
  })

  test('繰り上げ当選は入金締切を求めないべき (発行時 +48h の暫定値が入る)', () => {
    const gates = stepGates({
      summary: summary({ type: 'promoted' }),
      templateContent: '{{name}} 様 お支払いはこちら {{payment_url}}',
      variables: {},
      testPassed: true,
      paymentDueAt: null,
    })
    expect(gates[4].reachable).toBe(true)
  })
})
