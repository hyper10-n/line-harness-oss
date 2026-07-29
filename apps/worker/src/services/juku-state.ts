/**
 * 選考ステータスの遷移表 (spec §7.4.1 の T1〜T14)。booking-state.ts と同型。
 *
 * T1((新規) → 応募) はフォーム送信の自動処理なので juku-intake が担い、
 * ここで扱うのは T2〜T14 の手動遷移。定義外の遷移は UI に出さず API でも拒否し、
 * 必要な場合だけ owner/admin の任意遷移 (adminTarget) で遷移表をバイパスする。
 * バイパスできるのは遷移表の制限だけで、ガードと付随処理は共通に適用する。
 */

import type { JukuApplicationStatus, JukuRejectionReason } from '@line-crm/shared';

export type JukuTransitionAction =
  /** T2 応募 → 選考中 */
  | 'screen'
  /** T3 選考中 → 当選(入金待ち) */
  | 'accept'
  /** T4 選考中 → 補欠 */
  | 'waitlist'
  /** T5 選考中 → 落選 / T11 補欠 → 落選 */
  | 'reject'
  /** T8 補欠 → 繰り上げ当選(入金待ち) */
  | 'promote'
  /** T6 当選 → 受講確定 / T9 繰り上げ当選 → 受講確定 */
  | 'confirm'
  /** T7 / T10 / T12 / T13 / T14 → 辞退 */
  | 'withdraw';

const TRANSITIONS: Record<
  JukuApplicationStatus,
  Partial<Record<JukuTransitionAction, JukuApplicationStatus>>
> = {
  applied: { screen: 'screening', withdraw: 'withdrawn' }, // T2 / T12
  screening: {
    accept: 'accepted', // T3
    waitlist: 'waitlisted', // T4
    reject: 'rejected', // T5
    withdraw: 'withdrawn', // T12
  },
  accepted: { confirm: 'confirmed', withdraw: 'withdrawn' }, // T6 / T7
  waitlisted: {
    promote: 'promoted', // T8
    reject: 'rejected', // T11
    withdraw: 'withdrawn', // T13
  },
  promoted: { confirm: 'confirmed', withdraw: 'withdrawn' }, // T9 / T10
  confirmed: { withdraw: 'withdrawn' }, // T14
  rejected: {},
  withdrawn: {},
};

/**
 * 席を占有する状態 = 充足数・空席・超過の判定に数える状態 (spec §7.4.2)。
 * 受講確定も席を持ち続けるので含む。
 */
export const SEATED_STATUSES: readonly JukuApplicationStatus[] = [
  'accepted',
  'promoted',
  'confirmed',
];

/** 遷移時に配席の指定を必須とする状態 (T3 / T8 と同じ原子的保存) */
export const SEAT_REQUIRED_STATUSES: readonly JukuApplicationStatus[] = ['accepted', 'promoted'];

/** `waitlist_opt` がこの値の応募は T4 の対象外 (spec §7.4.1) */
export const WAITLIST_OPT_OUT = '希望しない';

export function canTransition(
  from: JukuApplicationStatus,
  action: JukuTransitionAction,
): boolean {
  return TRANSITIONS[from][action] !== undefined;
}

export function nextStatus(
  from: JukuApplicationStatus,
  action: JukuTransitionAction,
): JukuApplicationStatus {
  const next = TRANSITIONS[from][action];
  if (!next) {
    throw new Error(`Invalid transition: ${from} via ${action}`);
  }
  return next;
}

export function transitionsFrom(from: JukuApplicationStatus): JukuTransitionAction[] {
  return Object.keys(TRANSITIONS[from]) as JukuTransitionAction[];
}

export function isSeated(status: JukuApplicationStatus): boolean {
  return SEATED_STATUSES.includes(status);
}

// ── ガード ───────────────────────────────────────────────────────────────────

export interface JukuTransitionInput {
  /** 当選系への遷移で必須 */
  classCode?: string | null;
  /** 落選への遷移で必須 */
  rejectionReason?: JukuRejectionReason | null;
  /** 任意遷移で必須 */
  reason?: string | null;
  /** 応募の回答値。補欠化の可否判定に使う */
  waitlistOpt?: string | null;
  /** 遷移前の配席。任意遷移で「既に席がある」を満たす判定に使う */
  currentClassCode?: string | null;
}

export interface JukuGuardError {
  code: 'seat_required' | 'rejection_reason_required' | 'waitlist_opt_out' | 'reason_required';
  message: string;
}

/**
 * 遷移先に応じたガード。通常遷移と任意遷移で共通に適用する
 * (任意遷移で回避できるのは遷移表の制限だけ — spec §7.4.1)。
 */
export function checkTransitionGuards(
  to: JukuApplicationStatus,
  input: JukuTransitionInput,
): JukuGuardError | null {
  if (SEAT_REQUIRED_STATUSES.includes(to) && !input.classCode) {
    return { code: 'seat_required', message: '当選・繰り上げ当選にはクラスの配席が必要です' };
  }
  if (to === 'rejected' && !input.rejectionReason) {
    return { code: 'rejection_reason_required', message: '落選には理由区分の選択が必要です' };
  }
  if (to === 'waitlisted' && input.waitlistOpt === WAITLIST_OPT_OUT) {
    return {
      code: 'waitlist_opt_out',
      message: '補欠・繰り上げを希望しない応募者は補欠にできません(任意遷移で理由を添えてください)',
    };
  }
  return null;
}

// ── 付随処理 ─────────────────────────────────────────────────────────────────

export interface JukuTransitionEffects {
  /** class_code を設定する (当選系への遷移) */
  setClassCode: boolean;
  /** class_code を NULL に戻す (当選系を離れる) */
  releaseClassCode: boolean;
  /** 補欠順位を末尾に採番する */
  assignWaitlistRank: boolean;
  /** 補欠順位をクリアし、後続の順位を詰める */
  clearWaitlistRank: boolean;
  /** rejection_reason を設定する */
  setRejectionReason: boolean;
}

/**
 * from → to から付随処理を導出する。通常遷移 (T2〜T14) も任意遷移も同じ規則に
 * 従うので、遷移ごとの分岐表を別に持たない (§4.2「任意遷移も同じ表に従う」)。
 */
export function effectsFor(
  from: JukuApplicationStatus,
  to: JukuApplicationStatus,
  options: {
    /**
     * 任意遷移で配席を明示指定したとき。通常経路では `confirmed` は既存の配席を
     * 引き継ぐので書き換えないが、任意遷移では未配席から直接 confirmed へ跳べる
     * ため、指定された席を実際に書かないとガードだけ通って席が入らない
     */
    forceSetClassCode?: boolean;
    /**
     * 任意遷移で配席の指定が無いとき。ガードは「既に席がある」ことを根拠に
     * 省略を許すので、書き込み側も既存値を維持しなければならない。
     * 当選系への遷移は既定で setClassCode=true になるため、これを立てないと
     * 指定の無い classCode (= null) で既存の配席を消してしまう
     */
    keepExistingClassCode?: boolean;
  } = {},
): JukuTransitionEffects {
  const leavingSeat = isSeated(from) && !isSeated(to);
  const leavingWaitlist = from === 'waitlisted' && to !== 'waitlisted';

  return {
    setClassCode: options.keepExistingClassCode
      ? false
      : SEAT_REQUIRED_STATUSES.includes(to) || options.forceSetClassCode === true,
    releaseClassCode: leavingSeat,
    assignWaitlistRank: to === 'waitlisted' && from !== 'waitlisted',
    clearWaitlistRank: leavingWaitlist,
    setRejectionReason: to === 'rejected',
  };
}

/**
 * 任意遷移 (adminTarget)。遷移表はバイパスするが、配席・落選理由・理由記入の
 * ガードは維持する (spec §7.4.1)。通常遷移との違いは 2 点:
 *
 * - `waitlist_opt_out` は適用しない。補欠希望なしの応募者を補欠にできるのが
 *   任意遷移の存在理由そのもので、本人確認の担保は必須の理由記入が担う
 *   (screens §1-6 — 通常経路では選択肢に出さず、任意遷移でだけ許す)
 * - 配席必須の判定に `confirmed` を含める。通常経路の accepted→confirmed は
 *   既存の配席を引き継ぐので配席入力を求めないが、任意遷移では未配席の状態から
 *   直接 confirmed へ跳べてしまい、「配席のない受講確定」が作れる
 */
export function checkAdminTransition(
  from: JukuApplicationStatus,
  to: JukuApplicationStatus,
  input: JukuTransitionInput,
): JukuGuardError | null {
  if (!input.reason?.trim()) {
    return { code: 'reason_required', message: '任意遷移には理由の記入が必要です' };
  }
  if (isSeated(to) && !input.classCode && !input.currentClassCode) {
    return { code: 'seat_required', message: '当選系の状態にはクラスの配席が必要です' };
  }
  if (to === 'rejected' && !input.rejectionReason) {
    return { code: 'rejection_reason_required', message: '落選には理由区分の選択が必要です' };
  }
  return null;
}
