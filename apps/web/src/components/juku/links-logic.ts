import type { JukuBoardApplication, JukuFriendCandidate, JukuUnmatchedDiagnosis } from '@/lib/api'

// 紐づけ解消 (UC5 / screens §5) の判定ロジック。
// 「自動確定はしない」が本画面の要 — ここで返すのは **並び順と印** だけで、
// 確定は必ず人の操作を経る (誤紐づけ = 別人の当落通知)。

/**
 * 氏名の比較キー。全角・半角の揺れ (NFKC)、カタカナ / ひらがな、空白の有無を
 * 吸収する。フォーム入力の氏名と LINE の表示名は表記が揃わないため。
 */
export function nameKey(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .normalize('NFKC')
    .replace(/[\s　]/g, '')
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .toLowerCase()
}

/** ⭐ の判定。表記ゆれを吸収した完全一致だけを「一致」とする (部分一致は印を付けない) */
export function isNameMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = nameKey(a)
  const right = nameKey(b)
  return left !== '' && left === right
}

export type RankedFriendCandidate = JukuFriendCandidate & { starred: boolean }

/**
 * 友だち候補の並び (タブ 1)。応募者の氏名・ふりがなと一致する候補を ⭐ として
 * 上位に出す。一致しない候補も落とさない (表記が全く違う登録名は珍しくない)。
 */
export function rankFriendCandidates(
  candidates: JukuFriendCandidate[],
  applicant: { applicantName: string | null; furigana: string | null },
): RankedFriendCandidate[] {
  const ranked = candidates.map((candidate) => ({
    ...candidate,
    starred:
      isNameMatch(candidate.displayName, applicant.applicantName) ||
      isNameMatch(candidate.displayName, applicant.furigana),
  }))
  return ranked.sort((a, b) => Number(b.starred) - Number(a.starred))
}

export type RankedApplicationCandidate = {
  application: JukuBoardApplication
  starred: boolean
  /** 既に最新診断がある = 紐づけると差し替えになる (screens §5-2 の 2 段確認) */
  willReplace: boolean
}

/**
 * 応募候補の並び (タブ 2)。診断の LINE userId から解決した友だちと同じ応募を
 * ⭐ にする —— 突合の手がかりとしては氏名一致より強い。
 *
 * 重複(旧)・重複(新) は候補から外す: 参考扱いの応募に診断を付けても選考には
 * 出てこない (screens §0-E)。
 */
export function matchApplicationCandidates(
  applications: JukuBoardApplication[],
  input: { query: string; friendId: string | null },
): RankedApplicationCandidate[] {
  const query = nameKey(input.query)
  const matched = applications
    // 重複扱いは友だちが一致していても候補にしない (参考扱いの応募に診断を
    // 付けても選考に出てこない)
    .filter((application) => application.duplicateKind === null)
    .map((application) => ({
      application,
      starred: input.friendId !== null && application.friendId === input.friendId,
      willReplace: application.diagnosis !== null,
    }))
    // 友だちの一致は氏名の一致より強い手がかりなので、検索語で絞り落とさない
    // (診断の LINE と結びついた応募が、表記の違いで候補から消えるのを防ぐ)
    .filter(({ application, starred }) => {
      if (starred || !query) return true
      return (
        nameKey(application.applicantName).includes(query) ||
        nameKey(application.furigana).includes(query)
      )
    })

  return matched.sort((a, b) => Number(b.starred) - Number(a.starred))
}

/**
 * 左ペインで診断を選んだときの初期クエリ (screens §5-1)。解決済みの友だち表示名
 * があればそれを使い、無ければ空にして人が入力する。
 */
export function initialApplicationQuery(diagnosis: JukuUnmatchedDiagnosis | null): string {
  return diagnosis?.friendDisplayName ?? ''
}

/** 左ペインで応募を選んだときの初期クエリ (タブ 1)。氏名 → ふりがなの順に使う */
export function initialFriendQuery(application: JukuBoardApplication | null): string {
  return application?.applicantName ?? application?.furigana ?? ''
}

/**
 * 応募起点で開いたとき (screens §5-1「応募起点の遷移」) の左ペインの絞り込み。
 * 当該応募の友だち・氏名に一致する候補診断だけを残し、友だち一致を先頭にする。
 */
export function filterDiagnosisForApplication(
  results: JukuUnmatchedDiagnosis[],
  application: JukuBoardApplication | null,
): JukuUnmatchedDiagnosis[] {
  if (!application) return results
  const scored = results
    .map((result) => ({
      result,
      byFriend:
        application.friendId !== null && result.friendId === application.friendId,
      byName:
        isNameMatch(result.friendDisplayName, application.applicantName) ||
        isNameMatch(result.friendDisplayName, application.furigana),
    }))
    .filter((entry) => entry.byFriend || entry.byName)

  return scored
    .sort((a, b) => Number(b.byFriend) - Number(a.byFriend))
    .map((entry) => entry.result)
}

/** 絞り込みの先頭 = 最初に選ぶ診断 (自動確定はせず、選択状態にするだけ) */
export function preselectDiagnosisFor(
  results: JukuUnmatchedDiagnosis[],
  application: JukuBoardApplication | null,
): JukuUnmatchedDiagnosis | null {
  if (!application) return null
  return filterDiagnosisForApplication(results, application)[0] ?? null
}

/** 未紐づけの応募 (タブ 1 の左ペイン)。重複扱いの応募は解消対象に出さない */
export function unlinkedApplications(applications: JukuBoardApplication[]): JukuBoardApplication[] {
  return applications.filter(
    (application) => application.friendId === null && application.duplicateKind === null,
  )
}
