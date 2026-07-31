// =============================================================================
// 集客ファネル・ダッシュボード — 共有型 (camelCase。D1 の snake_case 列に 1:1 対応)
// 実装要件定義書 docs/maginavi-juku-funnel-dashboard-impl.md §2.4 / §7
// =============================================================================

/** maginavi 側の申込状態。参加判定の正は attendedAt であって status ではない */
export type JukuSeminarStatus = 'registered' | 'cancelled' | 'attended';

/** maginavi 説明会申込の取り込みミラー 1 行 */
export interface JukuSeminarRegistration {
  id: string;
  lineAccountId: string;
  externalId: string;
  lineUserId: string;
  friendId: string | null;
  cohort: string | null;
  sessionId: string;
  sessionDate: string;
  sessionStartAt: string;
  status: JukuSeminarStatus;
  attendedAt: string | null;
  registeredAt: string;
  deletedAt: string | null;
  sourceUpdatedAt: string;
  integrityError: string | null;
  syncedAt: string;
}

/**
 * 日次推移の段。DB 側に CHECK は無く (判断 #2)、この union と
 * observeJukuMilestones のランタイム検証が値域の正になる。
 */
export type JukuFunnelStage = 'seminar_registered' | 'seminar_attended' | 'applied';

export interface JukuFunnelMilestone {
  id: string;
  lineAccountId: string;
  cohort: string;
  stage: JukuFunnelStage;
  /** seminar_* = lineUserId / applied = friendId */
  subjectKey: string;
  reachedAt: string;
  /** reachedAt の JST 日付 (YYYY-MM-DD) */
  reachedOn: string;
}

/** 人の判断が要る不整合の種別 (Phase 1 §6-4 要件 G の 4 事象) */
export type JukuSeminarIntegrityEventType =
  | 'attended_regression'
  | 'line_user_id_changed'
  | 'tombstone'
  | 'cohort_moved';

/**
 * 検知時点の帰属を旧・新の両方で残す。milestone の再導出 target は
 * 「未解消イベント全体と現在値に現れる lineUserId × cohort の直積」で作るため、
 * 旧値がここに無いと移送元の milestone を辿れない (§4 手順 8)。
 */
export interface JukuSeminarIntegrityEventDetail {
  lineUserId?: string | null;
  previousLineUserId?: string | null;
  cohort?: string | null;
  previousCohort?: string | null;
  previousFriendId?: string | null;
  previousAttendedAt?: string | null;
  previousStatus?: JukuSeminarStatus | null;
  status?: JukuSeminarStatus | null;
  externalId?: string | null;
  /** tombstone 時点でその人が持っていた機械導出タグ名 */
  tags?: string[];
  /**
   * tombstone 記録の根拠が milestone 側だったか (Phase 1 §6-4 の「タグまたは
   * milestone の根拠」の OR のどちら側で拾ったか)。friend 未解決で `tags` が空の行が
   * なぜ integrity に出ているかを人が判断できるようにする。
   */
  milestoneEvidence?: boolean;
  /** 上記が true のとき、tombstone で変化・消失する stage */
  milestoneStages?: JukuFunnelStage[];
}

export interface JukuSeminarIntegrityEvent {
  type: JukuSeminarIntegrityEventType;
  detail: JukuSeminarIntegrityEventDetail;
  detectedAt: string;
}

/** 期 (cohort) の帰属区間。JST の半開区間 [from, to) */
export interface JukuSeminarCohortWindow {
  cohort: string;
  from: string;
  to: string;
}

/** account_settings の juku_seminar_sync_config に入る値 */
export interface JukuSeminarSyncConfig {
  cohorts: JukuSeminarCohortWindow[];
}

/** 設定パネル用。PUT が lineAccountId 必須なので更新先も返す */
export interface JukuSeminarSyncConfigView extends JukuSeminarSyncConfig {
  lineAccountId: string | null;
}

export interface JukuSeminarSyncCounts {
  fetched: number;
  created: number;
  updated: number;
  invalid: number;
  unassigned: number;
  integrity: number;
}

/** account_settings の juku_seminar_sync_status に入る値 */
export interface JukuSeminarSyncStatus {
  lastSuccessAt?: string | null;
  lastErrorAt?: string | null;
  lastError?: string | null;
  lastCounts?: JukuSeminarSyncCounts | null;
  /** 部分完走の走査状態。再開は cursor そのもので行う */
  partialCursor?: string | null;
  partialUpdatedSince?: string | null;
  /** 走査列の最初の実行の開始時刻。完走時に lastSuccessAt へ書く値 */
  scanStartedAt?: string | null;
}

// ── ダッシュボード応答 (§7) ───────────────────────────────────────────────────

export type JukuFunnelStageKey =
  | 'seminar_registered_held'
  | 'seminar_attended'
  | 'applied'
  | 'accepted'
  | 'confirmed';

export interface JukuDashboardFunnelStage {
  key: JukuFunnelStageKey;
  /**
   * 説明会系 (seminar_registered_held / seminar_attended) は常に算出する。
   * 応募段以降 (applied / accepted / confirmed) は説明会参加者との突合に
   * よって定義されるため、health.multiAccountCohort または
   * health.accountMismatch が true のときは null (§7 OA スコープの検証)
   */
  count: number | null;
  /** 分母 = 直前段。ゼロ分母は null (表示側が「—」にする) */
  rate: number | null;
  /** 段ごとの「うち友だち未解決 N 件」(説明会系のみ > 0) */
  unresolvedFriends: number;
}

/** friend distinct N 人と未紐づけ M 件は畳めないので分離して返す */
export interface JukuDashboardPersonCount {
  friends: number;
  unlinked: number;
}

export interface JukuDashboardDailySeries {
  key: JukuFunnelStage | 'friend_add';
  counts: number[];
  total: number;
}

export interface JukuDashboardSession {
  sessionId: string;
  sessionDate: string;
  /**
   * **参加者を含まない**「申込のみ」の人数 (1 人 1 分類の②)。KPI 1 系の
   * 「申込者数」は参加者を含む上位集合なので、取り違えを防ぐために名前を分ける。
   * 画面の「申込」列は `registeredOnly + attended`。
   */
  registeredOnly: number;
  attended: number;
  cancelled: number;
  /** 分母 = そのセッションの申込者 (参加 + 申込のみ)。ゼロ分母は null */
  attendanceRate: number | null;
}

export interface JukuDashboardHealth {
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  unassignedCount: number;
  integrityCount: number;
  configured: boolean;
  configBroken: boolean;
  /** 応募側 OA と説明会側 OA の不一致。突合系を算出しない */
  accountMismatch: boolean;
  /** 期内の応募フォームが複数 OA に分裂。応募系・突合系を算出しない */
  multiAccountCohort: boolean;
}

export interface JukuDashboardResponse {
  cohort: string | null;
  cohorts: string[];
  round: number | null;
  rounds: number[];
  /** 選択 cohort に有効な説明会ミラー行が 1 件以上あるか (別期のみなら false) */
  seminarLinked: boolean;
  /**
   * 実効の説明会側 OA (同期設定の持ち主 → 無ければ当該期の行から導出)。
   * **タグ導線の `lineAccountId` はこれを使う** — `syncConfig.lineAccountId` は
   * 設定パネル専用で、設定キーが無い移管中は null になるため導線から OA が落ちる。
   */
  seminarAccountId: string | null;
  /** 応募側 OA。塾ファネルのタグ導線 (KPI 8 等) はこの OA に張る */
  applicationAccountId: string | null;
  funnel: {
    stages: JukuDashboardFunnelStage[];
    /** KPI 3' 未到来分 */
    notYetHeld: number;
  };
  /** 導線 URL 構築用。タグ未作成なら null */
  seminarTagIds: {
    applied: string | null;
    attended: string | null;
    notAttended: string | null;
    cancelled: string | null;
  };
  /** KPI 8 のクリック導線 (§12-4)。タグ未作成なら null で導線を出さない */
  paymentTagIds: {
    paid: string | null;
  };
  daily: {
    days: string[];
    series: JukuDashboardDailySeries[];
  };
  cards: {
    // KPI 4/6/7 系 (応募系)。health.multiAccountCohort のときは応募側 OA が
    // 定まらないため null (§7 OA スコープの検証。accountMismatch では算出できる —
    // 突合を伴わない純粋な juku_applications 集計のため影響しない)
    applicantsTotal: JukuDashboardPersonCount | null;
    acceptedNow: JukuDashboardPersonCount | null;
    confirmedNow: JukuDashboardPersonCount | null;
    waitlisted: JukuDashboardPersonCount | null;
    /** KPI 9 (突合)。multiAccountCohort・accountMismatch のどちらでも null */
    seminarShare: number | null;
    /** 説明会側のみで完結する集計 (KPI 突合ではない) なので常に算出する */
    neverAttended: number;
    /** round 非適用 (定員・配席は cohort 全体の契約) */
    openSeats: number;
    /**
     * KPI 8 決済完了数 (§12-4)。`payments.status='paid'` かつ当該 cohort の応募
     * (distinct target)。**held は除外しない** — 入金は完了しており、金額指標を
     * 狭めるのは上流ダッシュボード仕様 §4-1 の定義変更に当たる。タグ (§8-3 は
     * held を除く) との乖離は上流 §4-3 が許容する (数字の正はカード側)
     */
    paidCount: number;
  };
  sessions: JukuDashboardSession[];
  health: JukuDashboardHealth;
  syncConfig: JukuSeminarSyncConfigView;
}
