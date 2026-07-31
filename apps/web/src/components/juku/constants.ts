import type {
  JukuFlagKind,
  JukuRejectionReasonCode,
  JukuStatus,
  JukuTransitionAction,
} from '@/lib/api'

// 状態・遷移の日本語表示名は web 側で持つ (DB は英語コード — 実装要件定義書 §2.1)

export const STATUS_LABELS: Record<JukuStatus, string> = {
  applied: '応募',
  screening: '選考中',
  accepted: '当選（入金待ち）',
  confirmed: '受講確定',
  waitlisted: '補欠',
  rejected: '落選',
  promoted: '繰り上げ当選',
  withdrawn: '辞退',
}

/** サマリーバー・バッジで使う短縮名 */
export const STATUS_SHORT_LABELS: Record<JukuStatus, string> = {
  applied: '応募',
  screening: '選考中',
  accepted: '当選',
  confirmed: '受講確定',
  waitlisted: '補欠',
  rejected: '落選',
  promoted: '繰上当選',
  withdrawn: '辞退',
}

export const STATUS_ORDER: JukuStatus[] = [
  'applied',
  'screening',
  'accepted',
  'confirmed',
  'waitlisted',
  'promoted',
  'rejected',
  'withdrawn',
]

/** screens §1-7 StatusBadge の 8 パターン */
export const STATUS_BADGE_CLASS: Record<JukuStatus, string> = {
  applied: 'bg-gray-100 text-gray-700 border border-gray-200',
  screening: 'bg-blue-100 text-blue-800 border border-blue-200',
  // LINE 緑 (#06C755) は白文字だと 2.26:1 で AA に届かない。11px のバッジは
  // 可読性を優先して黒文字 (9.31:1) にする
  accepted: 'bg-[#06C755] text-white border border-[#06C755]',
  confirmed: 'bg-[#046C3B] text-white border border-[#046C3B]',
  waitlisted: 'bg-amber-100 text-amber-900 border border-amber-300',
  promoted: 'bg-white text-green-800 border border-[#06C755]',
  rejected: 'bg-white text-gray-500 border border-gray-300',
  withdrawn: 'bg-gray-50 text-gray-400 border border-gray-200 line-through',
}

export const TRANSITION_LABELS: Record<JukuTransitionAction, string> = {
  screen: '選考中にする',
  accept: '当選にする',
  waitlist: '補欠にする',
  reject: '落選にする',
  promote: '繰り上げ当選にする',
  confirm: '受講確定にする',
  withdraw: '辞退にする',
}

export const REJECTION_REASON_LABELS: Record<JukuRejectionReasonCode, string> = {
  slot: '枠都合',
  mismatch: '対象外',
  other: 'その他',
}

export const REJECTION_REASONS: JukuRejectionReasonCode[] = ['slot', 'mismatch', 'other']

export const FLAG_LABELS: Record<JukuFlagKind, string> = {
  caution: '要注意',
  priority: '次回優先',
}

/** バスツアー可否の記号化 (screens §1-2 C3) */
export const BUS_TOUR_SYMBOLS: Record<string, { symbol: string; className: string }> = {
  参加できる: { symbol: '◎', className: 'text-green-700' },
  一部参加なら可能: { symbol: '△', className: 'text-amber-600' },
  参加できない: { symbol: '✕', className: 'text-gray-400' },
  まだ分からない: { symbol: '?', className: 'text-gray-400' },
}

/** 長文 6 問。詳細パネルの「応募の言葉」セクション (screens §2-1) */
export const LONG_ANSWER_QUESTIONS: Array<{ key: string; label: string }> = [
  { key: 'motivation', label: 'Q16 この講座に応募した理由' },
  { key: 'concern', label: 'Q17 いちばんの困りごと' },
  { key: 'goal_after_course', label: 'Q18 4 回の講座を終えたときの状態' },
  { key: 'goal_after_exam', label: 'Q19 受験を終えたときの理想' },
  { key: 'diversity_view', label: 'Q21 価値観が違う人と話すとき' },
  { key: 'group_stance', label: 'Q22 グループで大切にしたい姿勢' },
]

/** 折りたたみ群 (screens §2-1 / §2-4) */
export const DETAIL_SECTIONS: Array<{ title: string; keys: Array<{ key: string; label: string }> }> =
  [
    {
      title: 'ご家庭と準備の詳細',
      keys: [
        { key: 'area', label: 'お住まいの地域' },
        { key: 'child_age', label: '学年・年齢' },
        { key: 'child_gender', label: '性別' },
        { key: 'work_style', label: '働き方' },
        { key: 'partner_interest', label: 'パートナーの関心度' },
        { key: 'partner_interest_note', label: 'パートナーの関心度（補足）' },
        { key: 'juku_name', label: '塾名' },
        { key: 'schools_interested', label: '気になっている学校' },
      ],
    },
    {
      title: '日程・バスツアーの事情',
      keys: [
        { key: 'difficult_dates', label: '参加が難しい日程' },
        { key: 'bus_tour_care', label: 'バスツアーの配慮事項' },
      ],
    },
    {
      title: '連絡先・LINE',
      keys: [
        { key: 'email', label: 'メールアドレス' },
        { key: 'phone', label: '電話番号' },
        { key: 'line_display_name', label: 'LINE 表示名' },
      ],
    },
    {
      title: 'SNS掲載・事例協力',
      keys: [
        { key: 'survey_consent', label: '受講後アンケート' },
        { key: 'case_consent', label: '事例活用' },
      ],
    },
    {
      title: '同意の記録',
      keys: [
        { key: 'consent_selection', label: '選考制の確認' },
        { key: 'diagnosis_consent', label: '学校フィット診断の確認' },
        { key: 'consent_rules', label: '参加ルール' },
        { key: 'expectations_check', label: '期待しないこと' },
        { key: 'consent_absence', label: '欠席・振替' },
        { key: 'nda_consent', label: '守秘義務' },
        { key: 'cancel_consent', label: 'キャンセルポリシー' },
        { key: 'privacy_consent', label: '個人情報の取扱い' },
        { key: 'disclaimer_consent', label: '免責事項' },
      ],
    },
  ]

/**
 * 希望クラスの回答は `A1｜月曜12:00〜13:15｜10/5・…` の選択肢原文で保存される。
 * サーバーと同じ規則でコードだけを取り出す。
 */
export function classCodeOf(value: string | null | undefined): string | null {
  if (!value) return null
  const code = value.split('｜')[0]?.trim()
  return code || null
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/**
 * JST の今日を `YYYY-MM-DD` で。date input の `min` に使う。
 *
 * 閲覧端末のタイムゾーンではなく **JST 固定**で出す — 締切は JST で運用しており、
 * 端末が別 TZ だと「今日」がずれて過去日を選べてしまう。
 */
export function todayJstDate(): string {
  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000)
  return jst.toISOString().slice(0, 10)
}

export function formatAnswer(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (Array.isArray(value)) return value.length === 0 ? '—' : value.join(' / ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

// ─── 通知 (M3) の表示名 ───

/** 一覧の通知セル・詳細の通知記録で使う種別の短縮名 */
export const NOTIFICATION_TYPE_SHORT: Record<string, string> = {
  accepted: '当選',
  rejected: '落選',
  waitlisted: '補欠',
  promoted: '繰上',
}

/** 宛先単位の結果。sending は中断で残った「結果不明」と同じ扱いで見せる */
export const NOTIFICATION_RESULT_LABELS: Record<string, string> = {
  sending: '結果不明（送信中のまま）',
  success: '送信済み',
  failed: '送信失敗',
  unknown: '結果不明',
  alt_contact: '代替連絡で伝達',
}
