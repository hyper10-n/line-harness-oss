import {
  ensurePaymentLink,
  getJukuApplicationById,
  getPaymentPurpose,
  issuePayment,
  jstNow,
  toJstString,
  type JukuApplicationRow,
  type PaymentLinkRow,
  type PaymentRow,
} from '@line-crm/db';

// =============================================================================
// 受講料決済の発行 (実装要件定義書 §6-1)。
//
// 呼び出し元は 2 つある — 管理 API (POST /api/juku/payments) と、通知フローの
// 5 手① (§7)。ガードを両方に書くと片方だけ緩んで ¥98,000 の誤発行になるので、
// 入口ではなくこの関数に寄せる。
// =============================================================================

export const JUKU_TUITION_PURPOSE = 'juku_tuition';

/** ¥98,000 の対象になり得る応募状態。落選・辞退・補欠・選考中には発行しない */
const PAYABLE_STATUSES = new Set(['accepted', 'promoted', 'confirmed']);

/** 繰り上げの猶予 (§7・M2 の promotion_deadline と同じ 48 時間) */
const PROMOTION_GRACE_HOURS = 48;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * due_at を保存書式 `YYYY-MM-DDTHH:mm:ss.sss+09:00` へ正規化する (§6-1)。
 *   - 暦日のみ (`YYYY-MM-DD`) → その日いっぱい = 当日 23:59:59 JST
 *     (00:00 扱いにすると最大 24 時間早く自動辞退させてしまう)
 *   - オフセット付き ISO 8601 → epoch を保ったまま JST へ変換
 *   - オフセット無しの日時 → 管理 UI の入力として JST とみなす
 *
 * サフィックス無しで保存すると `expires_at` のクランプや `isTimeBefore` が
 * UTC 解釈で 9 時間ずれ、締切後も Session が開いたままになる (§6-1)。
 */
export function normalizeDueAt(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (DATE_ONLY.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    // 23:59:59.000 JST = 同日 14:59:59.000 UTC
    const utcMs = Date.UTC(y, m - 1, d, 14, 59, 59, 0);
    if (Number.isNaN(utcMs)) return null;
    return toJstString(new Date(utcMs));
  }

  // オフセットの無い日時 (`2026-08-26T18:00` — datetime-local の既定形) を素で
  // `new Date()` に渡すと実行環境のローカル時刻 = Workers では UTC として解釈され、
  // 締切が 9 時間後ろへずれる
  const withOffset = HAS_OFFSET.test(trimmed) ? trimmed : `${trimmed}+09:00`;
  const parsed = new Date(withOffset);
  return Number.isNaN(parsed.getTime()) ? null : toJstString(parsed);
}

/**
 * 繰り上げの暫定期限 = 発行時刻 + 48h (§7)。
 * 送信成功後に ⑤resolve が `promotion_deadline`（送信成功時刻 + 48h）と同値へ
 * 更新する。更新に失敗しても数分早いだけの安全側に倒れる。
 */
export function promotionProvisionalDueAt(now: string = jstNow()): string {
  return toJstString(new Date(new Date(now).getTime() + PROMOTION_GRACE_HOURS * 60 * 60_000));
}

/** 発行を拒否する事由。呼び出し側 (API / 通知フロー) が応答と結果記録に写像する */
export type PaymentIssueRejection =
  | 'application_not_found'
  | 'status_not_payable'
  | 'duplicate_application'
  | 'friend_not_linked'
  | 'purpose_unavailable'
  | 'due_at_required'
  | 'due_at_invalid'
  /** 過去日。発行した瞬間に失効する ¥98,000 リンクを配ってしまう (P1-RT3) */
  | 'due_at_past'
  /** 既存の有効な決済と違う期限を指定した。黙って捨てず呼び出し側へ返す (P1-RT3) */
  | 'due_at_conflict';

export type IssueJukuPaymentResult =
  | { ok: true; payment: PaymentRow; link: PaymentLinkRow; created: boolean }
  | { ok: false; reason: PaymentIssueRejection };

export interface IssueJukuPaymentOptions {
  /**
   * 保存書式でなくてよい (この関数が正規化する)。**省略できるのは `promoted` だけ** —
   * 発行時刻 + 48h の暫定値を自動で入れる。当選・手動 confirm への後追い請求は
   * 暦日の締切が業務入力で、自動計算の根拠がデータモデルのどこにも無い
   */
  dueAt?: string | null;
  now?: string;
}

export async function issueJukuTuitionPayment(
  db: D1Database,
  applicationId: string,
  options: IssueJukuPaymentOptions = {},
): Promise<IssueJukuPaymentResult> {
  const application = await getJukuApplicationById(db, applicationId);
  if (!application) return { ok: false, reason: 'application_not_found' };
  return issueJukuTuitionPaymentForApplication(db, application, options);
}

/** 応募行を既に読んでいる呼び出し側 (通知フローの宛先ループ) 用 */
export async function issueJukuTuitionPaymentForApplication(
  db: D1Database,
  application: JukuApplicationRow,
  options: IssueJukuPaymentOptions = {},
): Promise<IssueJukuPaymentResult> {
  if (!PAYABLE_STATUSES.has(application.status)) {
    return { ok: false, reason: 'status_not_payable' };
  }
  // 部分 UNIQUE は (purpose, target_id) 単位なので、同一人物の別応募行への
  // 二重発行はここで止めるしかない
  if (application.duplicate_kind !== null && application.duplicate_cleared === 0) {
    return { ok: false, reason: 'duplicate_application' };
  }
  if (!application.friend_id) return { ok: false, reason: 'friend_not_linked' };

  const purpose = await getPaymentPurpose(db, JUKU_TUITION_PURPOSE);
  if (!purpose) return { ok: false, reason: 'purpose_unavailable' };

  const now = options.now ?? jstNow();
  let dueAt: string;
  /** 明示指定かどうか。繰り上げの自動暫定値は既存行と必ず食い違うので区別する */
  let explicitDueAt = false;
  if (options.dueAt) {
    const normalized = normalizeDueAt(options.dueAt);
    if (!normalized) return { ok: false, reason: 'due_at_invalid' };
    // 過去日は発行した瞬間に失効する。当選通知で年を打ち間違えると、期の全当選者へ
    // 「もう払えない ¥98,000 のリンク」を push することになる (P1-RT3)
    if (normalized <= now) return { ok: false, reason: 'due_at_past' };
    dueAt = normalized;
    explicitDueAt = true;
  } else if (application.status === 'promoted') {
    dueAt = promotionProvisionalDueAt(now);
  } else {
    return { ok: false, reason: 'due_at_required' };
  }

  const issued = await issuePayment(db, {
    purpose: JUKU_TUITION_PURPOSE,
    targetId: application.id,
    lineAccountId: application.line_account_id,
    friendId: application.friend_id,
    amount: purpose.default_amount,
    currency: purpose.currency,
    dueAt,
  });
  // 既存の有効な決済があると issuePayment はそれをそのまま返す (二重発行の防止)。
  // このとき**明示指定の期限は黙って捨てられる** — 運営は「延長したつもり」で
  // 画面が古い期限のままになるので、捨てずに明示エラーで返す (P1-RT3)。
  // 期限を変えたいときは §12-3 の延長操作が正しい経路
  if (!issued.created && explicitDueAt && issued.payment.due_at !== dueAt) {
    return { ok: false, reason: 'due_at_conflict' };
  }

  // トークンは応募に紐づき、決済行を作り直しても不変 (§6-1)
  const link = await ensurePaymentLink(db, JUKU_TUITION_PURPOSE, application.id);

  return { ok: true, payment: issued.payment, link, created: issued.created };
}

/** 本人に渡す `/pay/:token` の URL。LIFF ID の付与は 302 先で行う (§6-3) */
export function paymentLinkUrl(workerUrl: string, token: string): string {
  return `${workerUrl.replace(/\/+$/, '')}/pay/${encodeURIComponent(token)}`;
}
