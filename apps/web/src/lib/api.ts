import type {
  Friend,
  Tag,
  Scenario,
  ScenarioStep,
  ApiResponse,
  PaginatedResponse,
  User,
  LineAccount,
  ConversionPoint,
  Affiliate,
  Template,
  Automation,
  AutomationLog,
  Chat,
  Reminder,
  ReminderStep,
  ScoringRule,
  IncomingWebhook,
  IncomingWebhookCreated,
  OutgoingWebhook,
  OutgoingWebhookCreated,
  NotificationRule,
  Notification,
  AccountHealthLog,
  AccountMigration,
  StaffMember,
  Broadcast,
  BroadcastTargetType,
  EntryRoute,
  CreateEntryRouteInput,
  EntryRouteFunnel,
  TrafficPool,
  PoolAccount,
  JukuDashboardResponse,
  JukuSeminarCohortWindow,
  JukuSeminarIntegrityEvent,
} from '@line-crm/shared'

/** Affiliate offer (案件) as returned by the worker. */
export type AffiliateOffer = {
  id: string
  name: string
  description: string | null
  rewardAmount: number | null
  lineAccountId: string | null
  tagId: string | null
  scenarioId: string | null
  isActive: boolean
  createdAt: string
}

/** Approval queue row as returned by /api/conversions/approvals */
export type ConversionApprovalItem = {
  eventId: string
  createdAt: string
  friendId: string
  friendName: string | null
  affiliateId: string
  affiliateName: string | null
  offerName: string | null
  conversionPointName: string | null
  value: number | null
  approvalStatus: 'pending' | 'approved' | 'rejected'
  duplicateFlag: boolean
}

/** Broadcast type from API (now camelCase after worker serialization) */
export type ApiBroadcast = Omit<Broadcast, 'targetType'> & {
  targetType: BroadcastTargetType;
  accountIds: string[] | null;
  dedupPriority: string[] | null;
  failedAccountIds: string[] | null;
  trackLinks: boolean;
};

export type BroadcastInsight = {
  broadcastId?: string
  delivered: number | null
  uniqueImpression: number | null
  uniqueClick: number | null
  uniqueMediaPlayed: number | null
  openRate: number | null
  clickRate: number | null
  status?: string
  fetchedAt?: string | null
}

const API_URL = process.env.NEXT_PUBLIC_API_URL
if (!API_URL) {
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. Build cannot proceed without a valid API URL. ' +
    'Set it in .env.production (local) or GitHub Secrets (CI).'
  )
}

/**
 * Read the CSRF token issued at login. The session credential itself lives in
 * an HttpOnly cookie (never exposed to JS); only the CSRF token is held
 * client-side and echoed back via the X-CSRF-Token header on mutating
 * requests. In a cross-site topology the SPA cannot read the API's CSRF cookie
 * directly, so the token is delivered in the login/session response body and
 * cached here.
 */
export const CSRF_STORAGE_KEY = 'lh_csrf'

export function getCsrfToken(): string {
  if (typeof window === 'undefined') return ''
  return localStorage.getItem(CSRF_STORAGE_KEY) || ''
}

export function setCsrfToken(token: string | undefined | null): void {
  if (typeof window === 'undefined' || !token) return
  localStorage.setItem(CSRF_STORAGE_KEY, token)
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export async function fetchApi<T>(path: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase()
  const csrfHeaders: Record<string, string> = {}
  if (MUTATING_METHODS.has(method)) {
    const token = getCsrfToken()
    if (token) csrfHeaders['X-CSRF-Token'] = token
  }
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    // Send the HttpOnly session cookie with every request.
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...csrfHeaders,
      ...options?.headers,
    },
  })
  if (!res.ok) throw new Error(`API error: ${res.status}`)
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

export type FriendListParams = {
  offset?: string
  limit?: string | number
  tagId?: string
  accountId?: string
  search?: string
  /**
   * `false` でタグ enrich をスキップ。autocomplete 等で displayName/picture
   * しか使わない呼び出し向け。デフォルトは true（既存呼び出しの挙動維持）。
   */
  includeTags?: boolean
  /**
   * `true` で latestIncomingMessage / latestOutgoingAt / activeScenario /
   * handled を付与。L-step 風友だちリスト UI 用。デフォルトは false。
   */
  includeChatStatus?: boolean
  /** 並び替え。`oldest` で created_at ASC、未指定 / `recent` で DESC. */
  sort?: 'recent' | 'oldest'
  /** `unhandled` で「最新が未返信の incoming」だけに絞る (サーバ側 SQL filter). */
  handled?: 'unhandled'
  /**
   * 複合タグ絞り込み (worker §9)。`tagIdsAll` は全部持つ (AND)、`tagIdsNone` は
   * 持たない (NOT)。各最大 10 件で、超えるとサーバーが 400 を返す。
   * 単一 `tagId` とも併用できる。
   */
  tagIdsAll?: string[]
  tagIdsNone?: string[]
}

export type FriendWithTags = Friend & { tags: Tag[] }
/** Friend list items, optionally hydrated with chat status (when ?includeChatStatus=true) */
export type FriendListItem = FriendWithTags & Partial<{
  latestIncomingMessage: { content: string; messageType: string; createdAt: string } | null
  latestOutgoingAt: string | null
  activeScenario: { name: string; status: string } | null
  handled: boolean
}>

/**
 * juku の書き込み系専用の fetch。`fetchApi` は res.ok でない時点で throw するので、
 * サーバーが返す `code`(conflict / seat_required 等)・最新状態・一括操作の内訳に
 * 一切到達できない。選考の書き込みはその分岐が UI の仕様そのものなので、
 * ステータスに関わらずボディを読んで返す。
 *
 * 既存の `fetchApi` は他画面が「throw = 失敗」に依存しているため変更しない。
 */
export type JukuWriteResult<T> =
  | { success: true; data: T; status: number; warnings?: string[] }
  | {
      success: false
      error: string
      /** サーバーが付ける機械可読な理由 (conflict / seat_required / duplicate_locked 等) */
      code?: string
      /** 409 では最新状態、一括では適用済み・競合・未適用の内訳が入る */
      data?: unknown
      status: number
    }

async function jukuWrite<T>(path: string, options: RequestInit): Promise<JukuWriteResult<T>> {
  const method = (options.method ?? 'GET').toUpperCase()
  const csrfHeaders: Record<string, string> = {}
  if (MUTATING_METHODS.has(method)) {
    const token = getCsrfToken()
    if (token) csrfHeaders['X-CSRF-Token'] = token
  }

  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', ...csrfHeaders, ...options.headers },
    })
  } catch {
    return { success: false, error: '通信に失敗しました', status: 0 }
  }

  let body: Record<string, unknown> = {}
  try {
    body = (await res.json()) as Record<string, unknown>
  } catch {
    // ボディが無い / JSON でない (502 等)。ステータスだけで判断する
  }

  if (res.ok && body.success === true) {
    return {
      success: true,
      data: body.data as T,
      status: res.status,
      warnings: Array.isArray(body.warnings) ? (body.warnings as string[]) : undefined,
    }
  }
  return {
    success: false,
    error: typeof body.error === 'string' ? body.error : `保存できませんでした (${res.status})`,
    code: typeof body.code === 'string' ? body.code : undefined,
    data: body.data,
    status: res.status,
  }
}

// ─── 志望校選び塾 CRM (M2) ───
// worker の routes/juku.ts が返す射影。@line-crm/shared の型は D1 の行に 1:1
// 対応する形なので、一覧が返す派生値 (抜粋・特記の判定結果・充足数) は別に持つ。

export type JukuStatus =
  | 'applied'
  | 'screening'
  | 'accepted'
  | 'confirmed'
  | 'waitlisted'
  | 'rejected'
  | 'promoted'
  | 'withdrawn'

export type JukuTransitionAction =
  | 'screen'
  | 'accept'
  | 'waitlist'
  | 'reject'
  | 'promote'
  | 'confirm'
  | 'withdraw'

export type JukuRejectionReasonCode = 'slot' | 'mismatch' | 'other'
export type JukuFlagKind = 'caution' | 'priority'

export type JukuBoardApplication = {
  id: string
  cohort: string
  round: number
  lineAccountId: string
  status: JukuStatus
  classCode: string | null
  waitlistRank: number | null
  rejectionReason: JukuRejectionReasonCode | null
  note: string | null
  rev: string
  duplicateOf: string | null
  duplicateKind: 'old' | 'new' | null
  duplicateCleared: boolean
  promotionDeadline: string | null
  integrityError: string | null
  confirmationStatus: string
  friendId: string | null
  friendDisplayName: string | null
  friendIsFollowing: boolean | null
  submittedAt: string
  createdAt: string
  updatedAt: string
  applicantName: string | null
  furigana: string | null
  email: string | null
  phone: string | null
  childEntryYear: string | null
  /** 紐づけ解消の候補行が別児童を見分けるのに使う (screens §5-2) */
  childAge: string | null
  childGender: string | null
  prepStatus: string[]
  prepStatusNote: string | null
  classChoices: (string | null)[]
  busTour: string | null
  waitlistOpt: string | null
  motivationExcerpt: string | null
  motivationTruncated: boolean
  longAnswerLength: number
  industryCheck: string | null
  isIndustryFlagged: boolean
  isWebinarUnwatched: boolean
  selectionFlags: string[]
  diagnosis: {
    id: string
    takenAt: string | null
    typeName: string | null
    hasQualityFlag: boolean
    total: number
    linkKind: string | null
  } | null
  /** この方の結果が未突合プールにいる件数 (screens §1-5 の `未突合` バッジ) */
  unmatchedCandidateCount: number
  notifications: Array<{ type: string; result: string; createdAt: string }>
  /** live 行の決済サマリ (§12-1)。null = 未発行 */
  payment: {
    id: string
    status: string
    dueAt: string
    paidAt: string | null
    linkIssued: boolean
    linkRevoked: boolean
  } | null
  /** 未入金のまま confirmed になっている (手動 confirm の override — §12-1) */
  unpaidConfirmWarning: boolean
  /** 資格喪失の裁定待ち。confirmed 経験あり・現在非 confirmed・未 revoke (§12-1) */
  entitlementAdjudicationPending: boolean
}

export type JukuClassStat = {
  cohort: string
  code: string
  weekdayTime: string
  schedule: string
  capacity: number
  /** 当選系 3 状態の配席数 (仮置きは含まない) */
  filled: number
  /** 当選系以外の状態で配席だけある人数 */
  provisional: number
  emptySeats: number
  isOver: boolean
  firstChoicePending: number
}

export type JukuBoardSummary = {
  total: number
  statuses: Record<string, number>
  unlinkedCount: number
  integrityCount: number
  waitlistCount: number
  /** 期内の実際の最大補欠順位。重複(旧) も梯子の段を占めるので件数とは一致しない */
  maxWaitlistRank: number
  emptySeats: number
  overCapacityClasses: string[]
  unmatchedDiagnosisCount: number
}

export type JukuBoardResponse = {
  cohort: string
  cohorts: string[]
  round: number | null
  applications: JukuBoardApplication[]
  /** 表示スコープの件数 (フィルタ適用前) */
  total: number
  filtered: number
  classes: JukuClassStat[]
  summary: JukuBoardSummary
  /** キー未作成 (診断 I/F 未開通) なら null — 画面は帯を出さない */
  diagnosisSyncStatus: { lastSuccessAt?: string; lastErrorAt?: string; lastError?: string } | null
}

export type JukuBoardParams = {
  cohort?: string
  round?: number | 'all'
  status?: string[]
  classCode?: string[]
  diagnosis?: 'all' | 'done' | 'none' | 'unmatched' | 'quality'
  linked?: 'all' | 'unlinked'
  waitlistOpt?: 'all' | 'yes' | 'no'
  marks?: string[]
  choiceClass?: string
  choiceScope?: 'any' | 'first'
  q?: string
  sort?: string
  includeDuplicateOld?: boolean
}

export type JukuApplicationState = {
  id: string
  status: JukuStatus
  classCode: string | null
  waitlistRank: number | null
  rejectionReason: JukuRejectionReasonCode | null
  rev: string
  confirmationStatus?: string
}

export type JukuApplicationDetail = {
  application: JukuBoardApplication | null
  answers: Record<string, unknown>
  activityLog: Array<{
    id: string
    kind: string
    detail: string | null
    actorName: string | null
    reason: string | null
    createdAt: string
  }>
  notifications: Array<{
    id: string
    type: string
    result: string
    failureReason: string | null
    altContactAt: string | null
    createdAt: string
  }>
  /** 最新 (superseded=false) + 過去受診。差し替えで降格した旧結果もここに残る */
  diagnosis: JukuDiagnosisResultView[]
  /** この方の LINE userId を持つ未突合の結果 (screens §2-3「未突合の候補あり」) */
  diagnosisCandidates: JukuDiagnosisResultView[]
  /** 候補 1 件 かつ この友だちの有効応募が 1 件のときだけパネル内で直接紐づけできる */
  canLinkCandidateDirectly: boolean
  selectionFlags: Array<{
    kind: string
    reason: string | null
    actorName: string | null
    createdAt: string
  }>
}

// ─── 診断・紐づけ解消 (M4) ───

/**
 * 診断結果 1 件。`payload` は診断側の生 JSON で、構成は docs/50 §5-2 の
 * **schemaVersion 2** 契約に従う (読み出しは diagnosis-logic の readDiagnosisCard)。
 * `resultUrl` 以下は payload ではなく封筒メタで、行の列から来る。
 */
export type JukuDiagnosisResultView = {
  id: string
  externalId: string
  lineUserId: string | null
  applicationId: string | null
  takenAt: string | null
  payload: Record<string, unknown>
  receivedAt: string
  linkKind: string | null
  superseded: boolean
  archived: boolean
  resultUrl?: string | null
  schemaVersion?: number | null
  engineVersion?: string | null
  datasetVersion?: string | null
  respondentDisplayName?: string | null
  childGender?: string | null
  integrityError?: string | null
}

/** 決済 1 件 (§12-1 の発行応答)。金額は zero-decimal の JPY で円そのもの */
export type JukuPaymentView = {
  id: string
  purpose: string
  targetId: string
  status: string
  amount: number
  currency: string
  dueAt: string
  paidAt: string | null
  stripePaymentIntent: string | null
}

/** オンデマンド照会の結果。`skipped` は診断側未設定 (受診 0 件とは違う) */
export type JukuDiagnosisSyncResult = {
  skipped: boolean
  fetched: number
  created: number
  autoLinked: number
  rejected: number
  unmatched: number
}

/** 未突合プールの 1 件。LINE userId から解決した友だちを併記する */
export type JukuUnmatchedDiagnosis = JukuDiagnosisResultView & {
  friendId: string | null
  friendDisplayName: string | null
}

// ─── 通知 (M3) ───

export type JukuNotificationType = 'accepted' | 'rejected' | 'waitlisted' | 'promoted'

/** 内訳 1 行。解消導線 (紐づけ・代替連絡・手動確認) に要る値を持つ */
export type JukuNotificationTarget = {
  applicationId: string
  applicantName: string | null
  status: JukuStatus
  classCode: string | null
  friendId: string | null
  /** 代替連絡の記録に使う楽観トークン */
  rev: string | null
  email: string | null
  phone: string | null
  notificationId: string | null
  notificationResult: string | null
  failureReason: string | null
}

/** 除外の 7 種 (screens §4-3)。相互排他で 対象 − 合計 = 送信できる */
export type JukuNotificationBreakdown = {
  duplicateOld: JukuNotificationTarget[]
  duplicateNew: JukuNotificationTarget[]
  alreadySent: JukuNotificationTarget[]
  failed: JukuNotificationTarget[]
  unknown: JukuNotificationTarget[]
  unlinked: JukuNotificationTarget[]
  blocked: JukuNotificationTarget[]
}

export type JukuNotificationRunView = {
  id: string
  cohort: string
  round: number
  type: JukuNotificationType
  status: string
  startedAt: string
  actorName: string | null
  untouchedCount: number
  unresolved: Array<{
    notificationId: string
    applicationId: string
    applicantName: string | null
    result: string
    createdAt: string
  }>
}

export type JukuNotificationTypeSummary = {
  type: JukuNotificationType
  targetCount: number
  sendableCount: number
  counts: Record<string, number>
  capacityBlocked: boolean
  sendable: JukuNotificationTarget[]
  breakdown: JukuNotificationBreakdown
  activeRun: JukuNotificationRunView | null
}

export type JukuNotificationSummary = {
  cohort: string
  round: number
  rounds: number[]
  lineAccountId: string
  classes: JukuClassStat[]
  overCapacityClasses: string[]
  types: JukuNotificationTypeSummary[]
}

export type JukuNotificationSendRequest = {
  cohort: string
  round: number
  type: JukuNotificationType
  templateId: string
  variables: Record<string, string>
  /**
   * 入金締切の暦日 (`YYYY-MM-DD`)。決済リンクを含む当選通知でのみ必須で、
   * サーバーが当日 23:59:59 JST に正規化して決済行の due_at にする (決済 §6-1)。
   * 繰り上げ当選は発行時 +48h の暫定値が自動で入るため指定しない
   */
  paymentDueAt?: string
}

export type JukuNotificationTestResult = {
  sent: number
  failed: number
  results: Array<{ friendId: string; displayName: string | null; ok: boolean; error: string | null }>
  testPassed: boolean
  testedAt: string
}

export type JukuNotificationSendResult = {
  runId: string
  runStatus: string
  outcomes: Array<{
    applicationId: string
    applicantName: string | null
    /** 失敗者の個別トーク導線 (/chats?friend=...) に使う */
    friendId: string
    result: 'success' | 'failed' | 'unknown' | 'skipped'
    notificationId: string | null
    error: string | null
  }>
  counts: Record<string, number>
}

export type JukuTransitionOptions = JukuApplicationState & {
  transitions: Array<{
    action: JukuTransitionAction
    to: JukuStatus
    allowed: boolean
    requiresClassCode: boolean
    requiresRejectionReason: boolean
    blockedReason: string | null
  }>
}

export type JukuTransitionRequest = {
  action?: JukuTransitionAction
  adminTarget?: JukuStatus
  classCode?: string | null
  reason?: string | null
  rejectionReason?: JukuRejectionReasonCode | null
  expectedRev: string
}

export type JukuPatchRequest = {
  expectedRev: string
  note?: string | null
  classCode?: string | null
  rejectionReason?: JukuRejectionReasonCode
  waitlistRank?: number
}

export type JukuBulkTransitionResult = {
  applied: string[]
  conflicted: string | null
  remaining: string[]
}

export type JukuFriendCandidate = {
  id: string
  displayName: string | null
  pictureUrl: string | null
  lineUserId: string
  isFollowing: boolean
}

export type JukuIntegrityResponse = {
  cohort: string
  applications: Array<{
    id: string
    applicantName: string | null
    formSubmissionId: string
    status: JukuStatus
    integrityError: string | null
    confirmationStatus: string
    rev: string
    createdAt: string
  }>
  orphans: Array<{
    formSubmissionId: string
    formId: string
    cohort: string
    round: number
    applicantName: string | null
    createdAt: string
  }>
  /**
   * 説明会ミラーの不整合 (§10)。cohort では絞らない (期未割り当て・期移動の行こそ
   * 見る必要がある)。**`rawError` は解消 API の `expectedError` にそのまま渡す** —
   * 解析済み events から組み直すとキー順の差で必ず 409 になる。
   * 旧 worker が動いているローリングデプロイ中は欠けるので optional。
   */
  seminar?: Array<{
    id: string
    lineAccountId: string
    externalId: string
    lineUserId: string
    friendId: string | null
    cohort: string | null
    sessionId: string
    sessionDate: string
    events: JukuSeminarIntegrityEvent[]
    rawError: string
    syncedAt: string
  }>
  /**
   * 決済の 4 サブセクション (§12-2)。seminar と同じく cohort では絞らない —
   * target 応募が消えた孤児こそ人が見る必要がある。旧 worker が動いている
   * ローリングデプロイ中は欠けるので optional。
   */
  payments?: {
    /** ①未処理イベント。`reprocessable=false` (legacy) は再処理を**拒否**される */
    events: Array<{
      id: string
      stripeEventId: string
      type: string
      paymentId: string | null
      attempts: number
      lastError: string | null
      processedAt: string
      legacyApplied: boolean
      reprocessable: boolean
    }>
    /** ②決済の整合エラー。`rawError` を解消 API の `expectedError` にそのまま渡す */
    integrity: Array<{
      id: string
      purpose: string
      targetId: string
      status: string
      amount: number
      dueAt: string
      paidAt: string | null
      rawError: string
      updatedAt: string
    }>
    /** ③滞留。1 行が複数事由に当たり得るのでフラグの集合で返る */
    stalls: Array<{
      id: string
      purpose: string
      targetId: string
      status: string
      dueAt: string
      effectsStatus: string
      effectsAttempts: number
      effectsError: string | null
      applicationStatus: string | null
      reasons: {
        expiry: boolean
        effectsRunning: boolean
        effectsFailed: boolean
        /** 裁定待ち。「effects 実行」(held → pending) は「再試行」とは別の操作 */
        held: boolean
        autoWithdraw: boolean
        orphanTarget: boolean
        friendMismatch: boolean
      }
    }>
    /** ④通知の結果不明。**自動確定はしない** (LINE push は取消不能) */
    notifications: Array<{
      id: string
      paymentId: string
      purpose: string
      targetId: string
      kind: string
      result: string
      failureReason: string | null
      updatedAt: string
    }>
  }
  /** 診断の整合 (§12-2)。ローリングデプロイ中は欠けるので optional */
  diagnosis?: {
    results: Array<{
      id: string
      externalId: string
      lineUserId: string | null
      applicationId: string | null
      envelopeApplicationId: string | null
      takenAt: string | null
      receivedAt: string
      rawError: string
    }>
    /** 行を作れなかった封筒検証エラーの台帳 */
    intakeErrors: Array<{
      id: string
      receivedAt: string
      reason: string
      envelopeSummary: string | null
    }>
    /** C6a の要対応。`unknown` は人が sent / failed を確定する */
    sendIssues: Array<{
      id: string
      externalId: string
      applicationId: string | null
      state: string | null
      attempts: number
      claimedAt: string | null
      kind: 'unknown' | 'exhausted'
    }>
  }
}

export const api = {
  friends: {
    list: (params?: FriendListParams) => {
      const query: Record<string, string> = {}
      if (params?.offset) query.offset = String(params.offset)
      if (params?.limit) query.limit = String(params.limit)
      if (params?.tagId) query.tagId = params.tagId
      if (params?.accountId) query.lineAccountId = params.accountId
      if (params?.search) query.search = params.search
      if (params?.includeTags === false) query.includeTags = 'false'
      if (params?.includeChatStatus) query.includeChatStatus = 'true'
      if (params?.sort) query.sort = params.sort
      if (params?.handled) query.handled = params.handled
      if (params?.tagIdsAll?.length) query.tagIdsAll = params.tagIdsAll.join(',')
      if (params?.tagIdsNone?.length) query.tagIdsNone = params.tagIdsNone.join(',')
      return fetchApi<ApiResponse<PaginatedResponse<FriendListItem>>>(
        '/api/friends?' + new URLSearchParams(query)
      )
    },
    get: (id: string) =>
      fetchApi<ApiResponse<FriendWithTags>>(`/api/friends/${id}`),
    count: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<{ count: number }>>('/api/friends/count' + query)
    },
    addTag: (friendId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${friendId}/tags`, {
        method: 'POST',
        body: JSON.stringify({ tagId }),
      }),
    removeTag: (friendId: string, tagId: string) =>
      fetchApi<ApiResponse<null>>(`/api/friends/${friendId}/tags/${tagId}`, {
        method: 'DELETE',
      }),
    richMenu: (id: string) =>
      fetchApi<ApiResponse<{ id: string | null; name: string | null; isDefault: boolean }>>(
        `/api/friends/${id}/rich-menu`,
      ),
  },
  tags: {
    list: () =>
      fetchApi<ApiResponse<Tag[]>>('/api/tags'),
    create: (data: { name: string; color: string }) =>
      fetchApi<ApiResponse<Tag>>('/api/tags', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/tags/${id}`, { method: 'DELETE' }),
  },
  scenarios: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<(Scenario & { stepCount?: number })[]>>('/api/scenarios' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Scenario & { steps: ScenarioStep[] }>>(`/api/scenarios/${id}`),
    create: (data: Omit<Scenario, 'id' | 'createdAt' | 'updatedAt'>) =>
      fetchApi<ApiResponse<Scenario>>('/api/scenarios', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Omit<Scenario, 'id' | 'createdAt' | 'updatedAt'>>) =>
      fetchApi<ApiResponse<Scenario>>(`/api/scenarios/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}`, { method: 'DELETE' }),
    addStep: (
      id: string,
      data: {
        stepOrder: number
        messageType: ScenarioStep['messageType']
        messageContent: string
        delayMinutes?: number
        offsetDays?: number
        offsetMinutes?: number
        deliveryTime?: string
        templateId?: string | null
        onReachTagId?: string | null
      },
    ) =>
      fetchApi<ApiResponse<ScenarioStep>>(`/api/scenarios/${id}/steps`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateStep: (
      id: string,
      stepId: string,
      data: {
        stepOrder?: number
        messageType?: ScenarioStep['messageType']
        messageContent?: string
        delayMinutes?: number
        offsetDays?: number
        offsetMinutes?: number
        deliveryTime?: string
        templateId?: string | null
        onReachTagId?: string | null
      },
    ) =>
      fetchApi<ApiResponse<ScenarioStep>>(`/api/scenarios/${id}/steps/${stepId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteStep: (id: string, stepId: string) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}/steps/${stepId}`, {
        method: 'DELETE',
      }),
    reorderSteps: (id: string, orders: { stepId: string; stepOrder: number }[]) =>
      fetchApi<ApiResponse<null>>(`/api/scenarios/${id}/steps/reorder`, {
        method: 'POST',
        body: JSON.stringify({ orders }),
      }),
    preview: (id: string, startAt?: string) => {
      const q = startAt ? `?startAt=${encodeURIComponent(startAt)}` : ''
      return fetchApi<ApiResponse<{
        startAt: string
        steps: Array<{
          stepOrder: number
          deliveryAt: string
          deliveryAtLabel: string
          messageType: string
          messageContent: string
        }>
      }>>(`/api/scenarios/${id}/preview${q}`)
    },
    stats: (id: string) =>
      fetchApi<ApiResponse<{
        enrolledTotal: number
        activeNow: number
        completed: number
        paused: number
        steps: Array<{ stepOrder: number; reachedCount: number; reachRate: number }>
      }>>(`/api/scenarios/${id}/stats`),
  },
  broadcasts: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<ApiBroadcast[]>>('/api/broadcasts' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}`),
    create: (data: {
      title: string
      messageType: ApiBroadcast['messageType']
      messageContent: string
      targetType: ApiBroadcast['targetType']
      targetTagId?: string | null
      scheduledAt?: string | null
      status?: ApiBroadcast['status']
      lineAccountId?: string | null
      accountIds?: string[]
      dedupPriority?: string[]
      trackLinks?: boolean
    }) =>
      fetchApi<ApiResponse<ApiBroadcast>>('/api/broadcasts', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (
      id: string,
      data: {
        title?: string
        messageType?: ApiBroadcast['messageType']
        messageContent?: string
        targetType?: ApiBroadcast['targetType']
        targetTagId?: string | null
        scheduledAt?: string | null
        trackLinks?: boolean
      }
    ) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/broadcasts/${id}`, { method: 'DELETE' }),
    send: (id: string) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/send`, { method: 'POST' }),
    getInsight: (id: string) =>
      fetchApi<ApiResponse<BroadcastInsight | null>>(`/api/broadcasts/${id}/insight`),
    fetchInsight: (id: string) =>
      fetchApi<ApiResponse<BroadcastInsight>>(`/api/broadcasts/${id}/fetch-insight`, { method: 'POST' }),
    testSend: (id: string) =>
      fetchApi<{ success: boolean; sent?: number; failed?: number; error?: string }>(`/api/broadcasts/${id}/test-send`, { method: 'POST' }),
    getProgress: (id: string) =>
      fetchApi<{ success: boolean; data?: { status: string; totalCount: number; successCount: number; batchOffset: number } }>(`/api/broadcasts/${id}/progress`),
    previewCount: (id: string) =>
      fetchApi<{
        success: boolean;
        data?: {
          count: number;
          perAccount?: Array<{ accountId: string; sendCount: number }>;
        };
        error?: string;
      }>(`/api/broadcasts/${id}/preview-count`),
    perAccountStats: (id: string) =>
      fetchApi<{
        success: boolean;
        data?: Array<{
          accountId: string;
          accountName: string;
          sent: number;
          uniqueImpression: number | null;
          uniqueClick: number | null;
        }>;
        error?: string;
      }>(`/api/broadcasts/${id}/per-account-stats`),
    sendSegment: (id: string, conditions: unknown) =>
      fetchApi<ApiResponse<ApiBroadcast>>(`/api/broadcasts/${id}/send-segment`, {
        method: 'POST',
        body: JSON.stringify({ conditions }),
      }),
    dedupPreview: (input: { accountIds: string[]; dedupPriority: string[]; targetTagId?: string | null }) =>
      fetchApi<{
        success: boolean;
        data?: {
          totalSelected: number;
          uniqueRecipients: number;
          reduction: number;
          reductionRate: number;
          perAccount: Array<{
            accountId: string;
            accountName: string;
            accountCountry: string | null;
            selectedCount: number;
            sendCount: number;
            excludedToHigherPriority: number;
          }>;
        };
        error?: string;
      }>('/api/broadcasts/dedup-preview', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
  },

  segments: {
    count: (conditions: unknown, accountId?: string) =>
      fetchApi<{ success: boolean; count?: number; error?: string }>('/api/segments/count', {
        method: 'POST',
        body: JSON.stringify({ conditions, accountId }),
      }),
  },

  accountSettings: {
    getTestRecipients: (accountId: string) =>
      fetchApi<{ success: boolean; data: Array<{ id: string; displayName: string; pictureUrl: string | null }> }>(`/api/account-settings/test-recipients?accountId=${accountId}`),
    updateTestRecipients: (accountId: string, friendIds: string[]) =>
      fetchApi<{ success: boolean }>('/api/account-settings/test-recipients', {
        method: 'PUT',
        body: JSON.stringify({ accountId, friendIds }),
      }),
    getLinkBaseUrl: () =>
      fetchApi<{ success: boolean; data: string | null }>('/api/account-settings/link-base-url'),
    updateLinkBaseUrl: (value: string) =>
      fetchApi<{ success: boolean; error?: string }>('/api/account-settings/link-base-url', {
        method: 'PUT',
        body: JSON.stringify({ value }),
      }),
    getTrackedLinkBaseUrl: () =>
      fetchApi<{ success: boolean; data: string | null }>('/api/account-settings/tracked-link-base-url'),
    updateTrackedLinkBaseUrl: (value: string) =>
      fetchApi<{ success: boolean; error?: string }>('/api/account-settings/tracked-link-base-url', {
        method: 'PUT',
        body: JSON.stringify({ value }),
      }),
  },

  // ── Round 2 APIs ─────────────────────────────────────────────────────────
  users: {
    list: () =>
      fetchApi<ApiResponse<User[]>>('/api/users'),
    get: (id: string) =>
      fetchApi<ApiResponse<User>>(`/api/users/${id}`),
    create: (data: { email?: string | null; phone?: string | null; externalId?: string | null; displayName?: string | null }) =>
      fetchApi<ApiResponse<User>>('/api/users', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<User, 'email' | 'phone' | 'externalId' | 'displayName'>>) =>
      fetchApi<ApiResponse<User>>(`/api/users/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/users/${id}`, { method: 'DELETE' }),
    link: (userId: string, friendId: string) =>
      fetchApi<ApiResponse<null>>(`/api/users/${userId}/link`, {
        method: 'POST',
        body: JSON.stringify({ friendId }),
      }),
    accounts: (userId: string) =>
      fetchApi<ApiResponse<{ id: string; lineUserId: string; displayName: string | null; isFollowing: boolean }[]>>(
        `/api/users/${userId}/accounts`,
      ),
  },
  lineAccounts: {
    list: () =>
      fetchApi<ApiResponse<LineAccount[]>>('/api/line-accounts'),
    get: (id: string) =>
      fetchApi<ApiResponse<LineAccount>>(`/api/line-accounts/${id}`),
    create: (data: {
      channelId: string;
      name: string;
      channelAccessToken: string;
      channelSecret: string;
      loginChannelId?: string | null;
      loginChannelSecret?: string | null;
      liffId?: string | null;
      ogSiteName?: string | null;
      ogDefaultImageUrl?: string | null;
      ogDefaultDescription?: string | null;
    }) =>
      fetchApi<ApiResponse<LineAccount>>('/api/line-accounts', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    // Smart method routing:
    //   - rotating Messaging credentials (channelAccessToken / channelSecret)
    //     requires PUT (owner-only on the worker)
    //   - everything else routes to PATCH (admin-allowed)
    // This keeps a single helper signature for callers (toggle, country/role
    // edit, the edit modal) while letting admin users actually save the
    // non-credential changes. Without this, admin saves on the edit modal
    // would 403 even though the worker has a PATCH route that would accept
    // them.
    update: (
      id: string,
      data: Partial<
        Pick<
          LineAccount,
          | 'name'
          | 'channelAccessToken'
          | 'channelSecret'
          | 'loginChannelId'
          | 'loginChannelSecret'
          | 'liffId'
          | 'isActive'
          | 'country'
          | 'role'
          | 'ogSiteName'
          | 'ogDefaultDescription'
          | 'ogDefaultImageUrl'
        >
      >,
    ) => {
      const touchesMessagingCredentials =
        data.channelAccessToken !== undefined || data.channelSecret !== undefined
      return fetchApi<ApiResponse<LineAccount>>(`/api/line-accounts/${id}`, {
        method: touchesMessagingCredentials ? 'PUT' : 'PATCH',
        body: JSON.stringify(data),
      })
    },
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/line-accounts/${id}`, { method: 'DELETE' }),
    updateOrder: (ordered: Array<{ id: string; displayOrder: number }>) =>
      fetchApi<{ success: boolean; error?: string }>('/api/line-accounts/order', {
        method: 'PATCH',
        body: JSON.stringify({ ordered }),
      }),
  },
  conversions: {
    points: () =>
      fetchApi<ApiResponse<ConversionPoint[]>>('/api/conversions/points'),
    createPoint: (data: { name: string; eventType: string; value?: number | null }) =>
      fetchApi<ApiResponse<ConversionPoint>>('/api/conversions/points', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    deletePoint: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/conversions/points/${id}`, { method: 'DELETE' }),
    track: (data: { conversionPointId: string; friendId: string; userId?: string | null; affiliateCode?: string | null; metadata?: Record<string, unknown> | null }) =>
      fetchApi<ApiResponse<unknown>>('/api/conversions/track', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    report: (params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<{ conversionPointId: string; conversionPointName: string; eventType: string; totalCount: number; totalValue: number }[]>>(
        '/api/conversions/report?' + new URLSearchParams(params as Record<string, string>),
      ),
  },
  affiliates: {
    list: () =>
      fetchApi<ApiResponse<Affiliate[]>>('/api/affiliates'),
    get: (id: string) =>
      fetchApi<ApiResponse<Affiliate>>(`/api/affiliates/${id}`),
    // Admin-side create. Codes are auto-generated (random) — no manual `code`
    // needed. Pass `friendId` to bind 1:1 to a LINE friend; the response then
    // includes an issued `link` (refCode + url) unless issueInitialLink=false.
    // The legacy explicit `code` form still works for OSS back-compat.
    create: (data: {
      name?: string
      code?: string
      commissionRate?: number
      friendId?: string
      issueInitialLink?: boolean
    }) =>
      fetchApi<ApiResponse<Affiliate> & { link?: { refCode: string; url: string } | null }>(
        '/api/affiliates',
        {
          method: 'POST',
          body: JSON.stringify(data),
        },
      ),
    update: (id: string, data: Partial<Pick<Affiliate, 'name' | 'commissionRate' | 'isActive'>>) =>
      fetchApi<ApiResponse<Affiliate>>(`/api/affiliates/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/affiliates/${id}`, { method: 'DELETE' }),
    report: (id: string, params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<{ affiliateId: string; affiliateName: string; code: string; commissionRate: number; totalClicks: number; totalConversions: number; totalRevenue: number }>>(
        `/api/affiliates/${id}/report?` + new URLSearchParams(params as Record<string, string>),
      ),
    /** v2 report: clicks, friendAdds, conversionsByPoint, estimatedCommission, duplicateFlags */
    reportV2: (id: string, params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<{
        affiliateId: string;
        affiliateName: string;
        code: string;
        commissionRate: number;
        clicks: number;
        linkClicks: number;
        friendAdds: number;
        conversions: number;
        conversionsByPoint: Array<{ conversionPointId: string; name: string; count: number; value: number }>;
        revenue: number;
        estimatedCommission: number;
        duplicateFlags: Array<{ friendId: string; identityKey: string }>;
      }>>(`/api/affiliates/${id}/report?` + new URLSearchParams(params as Record<string, string>)),
    /** Cursor-paginated attributed-friend journey summaries */
    journeys: (id: string, params?: { limit?: number; beforeAt?: string; beforeId?: string }) => {
      const query = new URLSearchParams();
      if (params?.limit !== undefined) query.set('limit', String(params.limit));
      if (params?.beforeAt) query.set('beforeAt', params.beforeAt);
      if (params?.beforeId) query.set('beforeId', params.beforeId);
      const qs = query.toString();
      return fetchApi<{
        success: boolean;
        data: Array<{
          friendId: string;
          displayName: string | null;
          addedAt: string;
          refCode: string | null;
          touchCount: number;
          formCount: number;
          conversionCount: number;
          lastEventAt: string;
        }>;
        nextCursor: { beforeAt: string; beforeId: string } | null;
      }>(`/api/affiliates/${id}/journeys${qs ? `?${qs}` : ''}`);
    },
    /** List ref_code links for an affiliate (loaded on detail expand) */
    links: (id: string) =>
      fetchApi<ApiResponse<Array<{
        id: string;
        affiliate_id: string;
        ref_code: string;
        label: string | null;
        line_account_id: string | null;
        is_active: number;
        created_at: string;
        click_count: number;
        offer_id: string | null;
        offer_name: string | null;
      }>>>(`/api/affiliates/${id}/links`),
    /** All-affiliates aggregate report (single-pass, no N+1) */
    allReport: (params?: { startDate?: string; endDate?: string }) =>
      fetchApi<ApiResponse<Array<{
        affiliateId: string;
        affiliateName: string;
        code: string;
        commissionRate: number;
        totalClicks: number;
        totalConversions: number;
        totalRevenue: number;
        linkCount: number;
        friendAdds: number;
      }>>>('/api/affiliates-report?' + new URLSearchParams(params as Record<string, string>)),
  },
  templates: {
    list: (category?: string) =>
      fetchApi<ApiResponse<Array<{
        id: string;
        name: string;
        category: string;
        messageType: string;
        messageContent: string;
        usageCount: number;
        createdAt: string;
        updatedAt: string;
      }>>>(
        '/api/templates' + (category ? '?' + new URLSearchParams({ category }) : ''),
      ),
    get: (id: string) =>
      fetchApi<ApiResponse<{
        id: string;
        name: string;
        category: string;
        messageType: string;
        messageContent: string;
        usedBy: {
          autoReplies: Array<{ id: string; keyword: string; matchType: 'exact' | 'contains'; lineAccountId: string | null }>;
          automations: Array<{ id: string; name: string; eventType: string }>;
        };
        createdAt: string;
        updatedAt: string;
      }>>(
        `/api/templates/${id}`,
      ),
    create: (data: { name: string; category: string; messageType: string; messageContent: string }) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }>>(
        '/api/templates',
        { method: 'POST', body: JSON.stringify(data) },
      ),
    update: (id: string, data: Partial<{ name: string; category: string; messageType: string; messageContent: string }>) =>
      fetchApi<ApiResponse<{ id: string; name: string; category: string; messageType: string; messageContent: string; createdAt: string; updatedAt: string }>>(
        `/api/templates/${id}`,
        { method: 'PUT', body: JSON.stringify(data) },
      ),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/templates/${id}`, { method: 'DELETE' }),
    usages: (id: string) =>
      fetchApi<ApiResponse<{
        autoReplies: Array<{ id: string; keyword: string; lineAccountId: string | null }>;
        scenarioSteps: Array<{ scenarioId: string; scenarioName: string; stepId: string; stepOrder: number }>;
      }>>(`/api/templates/${id}/usages`),
  },
  autoReplies: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?accountId=' + encodeURIComponent(params.accountId) : ''
      return fetchApi<ApiResponse<Array<{
        id: string;
        keyword: string;
        matchType: 'exact' | 'contains';
        responseType: string;
        responseContent: string;
        templateId: string | null;
        lineAccountId: string | null;
        isActive: boolean;
        createdAt: string;
        effectiveAccounts?: Array<{
          accountId: string;
          accountName: string;
          status: 'reply' | 'silent' | 'not_applicable';
          via: 'inline' | 'automation' | null;
        }>;
      }>>>('/api/auto-replies' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<{
        id: string;
        keyword: string;
        matchType: 'exact' | 'contains';
        responseType: string;
        responseContent: string;
        templateId: string | null;
        lineAccountId: string | null;
        isActive: boolean;
        createdAt: string;
      }>>(`/api/auto-replies/${id}`),
    create: (body: {
      keyword: string;
      matchType?: 'exact' | 'contains';
      responseType?: string;
      responseContent?: string;
      templateId?: string | null;
      lineAccountId?: string | null;
    }) =>
      fetchApi<ApiResponse<{ id: string }>>('/api/auto-replies', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    update: (id: string, body: {
      keyword?: string;
      matchType?: 'exact' | 'contains';
      responseType?: string;
      responseContent?: string;
      templateId?: string | null;
      lineAccountId?: string | null;
      isActive?: boolean;
    }) =>
      fetchApi<ApiResponse<{ id: string }>>(`/api/auto-replies/${id}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/auto-replies/${id}`, {
        method: 'DELETE',
      }),
  },
  automations: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<Automation[]>>('/api/automations' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Automation & { logs?: AutomationLog[] }>>(`/api/automations/${id}`),
    create: (data: {
      name: string
      eventType: Automation['eventType']
      actions: Automation['actions']
      description?: string | null
      conditions?: Record<string, unknown>
      priority?: number
    }) =>
      fetchApi<ApiResponse<Automation>>('/api/automations', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<Automation, 'name' | 'description' | 'eventType' | 'conditions' | 'actions' | 'isActive' | 'priority'>>) =>
      fetchApi<ApiResponse<Automation>>(`/api/automations/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/automations/${id}`, { method: 'DELETE' }),
    logs: (id: string, limit?: number) =>
      fetchApi<ApiResponse<AutomationLog[]>>(
        `/api/automations/${id}/logs` + (limit ? `?limit=${limit}` : ''),
      ),
  },
  chats: {
    list: (params?: { status?: string; operatorId?: string; accountId?: string; unansweredOnly?: boolean; limit?: number; beforeAt?: string; beforeId?: string }) => {
      const query: Record<string, string> = {}
      if (params?.status) query.status = params.status
      if (params?.operatorId) query.operatorId = params.operatorId
      if (params?.accountId) query.lineAccountId = params.accountId
      if (params?.unansweredOnly) query.unansweredOnly = '1'
      if (params?.limit !== undefined) query.limit = String(params.limit)
      // カーソルページング: (lastMessageAt, friendId) の複合カーソルより古い行を返す
      if (params?.beforeAt) query.beforeAt = params.beforeAt
      if (params?.beforeId) query.beforeId = params.beforeId
      return fetchApi<ApiResponse<Chat[]>>(
        '/api/chats?' + new URLSearchParams(query),
      )
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Chat & { messages?: { id: string; content: string; senderType: string; createdAt: string }[] }>>(
        `/api/chats/${id}`,
      ),
    create: (data: { friendId: string; operatorId?: string | null }) =>
      fetchApi<ApiResponse<Chat>>('/api/chats', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { operatorId?: string | null; status?: Chat['status']; notes?: string | null }) =>
      fetchApi<ApiResponse<Chat>>(`/api/chats/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    send: (id: string, data: { content: string; messageType?: string }) =>
      fetchApi<ApiResponse<unknown>>(`/api/chats/${id}/send`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },
  reminders: {
    list: (params?: { accountId?: string }) => {
      const query = params?.accountId ? '?lineAccountId=' + params.accountId : ''
      return fetchApi<ApiResponse<Reminder[]>>('/api/reminders' + query)
    },
    get: (id: string) =>
      fetchApi<ApiResponse<Reminder & { steps: ReminderStep[] }>>(`/api/reminders/${id}`),
    create: (data: { name: string; description?: string | null }) =>
      fetchApi<ApiResponse<Reminder>>('/api/reminders', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<Pick<Reminder, 'name' | 'description' | 'isActive'>>) =>
      fetchApi<ApiResponse<Reminder>>(`/api/reminders/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/reminders/${id}`, { method: 'DELETE' }),
    addStep: (id: string, data: { offsetMinutes: number; messageType: string; messageContent: string }) =>
      fetchApi<ApiResponse<ReminderStep>>(`/api/reminders/${id}/steps`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    deleteStep: (reminderId: string, stepId: string) =>
      fetchApi<ApiResponse<null>>(`/api/reminders/${reminderId}/steps/${stepId}`, {
        method: 'DELETE',
      }),
  },
  scoring: {
    rules: () =>
      fetchApi<ApiResponse<ScoringRule[]>>('/api/scoring-rules'),
    getRule: (id: string) =>
      fetchApi<ApiResponse<ScoringRule>>(`/api/scoring-rules/${id}`),
    createRule: (data: { name: string; eventType: string; scoreValue: number }) =>
      fetchApi<ApiResponse<ScoringRule>>('/api/scoring-rules', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    updateRule: (id: string, data: Partial<Pick<ScoringRule, 'name' | 'eventType' | 'scoreValue' | 'isActive'>>) =>
      fetchApi<ApiResponse<ScoringRule>>(`/api/scoring-rules/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    deleteRule: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/scoring-rules/${id}`, { method: 'DELETE' }),
    friendScore: (friendId: string) =>
      fetchApi<ApiResponse<{ totalScore: number; history: { id: string; scoreChange: number; reason: string | null; createdAt: string }[] }>>(
        `/api/friends/${friendId}/score`,
      ),
  },
  webhooks: {
    incoming: {
      list: () =>
        fetchApi<ApiResponse<IncomingWebhook[]>>('/api/webhooks/incoming'),
      create: (data: { name: string; sourceType?: string; secret: string }) =>
        fetchApi<ApiResponse<IncomingWebhookCreated>>('/api/webhooks/incoming', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<IncomingWebhook, 'name' | 'sourceType' | 'isActive'>> & { secret?: string }) =>
        fetchApi<ApiResponse<IncomingWebhook>>(`/api/webhooks/incoming/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/webhooks/incoming/${id}`, { method: 'DELETE' }),
    },
    outgoing: {
      list: () =>
        fetchApi<ApiResponse<OutgoingWebhook[]>>('/api/webhooks/outgoing'),
      create: (data: { name: string; url: string; eventTypes: string[]; secret: string }) =>
        fetchApi<ApiResponse<OutgoingWebhookCreated>>('/api/webhooks/outgoing', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<OutgoingWebhook, 'name' | 'url' | 'eventTypes' | 'isActive'>> & { secret?: string }) =>
        fetchApi<ApiResponse<OutgoingWebhook>>(`/api/webhooks/outgoing/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/webhooks/outgoing/${id}`, { method: 'DELETE' }),
    },
  },
  notifications: {
    rules: {
      list: () =>
        fetchApi<ApiResponse<NotificationRule[]>>('/api/notifications/rules'),
      get: (id: string) =>
        fetchApi<ApiResponse<NotificationRule>>(`/api/notifications/rules/${id}`),
      create: (data: { name: string; eventType: string; conditions?: Record<string, unknown>; channels?: string[] }) =>
        fetchApi<ApiResponse<NotificationRule>>('/api/notifications/rules', {
          method: 'POST',
          body: JSON.stringify(data),
        }),
      update: (id: string, data: Partial<Pick<NotificationRule, 'name' | 'eventType' | 'conditions' | 'channels' | 'isActive'>>) =>
        fetchApi<ApiResponse<NotificationRule>>(`/api/notifications/rules/${id}`, {
          method: 'PUT',
          body: JSON.stringify(data),
        }),
      delete: (id: string) =>
        fetchApi<ApiResponse<null>>(`/api/notifications/rules/${id}`, { method: 'DELETE' }),
    },
    list: (params?: { status?: string; limit?: string }) =>
      fetchApi<ApiResponse<Notification[]>>(
        '/api/notifications?' + new URLSearchParams(params as Record<string, string>),
      ),
  },
  health: {
    accounts: () =>
      fetchApi<ApiResponse<LineAccount[]>>('/api/line-accounts'),
    getHealth: (accountId: string) =>
      fetchApi<ApiResponse<{ riskLevel: string; logs: AccountHealthLog[] }>>(
        `/api/accounts/${accountId}/health`,
      ),
    migrations: () =>
      fetchApi<ApiResponse<AccountMigration[]>>('/api/accounts/migrations'),
    migrate: (fromAccountId: string, data: { toAccountId: string }) =>
      fetchApi<ApiResponse<AccountMigration>>(`/api/accounts/${fromAccountId}/migrate`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    getMigration: (migrationId: string) =>
      fetchApi<ApiResponse<AccountMigration>>(`/api/accounts/migrations/${migrationId}`),
  },
  staff: {
    list: () =>
      fetchApi<ApiResponse<StaffMember[]>>('/api/staff'),
    get: (id: string) =>
      fetchApi<ApiResponse<StaffMember>>(`/api/staff/${id}`),
    me: () =>
      fetchApi<ApiResponse<{ id: string; name: string; role: string; email: string | null }>>('/api/staff/me'),
    create: (data: { name: string; email?: string; role: 'admin' | 'staff' }) =>
      fetchApi<ApiResponse<StaffMember>>('/api/staff', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { name?: string; email?: string | null; role?: string; isActive?: boolean }) =>
      fetchApi<ApiResponse<StaffMember>>(`/api/staff/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/staff/${id}`, { method: 'DELETE' }),
    regenerateKey: (id: string) =>
      fetchApi<ApiResponse<{ apiKey: string }>>(`/api/staff/${id}/regenerate-key`, { method: 'POST' }),
  },
  usersGrouped: {
    list: (opts?: {
      q?: string;
      onlyDups?: boolean;
      account?: string;
      page?: number;
      pageSize?: number;
      forceRefresh?: boolean;
    }) => {
      const p = new URLSearchParams();
      if (opts?.q) p.set('q', opts.q);
      if (opts?.onlyDups) p.set('onlyDups', '1');
      if (opts?.account) p.set('account', opts.account);
      if (opts?.page) p.set('page', String(opts.page));
      if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
      if (opts?.forceRefresh) p.set('refresh', '1');
      const qs = p.toString();
      return fetchApi<ApiResponse<{
        total: number;
        page: number;
        pageSize: number;
        computedAt: string;
        rows: Array<{
          identityKey: string;
          identityKeyKind: 'url_token' | 'uid' | 'solo';
          displayName: string | null;
          pictureUrl: string | null;
          accounts: Array<{
            accountId: string;
            accountName: string;
            lineUserId: string;
            isFollowing: boolean;
            joinedAt: string;
            friendId: string;
          }>;
          xUsername: string | null;
          emails: string[];
          phones: string[];
          lastActivityAt: string;
          isDuplicate: boolean;
        }>;
      }>>(`/api/users-grouped${qs ? `?${qs}` : ''}`);
    },
  },
  inbox: {
    unanswered: {
      list: (opts?: {
        q?: string;
        account?: string;
        minWaitMinutes?: number;
        page?: number;
        pageSize?: number;
      }) => {
        const p = new URLSearchParams();
        if (opts?.q) p.set('q', opts.q);
        if (opts?.account) p.set('account', opts.account);
        if (opts?.minWaitMinutes) p.set('minWaitMinutes', String(opts.minWaitMinutes));
        if (opts?.page) p.set('page', String(opts.page));
        if (opts?.pageSize) p.set('pageSize', String(opts.pageSize));
        const qs = p.toString();
        return fetchApi<ApiResponse<{
          total: number;
          page: number;
          pageSize: number;
          rows: Array<{
            friendId: string;
            displayName: string | null;
            pictureUrl: string | null;
            accountId: string;
            accountName: string;
            lastIncomingAt: string;
            lastManualAt: string | null;
            lastMachineAt: string | null;
            lastIncomingType: string;
            lastIncomingContent: string;
          }>;
        }>>(`/api/inbox/unanswered${qs ? `?${qs}` : ''}`);
      },
      count: () =>
        fetchApi<ApiResponse<{
          total: number;
          byAccount: Array<{ accountId: string; accountName: string; count: number }>;
          oldestWaitMinutes: number | null;
        }>>('/api/inbox/unanswered/count'),
    },
  },
  richMenuGroups: {
    list: (accountId: string) =>
      fetchApi<ApiResponse<Array<{
        id: string;
        accountId: string;
        name: string;
        chatBarText: string;
        size: 'large' | 'compact';
        defaultPageId: string | null;
        isDefaultForAll: boolean;
        status: 'draft' | 'published';
        publishingAt: string | null;
        thumbnailR2Key: string | null;
        createdAt: string;
        updatedAt: string;
      }>>>(`/api/rich-menu-groups?accountId=${encodeURIComponent(accountId)}`),

    get: (groupId: string) =>
      fetchApi<ApiResponse<{
        id: string;
        accountId: string;
        name: string;
        chatBarText: string;
        size: 'large' | 'compact';
        defaultPageId: string | null;
        isDefaultForAll: boolean;
        status: 'draft' | 'published';
        publishingAt: string | null;
        createdAt: string;
        updatedAt: string;
        pages: Array<{
          id: string;
          orderIndex: number;
          name: string;
          aliasId: string;
          lineRichmenuId: string | null;
          imageR2Key: string | null;
          imageContentType: string | null;
          areas: Array<{
            id: string;
            boundsX: number;
            boundsY: number;
            boundsWidth: number;
            boundsHeight: number;
            actionType: 'uri' | 'message' | 'postback' | 'richmenuswitch';
            actionData: Record<string, unknown>;
          }>;
        }>;
      }>>(`/api/rich-menu-groups/${groupId}`),

    create: (input: {
      accountId: string;
      name: string;
      chatBarText: string;
      size: 'large' | 'compact';
      pages: Array<{
        id?: string;
        name: string;
        orderIndex: number;
        areas: Array<{
          boundsX: number;
          boundsY: number;
          boundsWidth: number;
          boundsHeight: number;
          actionType: 'uri' | 'message' | 'postback' | 'richmenuswitch';
          actionData: Record<string, unknown>;
        }>;
      }>;
    }) =>
      fetchApi<ApiResponse<{ id: string; pages: Array<{ id: string }> }>>('/api/rich-menu-groups', {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    update: (groupId: string, input: {
      name?: string;
      chatBarText?: string;
      isDefaultForAll?: boolean;
      pages?: Array<{
        id?: string;
        name: string;
        orderIndex: number;
        areas: Array<{
          boundsX: number;
          boundsY: number;
          boundsWidth: number;
          boundsHeight: number;
          actionType: 'uri' | 'message' | 'postback' | 'richmenuswitch';
          actionData: Record<string, unknown>;
        }>;
      }>;
    }) =>
      fetchApi<ApiResponse<{ id: string }>>(`/api/rich-menu-groups/${groupId}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),

    delete: (groupId: string, opts?: { force?: boolean }) =>
      fetchApi<ApiResponse<null>>(
        `/api/rich-menu-groups/${groupId}${opts?.force ? '?force=true' : ''}`,
        { method: 'DELETE' },
      ),

    publish: (groupId: string) =>
      fetchApi<ApiResponse<{ pages: Array<{ pageId: string; newRichMenuId: string }> }>>(
        `/api/rich-menu-groups/${groupId}/publish`,
        { method: 'POST' },
      ),

    unpublish: (groupId: string) =>
      fetchApi<ApiResponse<{
        pages: Array<{ pageId: string; clearedRichMenuId: string | null }>;
        warnings: string[];
      }>>(`/api/rich-menu-groups/${groupId}/unpublish`, { method: 'POST' }),

    external: (accountId: string) =>
      fetchApi<ApiResponse<{
        currentDefault: string | null;
        lineMenus: Array<{
          richMenuId: string;
          name: string;
          chatBarText: string;
          size: { width: number; height: number };
          areasCount: number;
          isCurrentDefault: boolean;
          adminManaged: boolean;
          adminInfo: {
            groupId: string;
            groupName: string;
            pageName: string;
            groupStatus: 'draft' | 'published';
          } | null;
        }>;
      }>>(`/api/rich-menu-groups/external?accountId=${encodeURIComponent(accountId)}`),

    deleteExternal: (richMenuId: string, accountId: string) =>
      fetchApi<ApiResponse<null>>(
        `/api/rich-menu-groups/external/${richMenuId}?accountId=${encodeURIComponent(accountId)}`,
        { method: 'DELETE' },
      ),

    importFromLine: (richMenuId: string, accountId: string) =>
      fetchApi<ApiResponse<{ id: string; name: string }>>(
        `/api/rich-menu-groups/import?accountId=${encodeURIComponent(accountId)}&richMenuId=${encodeURIComponent(richMenuId)}`,
        { method: 'POST' },
      ),

    // LINE 上の rich menu 画像を admin proxy 経由で取得する URL。
    // <img src> として使う。staff 認証必要 (admin 経由なので browser fetch すると
    // クッキーや Authorization が必要 — 代わりに admin が cache-busting できる
    // タイムスタンプを付けるパターンで利用)。
    externalImageUrl: (richMenuId: string, accountId: string) =>
      `${API_URL}/api/rich-menu-groups/external/${richMenuId}/image?accountId=${encodeURIComponent(accountId)}`,

    applyToTag: (
      groupId: string,
      params:
        | { mode: 'bulk-link'; tagId: string | null }
        | { mode: 'set-default' },
    ) =>
      fetchApi<
        ApiResponse<{ chunks: number; total: number; message?: string; mode?: string }>
      >(`/api/rich-menu-groups/${groupId}/apply-to-tag`, {
        method: 'POST',
        body: JSON.stringify(params),
      }),

    // 画像 upload は Content-Type を image/* で送るので fetchApi を使わず直接 fetch。
    uploadImage: async (groupId: string, pageId: string, file: File) => {
      const csrf = getCsrfToken();
      const res = await fetch(
        `${API_URL}/api/rich-menu-groups/${groupId}/pages/${pageId}/image`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': file.type,
            ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          },
          body: file,
        },
      );
      const body = (await res.json()) as ApiResponse<{
        imageR2Key: string;
        imageContentType: string;
        size: 'large' | 'compact';
      }>;
      if (!body.success) {
        throw new Error(body.error ?? `upload failed: ${res.status}`);
      }
      return body;
    },

    // 注: <img src> では Authorization ヘッダを送れないため、Worker 側で
    //   この path のみ auth ミドルウェアの除外パスに加えるか、
    //   あるいは将来的に署名付き URL を発行する仕組みに切り替える必要がある。
    //   v1 ではドラフト編集中のプレビュー用 = 認証バイパスでも実害は低いので、
    //   後続 PR で worker 側を whitelist 化する想定。
    imageUrl: (key: string) =>
      `${API_URL}/api/rich-menu-images/${encodeURIComponent(key)}`,
  },
  messageTemplates: {
    list: () =>
      fetchApi<ApiResponse<Array<{
        id: string
        name: string
        messageType: string
        messageContent: string
        createdAt: string
        updatedAt: string
      }>>>('/api/message-templates'),
  },
  entryRoutes: {
    list: () => fetchApi<ApiResponse<EntryRoute[]>>('/api/entry-routes'),
    get: (id: string) => fetchApi<ApiResponse<EntryRoute>>(`/api/entry-routes/${id}`),
    create: (data: CreateEntryRouteInput) =>
      fetchApi<ApiResponse<EntryRoute>>('/api/entry-routes', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<CreateEntryRouteInput>) =>
      fetchApi<ApiResponse<EntryRoute>>(`/api/entry-routes/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/entry-routes/${id}`, { method: 'DELETE' }),
    funnel: (id: string) =>
      fetchApi<ApiResponse<EntryRouteFunnel>>(`/api/entry-routes/${id}/funnel`),
  },
  // tracked_links は別管理だが /inflow-links 一覧で「(未登録)」誤表示を防ぐため
  // 同ページから参照する。Worker の applyRefAttribution は entry_routes → tracked_links
  // の順でフォールバックするので、tracked_links 登録済み ref は実際にはシナリオ発火している。
  trackedLinks: {
    list: () =>
      fetchApi<
        ApiResponse<
          Array<{
            id: string
            name: string
            originalUrl: string
            trackingUrl: string
            tagId: string | null
            scenarioId: string | null
            introTemplateId: string | null
            rewardTemplateId: string | null
            isActive: boolean
            clickCount: number
            createdAt: string
            updatedAt: string
          }>
        >
      >('/api/tracked-links'),
  },
  pools: {
    list: () => fetchApi<ApiResponse<TrafficPool[]>>('/api/traffic-pools'),
    get: (id: string) => fetchApi<ApiResponse<TrafficPool>>(`/api/traffic-pools/${id}`),
    create: (data: { slug: string; name: string; activeAccountId: string }) =>
      fetchApi<ApiResponse<TrafficPool>>('/api/traffic-pools', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (
      id: string,
      data: Partial<{ name: string; activeAccountId: string; isActive: boolean }>,
    ) =>
      fetchApi<ApiResponse<TrafficPool>>(`/api/traffic-pools/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchApi<ApiResponse<null>>(`/api/traffic-pools/${id}`, { method: 'DELETE' }),
    accounts: {
      list: (poolId: string) =>
        fetchApi<ApiResponse<PoolAccount[]>>(`/api/traffic-pools/${poolId}/accounts`),
      add: (poolId: string, lineAccountId: string) =>
        fetchApi<ApiResponse<PoolAccount>>(`/api/traffic-pools/${poolId}/accounts`, {
          method: 'POST',
          body: JSON.stringify({ lineAccountId }),
        }),
      toggle: (poolId: string, accountId: string, isActive: boolean) =>
        fetchApi<ApiResponse<PoolAccount>>(
          `/api/traffic-pools/${poolId}/accounts/${accountId}`,
          {
            method: 'PUT',
            body: JSON.stringify({ isActive }),
          },
        ),
      remove: (poolId: string, accountId: string) =>
        fetchApi<ApiResponse<null>>(
          `/api/traffic-pools/${poolId}/accounts/${accountId}`,
          { method: 'DELETE' },
        ),
    },
  },
  affiliateOffers: {
    list: (params?: { activeOnly?: boolean }) => {
      const qs = params?.activeOnly ? '?activeOnly=true' : ''
      return fetchApi<{ success: boolean; data: AffiliateOffer[] }>(`/api/affiliate-offers${qs}`)
    },
    get: (id: string) =>
      fetchApi<{ success: boolean; data: AffiliateOffer }>(`/api/affiliate-offers/${id}`),
    create: (data: {
      name: string
      description?: string | null
      rewardAmount?: number
      lineAccountId?: string | null
      tagId?: string | null
      scenarioId?: string | null
    }) =>
      fetchApi<{ success: boolean; data: AffiliateOffer }>('/api/affiliate-offers', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<{
      name: string
      description: string | null
      rewardAmount: number
      lineAccountId: string | null
      tagId: string | null
      scenarioId: string | null
      isActive: boolean
    }>) =>
      fetchApi<{ success: boolean; data: AffiliateOffer }>(`/api/affiliate-offers/${id}`, {
        method: 'PUT',
        body: JSON.stringify(data),
      }),
  },
  conversionApprovals: {
    list: (params?: { status?: 'pending' | 'approved' | 'rejected'; limit?: number; offset?: number }) => {
      const p = new URLSearchParams()
      if (params?.status) p.set('status', params.status)
      if (params?.limit !== undefined) p.set('limit', String(params.limit))
      if (params?.offset !== undefined) p.set('offset', String(params.offset))
      const qs = p.toString()
      return fetchApi<{ success: boolean; data: ConversionApprovalItem[] }>(
        `/api/conversions/approvals${qs ? `?${qs}` : ''}`,
      )
    },
    approve: (eventId: string) =>
      fetchApi<{ success: boolean; data?: { id: string; approvalStatus: string }; error?: string }>(
        `/api/conversions/events/${eventId}/approval`,
        { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) },
      ),
    reject: (eventId: string) =>
      fetchApi<{ success: boolean; data?: { id: string; approvalStatus: string }; error?: string }>(
        `/api/conversions/events/${eventId}/approval`,
        { method: 'PATCH', body: JSON.stringify({ status: 'rejected' }) },
      ),
  },
  duplicates: {
    stats: (options?: { forceRefresh?: boolean }) =>
      fetchApi<ApiResponse<{
        totalFollowing: number;
        uniquePeople: number;
        friendDups: number;
        duplicateGroups: number;
        wastedPerBroadcastYen: number;
        msgUnitYen: number;
        perAccount: Array<{
          accountId: string;
          accountName: string;
          friends: number;
          dups: number;
          dupRate: number;
        }>;
        // Optional during rolling deploys when an older worker is live.
        pairwiseOverlap?: Array<{
          fromAccountId: string;
          toAccountId: string;
          overlap: number;
        }>;
        // Optional during rolling deploys when an older worker is live.
        computedAt?: string;
      }>>(options?.forceRefresh ? '/api/duplicates/stats?refresh=1' : '/api/duplicates/stats'),
  },
  uploads: {
    /**
     * 既存 /api/images エンドポイントを叩いて画像をアップロードする。
     * 10MB 超 / image/* 以外は 400 で返る。
     */
    image: async (file: File): Promise<ApiResponse<{ id: string; key: string; url: string; mimeType: string; size: number }>> => {
      const buf = await file.arrayBuffer()
      return fetchApi<ApiResponse<{ id: string; key: string; url: string; mimeType: string; size: number }>>('/api/images', {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: buf,
      })
    },
  },

  // ─── 志望校選び塾 CRM (M2: 選考ボード + 配席 / M3: 当落通知 / M4: 診断) ───
  juku: {
    applications: {
      list: (params: JukuBoardParams = {}) => {
        const query = new URLSearchParams()
        const put = (key: string, value: string | number | undefined | null) => {
          if (value !== undefined && value !== null && value !== '') query.set(key, String(value))
        }
        put('cohort', params.cohort)
        put('round', params.round)
        put('status', params.status?.join(','))
        put('classCode', params.classCode?.join(','))
        put('diagnosis', params.diagnosis)
        put('linked', params.linked)
        put('waitlistOpt', params.waitlistOpt)
        put('marks', params.marks?.join(','))
        put('choiceClass', params.choiceClass)
        put('choiceScope', params.choiceScope)
        put('q', params.q)
        put('sort', params.sort)
        if (params.includeDuplicateOld) query.set('includeDuplicateOld', '1')
        return fetchApi<ApiResponse<JukuBoardResponse>>(`/api/juku/applications?${query}`)
      },
      get: (id: string) =>
        fetchApi<ApiResponse<JukuApplicationDetail>>(`/api/juku/applications/${id}`),
      transitions: (id: string) =>
        fetchApi<ApiResponse<JukuTransitionOptions>>(`/api/juku/transitions/${id}`),
      transition: (id: string, body: JukuTransitionRequest) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/transition`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      bulkTransition: (body: {
        action: JukuTransitionAction
        targets: Array<{ id: string; expectedRev: string }>
        rejectionReason?: JukuRejectionReasonCode
      }) =>
        jukuWrite<JukuBulkTransitionResult>('/api/juku/applications/bulk-transition', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      patch: (id: string, body: JukuPatchRequest) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      linkFriend: (id: string, body: { friendId: string; expectedRev: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/link-friend`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      unlinkFriend: (id: string, body: { expectedRev: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/unlink-friend`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      clearDuplicate: (id: string, body: { expectedRev: string; reason?: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/clear-duplicate`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      /**
       * 受講資格の剥奪 / 回復 (§10-2)。理由必須。剥奪は confirmed 経験のある
       * 応募のみ（entitlement の `revoked` は「一度 confirmed になった後」の意味）
       */
      entitlementRevoke: (id: string, body: { reason: string; expectedRev: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/entitlement-revoke`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      entitlementRestore: (id: string, body: { reason: string; expectedRev: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/entitlement-restore`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      /** 資格喪失の裁定履歴 (§12-3 の運用画面) */
      entitlementAdjudications: (id: string) =>
        fetchApi<
          ApiResponse<{
            adjudications: Array<{
              id: string
              action: 'revoke' | 'restore'
              reason: string
              actorName: string | null
              createdAt: string
            }>
          }>
        >(`/api/juku/applications/${id}/entitlement-adjudications`),
      /** 代替連絡の記録。当該種別を消化済みにする (繰り上げは 48h 起算) */
      altContact: (id: string, body: { type: JukuNotificationType; expectedRev: string }) =>
        jukuWrite<JukuApplicationState>(`/api/juku/applications/${id}/alt-contact`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
    },
    /** 決済 (§12-1)。発行と個別送信はどちらも応募 id 起点 */
    payments: {
      /**
       * 決済の発行 (§6-1)。`dueAt` を省略できるのは繰り上げ (promoted) だけで、
       * その場合は発行時刻 + 48h の暫定期限が入る
       */
      issue: (body: { applicationId: string; dueAt?: string }) =>
        jukuWrite<{ payment: JukuPaymentView; created: boolean; paymentUrl: string }>(
          '/api/juku/payments',
          { method: 'POST', body: JSON.stringify(body) },
        ),
      /**
       * 決済リンクの個別送信 (§12-1)。当落通知の push が失敗確定した宛先への
       * 再送経路。live 行が無ければ発行までこの 1 手が担う
       */
      sendLink: (applicationId: string) =>
        jukuWrite<{ paymentId: string; deadlineSynced: boolean }>(
          `/api/juku/payments/${applicationId}/send-link`,
          { method: 'POST' },
        ),
      /**
       * 期限延長 (§12-3)。繰り上げなら応募の締切も同値へ揃う。既送 URL は
       * そのまま生きる（リンクは対象に紐づき不変）
       */
      extend: (applicationId: string, dueAt: string) =>
        jukuWrite<{ paymentId: string; dueAt: string }>(
          `/api/juku/payments/${applicationId}/extend`,
          { method: 'POST', body: JSON.stringify({ dueAt }) },
        ),
      /**
       * 期限切れの再有効化 (§12-3)。締切超過後の救済は延長では効かない
       * (`/pay` は有効な決済が無いと「受付終了」になる)
       */
      reactivate: (applicationId: string, body: { paymentId: string; dueAt: string }) =>
        jukuWrite<{ paymentId: string; dueAt: string }>(
          `/api/juku/payments/${applicationId}/reactivate`,
          { method: 'POST', body: JSON.stringify(body) },
        ),
      /** 決済取消 (§12-3)。取消後の再発行は §6-1 の発行がそのまま担う */
      cancel: (applicationId: string) =>
        jukuWrite<{ paymentId: string }>(`/api/juku/payments/${applicationId}/cancel`, {
          method: 'POST',
        }),
      /** リンクの無効化 / 再有効化。無効化は生きた決済セッションも閉じる */
      setLinkRevoked: (applicationId: string, revoked: boolean) =>
        jukuWrite<{ applicationId: string; revoked: boolean }>(
          `/api/juku/payments/${applicationId}/link/revoke`,
          { method: 'POST', body: JSON.stringify({ revoked }) },
        ),
      /**
       * トークン再生成（漏洩対応）。**既送 URL は無効化される** — 無効化と違い、
       * 本人には新しい URL を個別送信で届け直す必要がある
       */
      regenerateLink: (applicationId: string) =>
        jukuWrite<{ paymentUrl: string }>(
          `/api/juku/payments/${applicationId}/link/regenerate`,
          { method: 'POST' },
        ),
    },
    /** 診断結果のオンデマンド照会 (§11-5)。定期取得の窓には影響しない */
    syncDiagnosis: (body: { lineUserId?: string; applicationId?: string }) =>
      jukuWrite<JukuDiagnosisSyncResult>('/api/juku/diagnosis/sync', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    friendCandidates: (applicationId: string, q: string) =>
      fetchApi<ApiResponse<{ candidates: JukuFriendCandidate[] }>>(
        `/api/juku/friend-candidates?applicationId=${encodeURIComponent(applicationId)}&q=${encodeURIComponent(q)}`,
      ),
    classes: (cohort?: string) =>
      fetchApi<ApiResponse<{ cohort: string; classes: JukuClassStat[] }>>(
        `/api/juku/classes${cohort ? `?cohort=${encodeURIComponent(cohort)}` : ''}`,
      ),
    flags: {
      add: (body: { friendId: string; kind: JukuFlagKind; reason: string }) =>
        jukuWrite<{ kind: string }>('/api/juku/flags', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      remove: (body: { friendId: string; kind: JukuFlagKind }) =>
        jukuWrite<{ removed: boolean }>('/api/juku/flags', {
          method: 'DELETE',
          body: JSON.stringify(body),
        }),
    },
    integrity: (cohort?: string) =>
      fetchApi<ApiResponse<JukuIntegrityResponse>>(
        `/api/juku/integrity${cohort ? `?cohort=${encodeURIComponent(cohort)}` : ''}`,
      ),
    /**
     * 決済 / 診断の整合操作 (§12-2)。解消は一覧の `rawError` をそのまま
     * `expectedError` に渡す生文字列 CAS — 組み直すとキー順の差で必ず 409 になる。
     */
    integrityOps: {
      resolvePayment: (id: string, expectedError: string) =>
        jukuWrite<{ resolved: boolean }>(`/api/juku/integrity/payments/${id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ expectedError }),
        }),
      /** legacy 行 (作用の実行有無が不明) はサーバ側で 409 に落ちる */
      reprocessEvent: (id: string) =>
        jukuWrite<{ id: string }>(`/api/juku/integrity/payments/events/${id}/reprocess`, {
          method: 'POST',
        }),
      /** `failed` = 再試行 / `held` = 裁定後の effects 実行。**別の操作** */
      runEffects: (id: string, from: 'failed' | 'held') =>
        jukuWrite<{ id: string }>(`/api/juku/integrity/payments/${id}/effects`, {
          method: 'POST',
          body: JSON.stringify({ from }),
        }),
      confirmNotification: (id: string, result: 'success' | 'failed', reason?: string) =>
        jukuWrite<{ id: string }>(
          `/api/juku/integrity/payments/notifications/${id}/confirm`,
          { method: 'POST', body: JSON.stringify({ result, reason }) },
        ),
      resolveDiagnosis: (id: string, expectedError: string) =>
        jukuWrite<{ resolved: boolean }>(`/api/juku/integrity/diagnosis/${id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ expectedError }),
        }),
      resolveIntakeError: (id: string) =>
        jukuWrite<{ id: string }>(
          `/api/juku/integrity/diagnosis/intake-errors/${id}/resolve`,
          { method: 'POST' },
        ),
      /** C6a: `confirm` は結果不明の手動確定 / `retry` は上限到達のリセット */
      resultUrlSend: (
        id: string,
        body: { action: 'confirm'; result: 'sent' | 'failed' } | { action: 'retry' },
      ) =>
        jukuWrite<{ id: string }>(`/api/juku/integrity/diagnosis/${id}/result-url`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
    },
    intake: {
      retry: (formSubmissionId: string) =>
        jukuWrite<{ applicationId: string; failures: Array<{ step: string }> }>(
          '/api/juku/intake/retry',
          { method: 'POST', body: JSON.stringify({ formSubmissionId }) },
        ),
      confirmResolve: (body: {
        applicationId: string
        result: 'sent' | 'failed'
        expectedRev: string
      }) =>
        jukuWrite<JukuApplicationState>('/api/juku/intake/confirm-resolve', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
    },
    notifications: {
      summary: (cohort: string, round?: number) => {
        const query = new URLSearchParams({ cohort })
        if (round !== undefined) query.set('round', String(round))
        return fetchApi<ApiResponse<JukuNotificationSummary>>(
          `/api/juku/notifications/summary?${query}`,
        )
      },
      test: (body: JukuNotificationSendRequest) =>
        jukuWrite<JukuNotificationTestResult>('/api/juku/notifications/test', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      send: (body: JukuNotificationSendRequest) =>
        jukuWrite<JukuNotificationSendResult>('/api/juku/notifications/send', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      /** 結果不明 (と中断で残った送信中) の手動解消。これが唯一の解消操作 */
      resolve: (notificationId: string, result: 'success' | 'failed') =>
        jukuWrite<{ notificationId: string; result: string }>(
          `/api/juku/notifications/${notificationId}/resolve`,
          { method: 'POST', body: JSON.stringify({ result }) },
        ),
      closeRun: (runId: string) =>
        jukuWrite<{ runId: string; status: string }>(
          `/api/juku/notifications/runs/${runId}/close`,
          { method: 'POST', body: JSON.stringify({}) },
        ),
    },
    /** 紐づけ解消 (UC5)。すべて owner/admin 限定 — 誤紐づけは通知の誤配に直結する */
    diagnosis: {
      unmatched: (archived = false) =>
        fetchApi<ApiResponse<{ archived: boolean; results: JukuUnmatchedDiagnosis[] }>>(
          `/api/juku/diagnosis/unmatched${archived ? '?archived=1' : ''}`,
        ),
      /**
       * `expectedCurrentDiagnosisId` は必須 (現在診断なしと認識しているなら null)。
       * 画面が差し替え警告を出した時点の認識をサーバーが検証し、ずれていれば 409。
       */
      link: (
        id: string,
        applicationId: string,
        expectedCurrentDiagnosisId: string | null,
      ) =>
        jukuWrite<{ diagnosis: JukuDiagnosisResultView | null; replaced: boolean }>(
          `/api/juku/diagnosis/${id}/link`,
          {
            method: 'POST',
            body: JSON.stringify({ applicationId, expectedCurrentDiagnosisId }),
          },
        ),
      unlink: (id: string) =>
        jukuWrite<{ diagnosis: JukuDiagnosisResultView | null }>(
          `/api/juku/diagnosis/${id}/unlink`,
          { method: 'POST', body: JSON.stringify({}) },
        ),
      archive: (id: string) =>
        jukuWrite<{ id: string; archived: boolean }>(`/api/juku/diagnosis/${id}/archive`, {
          method: 'POST',
          body: JSON.stringify({}),
        }),
      unarchive: (id: string) =>
        jukuWrite<{ id: string; archived: boolean }>(`/api/juku/diagnosis/${id}/unarchive`, {
          method: 'POST',
          body: JSON.stringify({}),
        }),
    },
    formSettings: {
      save: (body: {
        formId: string
        lineAccountId: string
        cohort: string
        round: number
        isOpen: boolean
      }) =>
        fetchApi<ApiResponse<{ formId: string; isOpen: boolean }>>('/api/juku/form-settings', {
          method: 'PUT',
          body: JSON.stringify(body),
        }),
    },
    /** 集客ダッシュボード (§7)。owner / admin 限定 (staff はサーバーで 403) */
    dashboard: (params: { cohort?: string; round?: number | null } = {}) => {
      const query = new URLSearchParams()
      if (params.cohort) query.set('cohort', params.cohort)
      if (params.round != null) query.set('round', String(params.round))
      const qs = query.toString()
      return fetchApi<ApiResponse<JukuDashboardResponse>>(
        `/api/juku/dashboard${qs ? `?${qs}` : ''}`,
      )
    },
    /** 期設定と取り込み先 OA (§2.3)。重複・別 OA 設定はサーバーが 400 / 409 を返す */
    seminarSyncConfig: {
      save: (body: { lineAccountId: string; cohorts: JukuSeminarCohortWindow[] }) =>
        jukuWrite<{ lineAccountId: string; cohorts: JukuSeminarCohortWindow[] }>(
          '/api/juku/seminar-sync-config',
          { method: 'PUT', body: JSON.stringify(body) },
        ),
    },
    seminarIntegrity: {
      /**
       * 「確認済み」マーク (§10)。`expectedError` は一覧の `rawError` をそのまま渡す。
       * 表示後に同期が追記していれば 409 + 最新の events が返る。
       */
      resolve: (id: string, expectedError: string) =>
        jukuWrite<{ id: string }>(`/api/juku/integrity/seminar/${id}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ expectedError }),
        }),
    },
  },
}

// ----------------------------------------------------------------
// Booking API client (admin endpoints scoped by ?account_id=)
// ----------------------------------------------------------------

export interface BookingMenu {
  id: string;
  name: string;
  category_label: string | null;
  description: string | null;
  duration_minutes: number;
  buffer_after_minutes: number;
  base_price: number;
  sort_order: number;
  is_active: number;
  auto_tag_id: string | null;
}

export interface BookingStaff {
  id: string;
  name: string;
  display_name: string;
  role: string | null;
  profile_image_url: string | null;
  bio: string | null;
  sort_order: number;
  is_designation_optional: number;
  is_active: number;
}

export interface BookingShift {
  id: string;
  work_date: string;
  start_time: string;
  end_time: string;
}

export interface StaffMenuMatrix {
  menu_id: string;
  name: string;
  is_offered: number;
  override_duration_minutes: number | null;
  override_price: number | null;
}

export interface BookingRequest {
  id: string;
  friend_id: string;
  starts_at: string;
  ends_at: string;
  status: string;
  customer_note: string | null;
  internal_note: string | null;
  price_at_booking: number;
  menu_name: string;
  staff_name: string;
  friend_name: string | null;
}

function withAccount(path: string, accountId: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}account_id=${encodeURIComponent(accountId)}`;
}

export const bookingApi = {
  // Menus
  listMenus: (accountId: string) =>
    fetchApi<{ menus: BookingMenu[] }>(withAccount('/api/booking/admin/menus', accountId)),
  createMenu: (accountId: string, body: Partial<BookingMenu>) =>
    fetchApi<{ id: string }>(withAccount('/api/booking/admin/menus', accountId), {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateMenu: (accountId: string, id: string, body: Partial<BookingMenu>) =>
    fetchApi<{ ok: true }>(withAccount(`/api/booking/admin/menus/${id}`, accountId), {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteMenu: (accountId: string, id: string) =>
    fetchApi<{ ok: true }>(withAccount(`/api/booking/admin/menus/${id}`, accountId), {
      method: 'DELETE',
    }),
  // Staff
  listStaff: (accountId: string) =>
    fetchApi<{ staff: BookingStaff[] }>(withAccount('/api/booking/admin/staff', accountId)),
  createStaff: (accountId: string, body: Partial<BookingStaff>) =>
    fetchApi<{ id: string }>(withAccount('/api/booking/admin/staff', accountId), {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateStaff: (accountId: string, id: string, body: Partial<BookingStaff>) =>
    fetchApi<{ ok: true }>(withAccount(`/api/booking/admin/staff/${id}`, accountId), {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteStaff: (accountId: string, id: string) =>
    fetchApi<{ ok: true }>(withAccount(`/api/booking/admin/staff/${id}`, accountId), {
      method: 'DELETE',
    }),
  // staff_menus matrix
  getStaffMenus: (accountId: string, staffId: string) =>
    fetchApi<{ matrix: StaffMenuMatrix[] }>(
      withAccount(`/api/booking/admin/staff/${staffId}/menus`, accountId),
    ),
  putStaffMenus: (
    accountId: string,
    staffId: string,
    menus: Array<{
      menu_id: string;
      is_offered: boolean;
      override_duration_minutes?: number | null;
      override_price?: number | null;
    }>,
  ) =>
    fetchApi<{ ok: true }>(
      withAccount(`/api/booking/admin/staff/${staffId}/menus`, accountId),
      { method: 'PUT', body: JSON.stringify({ menus }) },
    ),
  // Shifts
  getShifts: (accountId: string, staffId: string) =>
    fetchApi<{ shifts: BookingShift[] }>(
      withAccount(`/api/booking/admin/staff/${staffId}/shifts`, accountId),
    ),
  putShifts: (
    accountId: string,
    staffId: string,
    shifts: Array<{ work_date: string; start_time: string; end_time: string }>,
  ) =>
    fetchApi<{ ok: true; count: number }>(
      withAccount(`/api/booking/admin/staff/${staffId}/shifts`, accountId),
      { method: 'PUT', body: JSON.stringify({ shifts }) },
    ),
  deleteShift: (accountId: string, staffId: string, shiftId: string) =>
    fetchApi<{ ok: true }>(
      withAccount(`/api/booking/admin/staff/${staffId}/shifts/${shiftId}`, accountId),
      { method: 'DELETE' },
    ),
  generateShifts: (
    accountId: string,
    staffId: string,
    body: {
      from_date: string;
      weeks: number;
      weekly_template: Record<string, { start: string; end: string } | null>;
    },
  ) =>
    fetchApi<{ inserted: number }>(
      withAccount(`/api/booking/admin/staff/${staffId}/shifts/generate`, accountId),
      { method: 'POST', body: JSON.stringify(body) },
    ),
  // Requests
  listRequests: (accountId: string, status: string = 'requested') =>
    fetchApi<{ requests: BookingRequest[] }>(
      withAccount(`/api/booking/admin/requests?status=${status}`, accountId),
    ),
  decideRequest: (
    accountId: string,
    id: string,
    action: 'approve' | 'reject' | 'cancel' | 'no_show' | 'complete',
  ) =>
    fetchApi<{ status: string }>(
      withAccount(`/api/booking/admin/requests/${id}`, accountId),
      { method: 'PATCH', body: JSON.stringify({ action }) },
    ),
  pendingCount: (accountId: string) =>
    fetchApi<{ count: number }>(withAccount('/api/booking/admin/pending-count', accountId)),
};

// ============================================================
// Event-booking admin API
// ============================================================

export interface EventListItem {
  id: string;
  name: string;
  venue_name: string | null;
  venue_url: string | null;
  image_url: string | null;
  description: string | null;
  description_centered: number;
  max_bookings_per_friend: number | null;
  requires_approval: number;
  cancel_deadline_hours_before: number | null;
  reminder_day_before_enabled: number;
  reminder_hours_before: number | null;
  is_published: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  next_slot_starts_at: string | null;
  total_capacity: number | null;
  total_active: number;
  pending_count: number;
  // Multi-account fields (migration 040)
  target_type?: 'single' | 'multi-account-dedup';
  account_ids?: string | string[] | null;
  line_account_id?: string;
}

export interface EventDetail {
  id: string;
  name: string;
  venue_name: string | null;
  venue_url: string | null;
  image_url: string | null;
  description: string | null;
  description_centered: number;
  max_bookings_per_friend: number | null;
  requires_approval: number;
  cancel_deadline_hours_before: number | null;
  reminder_day_before_enabled: number;
  reminder_hours_before: number | null;
  is_published: number;
  sort_order: number;
  confirmation_message_extra: string | null;
  reminder_message_extra: string | null;
  og_title: string | null;
  og_description: string | null;
  og_image_url: string | null;
  // Multi-account fields (migration 040, broadcasts と同パターン)
  target_type?: 'single' | 'multi-account-dedup';
  // Worker は JSON 文字列で返す。UI 側で parse して string[] を扱う。
  account_ids?: string | string[] | null;
  dedup_priority?: string | string[] | null;
  line_account_id?: string;
}

export interface EventSlot {
  id: string;
  event_id: string;
  starts_at: string;
  ends_at: string;
  capacity: number | null;
  is_active: number;
  sort_order: number;
  active_count?: number;
}

export interface EventBookingItem {
  id: string;
  event_id: string;
  slot_id: string;
  friend_id: string;
  line_account_id: string;
  status: string;
  customer_note: string | null;
  internal_note: string | null;
  requested_at: string;
  decided_at: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  slot_starts_at: string;
  slot_ends_at: string;
  friend_display_name: string | null;
  friend_line_user_id: string | null;
}

export const eventsApi = {
  listEvents: (accountId: string) =>
    fetchApi<{ items: EventListItem[] }>(
      withAccount('/api/events/admin/events', accountId),
    ),
  getEvent: (accountId: string, id: string) =>
    fetchApi<EventDetail>(
      withAccount(`/api/events/admin/events/${id}`, accountId),
    ),
  createEvent: (accountId: string, body: Partial<EventDetail>) =>
    fetchApi<EventDetail>(
      withAccount('/api/events/admin/events', accountId),
      { method: 'POST', body: JSON.stringify(body) },
    ),
  updateEvent: (accountId: string, id: string, body: Partial<EventDetail>) =>
    fetchApi<EventDetail>(
      withAccount(`/api/events/admin/events/${id}`, accountId),
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  deleteEvent: (accountId: string, id: string) =>
    fetchApi<void>(
      withAccount(`/api/events/admin/events/${id}`, accountId),
      { method: 'DELETE' },
    ),

  listSlots: (accountId: string, eventId: string) =>
    fetchApi<{ items: EventSlot[] }>(
      withAccount(`/api/events/admin/events/${eventId}/slots`, accountId),
    ),
  createSlots: (
    accountId: string,
    eventId: string,
    slots: Array<{ starts_at: string; ends_at: string; capacity: number | null; is_active?: number; sort_order?: number }>,
  ) =>
    fetchApi<{ items: EventSlot[] }>(
      withAccount(`/api/events/admin/events/${eventId}/slots`, accountId),
      { method: 'POST', body: JSON.stringify({ slots }) },
    ),
  updateSlot: (accountId: string, eventId: string, slotId: string, body: Partial<EventSlot>) =>
    fetchApi<EventSlot>(
      withAccount(`/api/events/admin/events/${eventId}/slots/${slotId}`, accountId),
      { method: 'PUT', body: JSON.stringify(body) },
    ),
  deleteSlot: (accountId: string, eventId: string, slotId: string) =>
    fetchApi<void>(
      withAccount(`/api/events/admin/events/${eventId}/slots/${slotId}`, accountId),
      { method: 'DELETE' },
    ),

  listBookings: (
    accountId: string,
    eventId: string,
    filters: { status?: string; slot_id?: string } = {},
  ) => {
    const qs: string[] = [];
    if (filters.status) qs.push(`status=${encodeURIComponent(filters.status)}`);
    if (filters.slot_id) qs.push(`slot_id=${encodeURIComponent(filters.slot_id)}`);
    const tail = qs.length > 0 ? `?${qs.join('&')}` : '';
    return fetchApi<{ items: EventBookingItem[] }>(
      withAccount(`/api/events/admin/events/${eventId}/bookings${tail}`, accountId),
    );
  },
  decideBooking: (
    accountId: string,
    eventId: string,
    bookingId: string,
    action: 'confirm' | 'reject',
    reason?: string,
  ) =>
    fetchApi<EventBookingItem>(
      withAccount(`/api/events/admin/events/${eventId}/bookings/${bookingId}/decide`, accountId),
      { method: 'POST', body: JSON.stringify({ action, reason }) },
    ),
  adminCancelBooking: (accountId: string, eventId: string, bookingId: string) =>
    fetchApi<{ ok: true }>(
      withAccount(`/api/events/admin/events/${eventId}/bookings/${bookingId}/cancel`, accountId),
      { method: 'POST' },
    ),
  updateBooking: (
    accountId: string,
    eventId: string,
    bookingId: string,
    body: { internal_note?: string | null; status?: 'attended' | 'no_show' },
  ) =>
    fetchApi<EventBookingItem>(
      withAccount(`/api/events/admin/events/${eventId}/bookings/${bookingId}`, accountId),
      { method: 'PUT', body: JSON.stringify(body) },
    ),

  pendingCount: (accountId: string) =>
    fetchApi<{ count: number }>(
      withAccount('/api/events/admin/events/notifications/pending', accountId),
    ),
};
