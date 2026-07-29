import { describe, expect, test } from 'vitest'
import type { JukuBoardApplication, JukuFriendCandidate, JukuUnmatchedDiagnosis } from '@/lib/api'
import {
  filterDiagnosisForApplication,
  initialApplicationQuery,
  initialFriendQuery,
  isNameMatch,
  matchApplicationCandidates,
  nameKey,
  preselectDiagnosisFor,
  rankFriendCandidates,
  unlinkedApplications,
} from './links-logic'

function application(
  overrides: Partial<JukuBoardApplication> & { id: string },
): JukuBoardApplication {
  return {
    cohort: '202610',
    round: 1,
    lineAccountId: 'acc-1',
    status: 'applied',
    classCode: null,
    waitlistRank: null,
    rejectionReason: null,
    note: null,
    rev: `rev-${overrides.id}`,
    duplicateOf: null,
    duplicateKind: null,
    duplicateCleared: false,
    promotionDeadline: null,
    integrityError: null,
    confirmationStatus: 'sent',
    friendId: null,
    friendDisplayName: null,
    friendIsFollowing: null,
    submittedAt: '2026-08-12T21:34:00.000+09:00',
    createdAt: '2026-08-12T21:34:00.000+09:00',
    updatedAt: '2026-08-12T21:34:00.000+09:00',
    applicantName: '山田 花子',
    furigana: 'やまだ はなこ',
    email: null,
    phone: null,
    childEntryYear: '2027年度',
    childAge: '5歳',
    childGender: '女子',
    prepStatus: [],
    prepStatusNote: null,
    classChoices: [],
    busTour: null,
    waitlistOpt: null,
    motivationExcerpt: null,
    motivationTruncated: false,
    longAnswerLength: 0,
    industryCheck: null,
    isIndustryFlagged: false,
    isWebinarUnwatched: false,
    selectionFlags: [],
    diagnosis: null,
    unmatchedCandidateCount: 0,
    notifications: [],
    ...overrides,
  }
}

function candidate(
  overrides: Partial<JukuFriendCandidate> & { id: string },
): JukuFriendCandidate {
  return {
    displayName: null,
    pictureUrl: null,
    lineUserId: `U-${overrides.id}`,
    isFollowing: true,
    ...overrides,
  }
}

function unmatched(
  overrides: Partial<JukuUnmatchedDiagnosis> & { id: string },
): JukuUnmatchedDiagnosis {
  return {
    externalId: `ext-${overrides.id}`,
    lineUserId: 'U1',
    applicationId: null,
    takenAt: '2026-08-14T21:03:00.000+09:00',
    payload: {},
    receivedAt: '2026-08-14T22:00:00.000+09:00',
    linkKind: null,
    superseded: false,
    archived: false,
    friendId: null,
    friendDisplayName: null,
    ...overrides,
  }
}

describe('nameKey / isNameMatch', () => {
  test('空白・全角半角・カタカナひらがなの揺れを吸収して一致とみなすべき', () => {
    // Assert
    expect(nameKey('田中　一郎')).toBe('田中一郎')
    expect(isNameMatch('田中 一郎', '田中一郎')).toBe(true)
    expect(isNameMatch('タナカ イチロウ', 'たなかいちろう')).toBe(true)
  })

  test('部分一致は一致とみなさないべき (⭐ を付けすぎない)', () => {
    // Assert
    expect(isNameMatch('たなか', '田中一郎')).toBe(false)
    expect(isNameMatch('たなか', 'たなかいちろう')).toBe(false)
  })

  test('空の氏名どうしは一致にしないべき', () => {
    // Assert
    expect(isNameMatch(null, null)).toBe(false)
    expect(isNameMatch('', '')).toBe(false)
  })
})

describe('rankFriendCandidates', () => {
  test('氏名またはふりがなが一致する候補を ⭐ として先頭に出すべき', () => {
    // Arrange
    const candidates = [
      candidate({ id: 'f-1', displayName: 'たなか' }),
      candidate({ id: 'f-2', displayName: '田中一郎' }),
      candidate({ id: 'f-3', displayName: 'たなか いちろう' }),
    ]

    // Act
    const ranked = rankFriendCandidates(candidates, {
      applicantName: '田中 一郎',
      furigana: 'たなか いちろう',
    })

    // Assert
    expect(ranked.slice(0, 2).map((c) => c.id).sort()).toEqual(['f-2', 'f-3'])
    expect(ranked.filter((c) => c.starred)).toHaveLength(2)
    // 一致しない候補も落とさない
    expect(ranked.map((c) => c.id)).toContain('f-1')
  })
})

describe('matchApplicationCandidates', () => {
  test('診断の友だちと同じ応募を ⭐ として先頭に出すべき', () => {
    // Arrange
    const applications = [
      application({ id: 'app-1', applicantName: '山田 はな', friendId: 'friend-2' }),
      application({ id: 'app-2', applicantName: '山田 花子', friendId: 'friend-1' }),
    ]

    // Act
    const ranked = matchApplicationCandidates(applications, {
      query: '山田',
      friendId: 'friend-1',
    })

    // Assert
    expect(ranked.map((r) => r.application.id)).toEqual(['app-2', 'app-1'])
    expect(ranked[0].starred).toBe(true)
    expect(ranked[1].starred).toBe(false)
  })

  test('既に最新診断がある応募は willReplace になるべき (差し替え警告)', () => {
    // Arrange
    const applications = [
      application({
        id: 'app-1',
        diagnosis: {
          id: 'diag-1',
          takenAt: '2026-08-01T10:00:00.000+09:00',
          typeName: '【かめ一家】',
          hasQualityFlag: false,
          total: 1,
          linkKind: 'auto',
        },
      }),
    ]

    // Act
    const ranked = matchApplicationCandidates(applications, { query: '', friendId: null })

    // Assert
    expect(ranked[0].willReplace).toBe(true)
  })

  test('診断の友だちと一致する応募は検索語に合わなくても候補に残すべき', () => {
    // Arrange — 表記の違いで、LINE が結びついた応募が候補から消えると突合できない
    const applications = [
      application({ id: 'app-1', applicantName: '山田 花子', friendId: 'friend-1' }),
      application({ id: 'app-2', applicantName: '佐々木 恵', furigana: 'ささき めぐみ' }),
    ]

    // Act
    const ranked = matchApplicationCandidates(applications, {
      query: 'ささき',
      friendId: 'friend-1',
    })

    // Assert
    expect(ranked.map((r) => r.application.id)).toEqual(['app-1', 'app-2'])
    expect(ranked[0].starred).toBe(true)
  })

  test('友だちが一致していても重複扱いの応募は候補に出さないべき', () => {
    // Arrange
    const applications = [
      application({ id: 'app-dup', friendId: 'friend-1', duplicateKind: 'new' }),
      application({ id: 'app-1', friendId: 'friend-1' }),
    ]

    // Act
    const ranked = matchApplicationCandidates(applications, { query: '', friendId: 'friend-1' })

    // Assert
    expect(ranked.map((r) => r.application.id)).toEqual(['app-1'])
  })

  test('重複扱いの応募は候補に出さないべき', () => {
    // Arrange
    const applications = [
      application({ id: 'app-old', duplicateKind: 'old' }),
      application({ id: 'app-new', duplicateKind: 'new' }),
      application({ id: 'app-1' }),
    ]

    // Act
    const ranked = matchApplicationCandidates(applications, { query: '', friendId: null })

    // Assert
    expect(ranked.map((r) => r.application.id)).toEqual(['app-1'])
  })

  test('氏名・ふりがなの部分一致で絞り込めるべき', () => {
    // Arrange
    const applications = [
      application({ id: 'app-1', applicantName: '山田 花子', furigana: 'やまだ はなこ' }),
      application({ id: 'app-2', applicantName: '佐々木 恵', furigana: 'ささき めぐみ' }),
    ]

    // Act
    const byName = matchApplicationCandidates(applications, { query: 'ささき', friendId: null })
    const byKana = matchApplicationCandidates(applications, { query: 'はなこ', friendId: null })

    // Assert
    expect(byName.map((r) => r.application.id)).toEqual(['app-2'])
    expect(byKana.map((r) => r.application.id)).toEqual(['app-1'])
  })
})

describe('unlinkedApplications', () => {
  test('友だち未紐づけかつ重複扱いでない応募だけを解消対象にすべき', () => {
    // Arrange
    const applications = [
      application({ id: 'app-1' }),
      application({ id: 'app-2', friendId: 'friend-1' }),
      application({ id: 'app-3', duplicateKind: 'new' }),
    ]

    // Act
    const targets = unlinkedApplications(applications)

    // Assert
    expect(targets.map((a) => a.id)).toEqual(['app-1'])
  })
})

describe('初期クエリ / 応募起点の事前選択', () => {
  test('診断側は解決済みの友だち表示名を初期クエリにすべき', () => {
    // Assert
    expect(initialApplicationQuery(unmatched({ id: 'd-1', friendDisplayName: '山田 花子' }))).toBe(
      '山田 花子',
    )
    expect(initialApplicationQuery(null)).toBe('')
  })

  test('応募側は氏名、無ければふりがなを初期クエリにすべき', () => {
    // Assert
    expect(initialFriendQuery(application({ id: 'app-1' }))).toBe('山田 花子')
    expect(initialFriendQuery(application({ id: 'app-2', applicantName: null }))).toBe(
      'やまだ はなこ',
    )
  })

  test('応募起点では当該応募の友だちの診断を最初に選ぶべき', () => {
    // Arrange
    const results = [
      unmatched({ id: 'd-1', friendId: 'friend-9' }),
      unmatched({ id: 'd-2', friendId: 'friend-1' }),
    ]

    // Act
    const selected = preselectDiagnosisFor(results, application({ id: 'app-1', friendId: 'friend-1' }))

    // Assert
    expect(selected?.id).toBe('d-2')
  })

  test('応募起点では当該応募の候補だけに絞り込むべき', () => {
    // Arrange
    const results = [
      unmatched({ id: 'd-other', friendId: 'friend-9', friendDisplayName: '別人' }),
      unmatched({ id: 'd-friend', friendId: 'friend-1' }),
      unmatched({ id: 'd-name', friendDisplayName: '山田花子' }),
    ]

    // Act
    const filtered = filterDiagnosisForApplication(
      results,
      application({ id: 'app-1', friendId: 'friend-1' }),
    )

    // Assert — 友だち一致を先頭に、無関係な結果は落とす
    expect(filtered.map((r) => r.id)).toEqual(['d-friend', 'd-name'])
  })

  test('友だちが一致しなければ氏名一致で拾い、それも無ければ選ばないべき', () => {
    // Arrange
    const results = [unmatched({ id: 'd-1', friendDisplayName: '山田花子' })]

    // Act
    const byName = preselectDiagnosisFor(results, application({ id: 'app-1' }))
    const none = preselectDiagnosisFor(results, application({ id: 'app-2', applicantName: '佐藤', furigana: null }))

    // Assert
    expect(byName?.id).toBe('d-1')
    expect(none).toBeNull()
  })
})
