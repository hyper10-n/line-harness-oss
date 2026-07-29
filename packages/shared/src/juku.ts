// =============================================================================
// 志望校選び塾 CRM — 共有型 (camelCase。D1 の snake_case 列に 1:1 対応)
// 実装要件定義書 docs/maginavi-juku-crm-implementation.md §2.2
// =============================================================================

/** 応募の選考状態 (8 値)。日本語表示名は web 側の定数で持つ */
export type JukuApplicationStatus =
  | 'applied'
  | 'screening'
  | 'accepted'
  | 'confirmed'
  | 'waitlisted'
  | 'rejected'
  | 'promoted'
  | 'withdrawn';

/** 落選理由 */
export type JukuRejectionReason = 'slot' | 'mismatch' | 'other';

/** 重複応募の種別 (旧 = 置き換えられた側 / 新 = 参考扱いの側) */
export type JukuDuplicateKind = 'old' | 'new';

/** 受付確認送信の永続 claim 状態 */
export type JukuConfirmationStatus = 'pending' | 'sending' | 'sent' | 'failed';

/** 当落通知の種別 (4 種) */
export type JukuNotificationType = 'accepted' | 'rejected' | 'waitlisted' | 'promoted';

/** 通知の宛先単位の結果 */
export type JukuNotificationResult =
  | 'sending'
  | 'success'
  | 'failed'
  | 'unknown'
  | 'alt_contact';

/** 通知 run の状態 */
export type JukuNotificationRunStatus = 'running' | 'done' | 'failed';

/** 操作履歴の種別 */
export type JukuActivityKind =
  | 'status'
  | 'seat'
  | 'rank'
  | 'memo'
  | 'flag'
  | 'link'
  | 'duplicate_clear'
  | 'intake_retry'
  | 'notification';

/** 選考フラグの種別 */
export type SelectionFlagKind = 'caution' | 'priority';

/** 診断結果の紐づけ経路 */
export type JukuDiagnosisLinkKind = 'auto' | 'manual';

export interface JukuApplication {
  id: string;
  /** 応募の所属 OA (juku_form_settings から複製) */
  lineAccountId: string;
  /** 期 (例: 202610) */
  cohort: string;
  /** 募集ラウンド (1 = 第1次) */
  round: number;
  formSubmissionId: string;
  /** 未紐づけ応募では null */
  friendId: string | null;
  status: JukuApplicationStatus;
  rejectionReason: JukuRejectionReason | null;
  /** 配席クラス (juku_classes.code) */
  classCode: string | null;
  waitlistRank: number | null;
  note: string | null;
  duplicateOf: string | null;
  duplicateKind: JukuDuplicateKind | null;
  duplicateCleared: boolean;
  /** 繰り上げ通知の 48h 期限 (送信成功時に設定) */
  promotionDeadline: string | null;
  /** 部分失敗の内訳 (JSON 文字列) */
  integrityError: string | null;
  /** 不透明な操作トークン (UUID)。楽観制御は expectedRev/rev の一致で行う */
  rev: string;
  confirmationStatus: JukuConfirmationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface JukuNotification {
  id: string;
  applicationId: string;
  type: JukuNotificationType;
  result: JukuNotificationResult;
  runId: string | null;
  templateId: string | null;
  /** claim 時の宛先スナップショット */
  sentFriendId: string | null;
  sentLineUserId: string | null;
  renderedContent: string | null;
  renderedMessageType: 'text' | 'flex' | null;
  actorStaffId: string | null;
  actorName: string | null;
  applicationStatusAtSend: string | null;
  failureReason: string | null;
  altContactAt: string | null;
  messagesLogId: string | null;
  rev: string;
  createdAt: string;
  updatedAt: string;
}

export interface JukuNotificationRun {
  id: string;
  cohort: string;
  round: number;
  type: JukuNotificationType;
  status: JukuNotificationRunStatus;
  /** 通知変数の値 (JSON 文字列) */
  variableValues: string | null;
  /** run 作成時の「送信できる」集合の per-target スナップショット (JSON 文字列) */
  expectedTargets: string;
  actorStaffId: string | null;
  actorName: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface JukuDiagnosisResult {
  id: string;
  /** 診断側の結果識別子 */
  externalId: string;
  lineUserId: string | null;
  applicationId: string | null;
  takenAt: string | null;
  /** 診断サマリー一式 (JSON 文字列) */
  payload: string | null;
  receivedAt: string;
  linkKind: JukuDiagnosisLinkKind | null;
  /** 差し替えで過去受診に降格した結果 */
  superseded: boolean;
  /** 応募に関係しない結果 (未突合の解消対象から外す) */
  archived: boolean;
  createdAt: string;
}

export interface JukuClass {
  cohort: string;
  code: string;
  weekdayTime: string;
  schedule: string;
  capacity: number;
}

export interface SelectionFlag {
  id: string;
  friendId: string;
  kind: SelectionFlagKind;
  reason: string | null;
  actorStaffId: string | null;
  actorName: string | null;
  createdAt: string;
}

export interface JukuActivityLogEntry {
  id: string;
  applicationId: string;
  kind: JukuActivityKind;
  /** 変更内容の内訳 (JSON 文字列) */
  detail: string | null;
  actorStaffId: string | null;
  actorName: string | null;
  reason: string | null;
  createdAt: string;
}

export interface JukuFormSettings {
  formId: string;
  lineAccountId: string;
  cohort: string;
  round: number;
  /** 0 = 受付停止 (締切)。停止後の送信はサーバーが拒否する */
  isOpen: boolean;
}
