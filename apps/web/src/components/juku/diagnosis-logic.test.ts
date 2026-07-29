import { describe, expect, test } from 'vitest'
import type { JukuDiagnosisResultView } from '@/lib/api'
import {
  isDiagnosisSyncStopped,
  readDiagnosisCard,
  splitDiagnosisHistory,
} from './diagnosis-logic'

function result(
  overrides: Partial<JukuDiagnosisResultView> & { id: string },
): JukuDiagnosisResultView {
  return {
    externalId: `ext-${overrides.id}`,
    lineUserId: 'U1',
    applicationId: 'app-1',
    takenAt: '2026-08-14T21:03:00.000+09:00',
    payload: {},
    receivedAt: '2026-08-14T22:00:00.000+09:00',
    linkKind: 'auto',
    superseded: false,
    archived: false,
    ...overrides,
  }
}

describe('readDiagnosisCard', () => {
  test('提供された項目だけを読み、欠けた項目はブロックごと落とせる形で返すべき', () => {
    // Arrange — 診断側が必須 2 項目だけで確定した場合 (screens §2-3 の縮退)
    const payload = { typeName: '【きつね一家】', tags: ['変化への強さ', '自分で選ぶ余地'] }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.typeName).toBe('【きつね一家】')
    expect(card.tags).toEqual(['変化への強さ', '自分で選ぶ余地'])
    expect(card.tension).toBeNull()
    expect(card.measures).toEqual([])
    expect(card.schools).toEqual([])
    expect(card.quality).toBeNull()
  })

  test('タグは 3 件・上位校は 5 件までに切り詰めるべき', () => {
    // Arrange
    const payload = {
      tags: ['a', 'b', 'c', 'd'],
      topSchools: Array.from({ length: 7 }, (_, i) => ({ name: `school-${i}` })),
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.tags).toHaveLength(3)
    expect(card.schools).toHaveLength(5)
  })

  test('上位校は name / school.name と fitLabel の両方の形を読めるべき', () => {
    // Arrange
    const payload = {
      topSchools: [
        { name: '成城学園初等学校', fitLabel: 'かなり合いそう', matchReasons: ['理由1'] },
        { school: { name: '新渡戸文化小学校' }, fitLabel: { label: '合いそう' } },
      ],
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.schools[0]).toMatchObject({
      name: '成城学園初等学校',
      fitLabel: 'かなり合いそう',
      matchReasons: ['理由1'],
    })
    expect(card.schools[1]).toMatchObject({ name: '新渡戸文化小学校', fitLabel: '合いそう' })
  })

  test('値域が確定できない measures はバーを描かず読みだけ返すべき', () => {
    // Arrange — 値域 (min/max) の定義は I/F 合意待ちなので推測しない
    const payload = {
      measures: [
        { label: '学び方', readout: 'しっかり探究', value: 4 },
        { label: '伸ばし方', readout: 'やや自走寄り', value: 4, min: 1, max: 7 },
        { label: '気質', readout: 'のびやか寄り', position: 0.25 },
        { label: '校風', readout: 'ほぼ中間', position: 42 },
      ],
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.measures[0].position).toBeNull()
    expect(card.measures[1].position).toBeCloseTo(0.5)
    expect(card.measures[2].position).toBe(0.25)
    // 0〜1 に収まらない値は正規化の根拠が無いので使わない
    expect(card.measures[3].position).toBeNull()
  })

  test('軸名も読みも無い measures の要素は落とすべき', () => {
    // Act
    const card = readDiagnosisCard({ measures: [{ value: 3 }, 'not-an-object', null] })

    // Assert
    expect(card.measures).toEqual([])
  })

  test('品質フラグは内訳が来た分だけ出し、無ければ判定値のみに縮退すべき', () => {
    // Arrange
    const withDetails = readDiagnosisCard({
      answerQuality: { insincere: true, answeredCount: 62, totalCount: 80, straightLineRate: 0.78 },
    })
    const flagOnly = readDiagnosisCard({ answerQuality: { insincere: true } })

    // Assert
    expect(withDetails.quality).toEqual({
      insincere: true,
      details: [
        { label: '回答数', value: '62/80' },
        { label: '同一回答率', value: '78%' },
      ],
    })
    expect(flagOnly.quality).toEqual({ insincere: true, details: [] })
  })

  test('壊れた payload でも例外を投げずに空のカードを返すべき', () => {
    // Act
    const card = readDiagnosisCard({
      typeName: 42,
      tags: 'not-an-array',
      tension: 'not-an-object',
      topSchools: [{ noName: true }],
    })

    // Assert
    expect(card.typeName).toBeNull()
    expect(card.tags).toEqual([])
    expect(card.tension).toBeNull()
    expect(card.schools).toEqual([])
  })
})

describe('isDiagnosisSyncStopped', () => {
  const now = new Date('2026-08-15T12:00:00.000+09:00')

  test('キーが未作成 (I/F 未開通) なら停止とみなさないべき', () => {
    // Assert — 取り込み経路が無いだけの状態で「停止しています」と出さない
    expect(isDiagnosisSyncStopped(null, now)).toBe(false)
  })

  test('直近の成功が 24 時間以内なら停止ではないべき', () => {
    // Assert
    expect(
      isDiagnosisSyncStopped({ lastSuccessAt: '2026-08-15T06:00:00.000+09:00' }, now),
    ).toBe(false)
  })

  test('最後の成功が 24 時間より前なら停止とみなすべき', () => {
    // Assert
    expect(
      isDiagnosisSyncStopped({ lastSuccessAt: '2026-08-14T06:00:00.000+09:00' }, now),
    ).toBe(true)
  })

  test('直近が失敗なら成功が新しくても停止とみなすべき', () => {
    // Assert
    expect(
      isDiagnosisSyncStopped(
        {
          lastSuccessAt: '2026-08-15T06:00:00.000+09:00',
          lastErrorAt: '2026-08-15T11:00:00.000+09:00',
          lastError: 'timeout',
        },
        now,
      ),
    ).toBe(true)
  })

  test('成功の記録が無いキーは停止とみなすべき', () => {
    // Assert
    expect(isDiagnosisSyncStopped({ lastErrorAt: '2026-08-15T11:00:00.000+09:00' }, now)).toBe(true)
  })
})

describe('splitDiagnosisHistory', () => {
  test('最新は superseded=false の 1 件で、残りを過去受診にすべき', () => {
    // Arrange
    const results = [
      result({ id: 'new' }),
      result({ id: 'old', superseded: true }),
    ]

    // Act
    const { current, past } = splitDiagnosisHistory(results)

    // Assert
    expect(current?.id).toBe('new')
    expect(past.map((p) => p.id)).toEqual(['old'])
  })

  test('解除で過去受診だけが残った応募は「最新なし」になるべき', () => {
    // Arrange — 先頭を最新として描くと降格済みの結果を現行として見せてしまう
    const results = [result({ id: 'old', superseded: true })]

    // Act
    const { current, past } = splitDiagnosisHistory(results)

    // Assert
    expect(current).toBeNull()
    expect(past.map((p) => p.id)).toEqual(['old'])
  })
})
