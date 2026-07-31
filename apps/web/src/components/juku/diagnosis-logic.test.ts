import { describe, expect, test } from 'vitest'
import type { JukuDiagnosisResultView } from '@/lib/api'
import {
  isDiagnosisSyncStopped,
  diagnosisHeadline,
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

describe('readDiagnosisCard — schemaVersion 2', () => {
  test('reading の各カード・候補校・生回答を docs/50 §5-2 の形で読めるべき', () => {
    // Arrange — 契約の全ブロックが揃った封筒
    const payload = {
      reading: {
        childCards: [
          {
            title: 'じっくり考えるお子さま',
            body: '答えを急がず、納得してから動くタイプです。',
            quote: { questionText: '初めての場所では?', answerLabel: 'まず様子を見る' },
          },
        ],
        familyCards: [{ title: '対話を重ねるご家庭', body: '決める前に話し合う習慣があります。' }],
        cautionCards: [
          { title: '通学時間の負担', body: '片道 60 分は生活リズムに響きます。', subject: 'child' },
        ],
        highlightChoices: ['探究学習', '少人数'],
        synthesis: 'じっくり型のお子さまと対話型のご家庭の組み合わせです。',
        tension: { title: '自主性と手厚さ', body: 'どちらを優先するかで候補が分かれます。' },
        coverage: '80 問すべてに回答済み',
      },
      candidates: [
        {
          rank: 1,
          schoolName: '成城学園初等学校',
          fitScore: 0.78,
          fitLabel: 'かなり合いそう',
          reasonText: '探究の時間が長く、少人数で進みます。',
          cautions: ['通学 50 分'],
          questions: ['宿題の量は?'],
        },
      ],
      rawAnswers: { q1: 3, q2: 5 },
      importanceChoiceIds: ['imp-1'],
      zipcode: '150-0001',
      maxCommuteMinutes: 45,
      answerQuality: { guardPassed: true, answeredCount: 80, totalCount: 80 },
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.synthesis).toBe('じっくり型のお子さまと対話型のご家庭の組み合わせです。')
    expect(card.tension).toEqual({ title: '自主性と手厚さ', body: 'どちらを優先するかで候補が分かれます。' })
    expect(card.coverage).toBe('80 問すべてに回答済み')
    expect(card.highlightChoices).toEqual(['探究学習', '少人数'])
    expect(card.childCards[0]).toEqual({
      title: 'じっくり考えるお子さま',
      body: '答えを急がず、納得してから動くタイプです。',
      quote: { questionText: '初めての場所では?', answerLabel: 'まず様子を見る' },
    })
    expect(card.familyCards[0].quote).toBeNull()
    expect(card.cautionCards[0].subject).toBe('child')
    expect(card.zipcode).toBe('150-0001')
    expect(card.maxCommuteMinutes).toBe(45)
    expect(card.importanceChoiceIds).toEqual(['imp-1'])
  })

  test('候補校は fitScore 数値を保持せず、ラベルと理由だけを返すべき', () => {
    // Arrange — 数値を出すと応募者間の比較に使われる (§11-7)
    const payload = {
      candidates: [{ rank: 1, schoolName: 'A 校', fitScore: 0.91, fitLabel: 'かなり合いそう' }],
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.schools[0]).toEqual({
      rank: 1,
      name: 'A 校',
      fitLabel: 'かなり合いそう',
      reasonText: null,
      cautions: [],
      questions: [],
    })
    expect(JSON.stringify(card.schools)).not.toContain('0.91')
  })

  test('候補校は 5 件までに切り詰め、schoolName が無い要素は落とすべき', () => {
    // Arrange
    const payload = {
      candidates: [
        ...Array.from({ length: 7 }, (_, i) => ({ schoolName: `school-${i}` })),
        { rank: 9 },
      ],
    }

    // Act
    const card = readDiagnosisCard(payload)

    // Assert
    expect(card.schools).toHaveLength(5)
    expect(card.schools.every((school) => school.name.startsWith('school-'))).toBe(true)
  })

  test('生回答は宣言順で全量を返すべき (80 問の折りたたみ表示の材料 — 判断 #13)', () => {
    // Arrange — 設問マスタを持たないので qid: 値 のまま
    const rawAnswers = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [`q${i + 1}`, (i % 5) + 1]),
    )

    // Act
    const card = readDiagnosisCard({ rawAnswers })

    // Assert
    expect(card.rawAnswers).toHaveLength(80)
    expect(card.rawAnswers[0]).toEqual({ questionId: 'q1', value: '1' })
    expect(card.rawAnswers[79]).toEqual({ questionId: 'q80', value: '5' })
  })

  test('品質は guardPassed で判定し、未通過なら要確認側に倒すべき', () => {
    // Arrange
    const passed = readDiagnosisCard({
      answerQuality: { guardPassed: true, answeredCount: 80, totalCount: 80 },
    })
    const failed = readDiagnosisCard({ answerQuality: { guardPassed: false } })
    // 契約では必須。欠落は判定不能なので通過扱いにしない
    const missing = readDiagnosisCard({ answerQuality: {} })

    // Assert
    expect(passed.quality).toEqual({
      guardPassed: true,
      details: [{ label: '回答数', value: '80/80' }],
    })
    expect(failed.quality).toEqual({ guardPassed: false, details: [] })
    expect(missing.quality?.guardPassed).toBe(false)
  })

  test('欠けたブロックは空で返し、カードが成立し続けるべき', () => {
    // Act
    const card = readDiagnosisCard({})

    // Assert
    expect(card.synthesis).toBeNull()
    expect(card.tension).toBeNull()
    expect(card.childCards).toEqual([])
    expect(card.familyCards).toEqual([])
    expect(card.cautionCards).toEqual([])
    expect(card.schools).toEqual([])
    expect(card.rawAnswers).toEqual([])
    expect(card.quality).toBeNull()
  })

  test('壊れた payload でも例外を投げずに空のカードを返すべき', () => {
    // Act
    const card = readDiagnosisCard({
      reading: 'not-an-object',
      candidates: [{ noName: true }],
      rawAnswers: 'not-an-object',
      maxCommuteMinutes: 'not-a-number',
    })

    // Assert
    expect(card.synthesis).toBeNull()
    expect(card.tension).toBeNull()
    expect(card.schools).toEqual([])
    expect(card.rawAnswers).toEqual([])
    expect(card.maxCommuteMinutes).toBeNull()
  })
})

describe('diagnosisHeadline', () => {
  test('見出しは tension.title を使い、synthesis の段落は流用しないべき', () => {
    // Arrange — 段落を一覧セルに入れると生文の切り出しになる
    const withTension = { reading: { tension: { title: '自主性と手厚さ' }, synthesis: '長い段落。' } }
    const synthesisOnly = { reading: { synthesis: '長い段落がここに入る。' } }

    // Assert
    expect(diagnosisHeadline(withTension)).toBe('自主性と手厚さ')
    expect(diagnosisHeadline(synthesisOnly)).toBeNull()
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
