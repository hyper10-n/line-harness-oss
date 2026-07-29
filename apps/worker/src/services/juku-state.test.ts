import { describe, expect, test } from 'vitest';
import type { JukuApplicationStatus } from '@line-crm/shared';
import {
  SEATED_STATUSES,
  SEAT_REQUIRED_STATUSES,
  WAITLIST_OPT_OUT,
  canTransition,
  checkAdminTransition,
  checkTransitionGuards,
  effectsFor,
  isSeated,
  nextStatus,
  transitionsFrom,
  type JukuTransitionAction,
} from './juku-state.js';

const ALL_STATUSES: JukuApplicationStatus[] = [
  'applied',
  'screening',
  'accepted',
  'confirmed',
  'waitlisted',
  'rejected',
  'promoted',
  'withdrawn',
];

const ALL_ACTIONS: JukuTransitionAction[] = [
  'screen',
  'accept',
  'waitlist',
  'reject',
  'promote',
  'confirm',
  'withdraw',
];

// spec §7.4.1 の遷移表。T1 は intake が担うのでここには無い
const DEFINED_TRANSITIONS: Array<{
  id: string;
  from: JukuApplicationStatus;
  action: JukuTransitionAction;
  to: JukuApplicationStatus;
}> = [
  { id: 'T2', from: 'applied', action: 'screen', to: 'screening' },
  { id: 'T3', from: 'screening', action: 'accept', to: 'accepted' },
  { id: 'T4', from: 'screening', action: 'waitlist', to: 'waitlisted' },
  { id: 'T5', from: 'screening', action: 'reject', to: 'rejected' },
  { id: 'T6', from: 'accepted', action: 'confirm', to: 'confirmed' },
  { id: 'T7', from: 'accepted', action: 'withdraw', to: 'withdrawn' },
  { id: 'T8', from: 'waitlisted', action: 'promote', to: 'promoted' },
  { id: 'T9', from: 'promoted', action: 'confirm', to: 'confirmed' },
  { id: 'T10', from: 'promoted', action: 'withdraw', to: 'withdrawn' },
  { id: 'T11', from: 'waitlisted', action: 'reject', to: 'rejected' },
  { id: 'T12-applied', from: 'applied', action: 'withdraw', to: 'withdrawn' },
  { id: 'T12-screening', from: 'screening', action: 'withdraw', to: 'withdrawn' },
  { id: 'T13', from: 'waitlisted', action: 'withdraw', to: 'withdrawn' },
  { id: 'T14', from: 'confirmed', action: 'withdraw', to: 'withdrawn' },
];

describe('遷移表 (T2〜T14)', () => {
  test.each(DEFINED_TRANSITIONS)('$id: $from --$action--> $to は許可されるべき', ({
    from,
    action,
    to,
  }) => {
    expect(canTransition(from, action)).toBe(true);
    expect(nextStatus(from, action)).toBe(to);
  });

  test('定義された遷移は 14 本ちょうどであるべき', () => {
    const defined = ALL_STATUSES.flatMap((from) =>
      transitionsFrom(from).map((action) => `${from}:${action}`),
    );
    expect(defined).toHaveLength(DEFINED_TRANSITIONS.length);
  });

  test('表にない組み合わせはすべて拒否すべき', () => {
    const allowed = new Set(DEFINED_TRANSITIONS.map((t) => `${t.from}:${t.action}`));
    for (const from of ALL_STATUSES) {
      for (const action of ALL_ACTIONS) {
        if (allowed.has(`${from}:${action}`)) continue;
        expect(canTransition(from, action), `${from} --${action}-->`).toBe(false);
        expect(() => nextStatus(from, action)).toThrow(/Invalid transition/);
      }
    }
  });

  test('終端状態 (落選・辞退) からは遷移できないべき', () => {
    expect(transitionsFrom('rejected')).toEqual([]);
    expect(transitionsFrom('withdrawn')).toEqual([]);
  });

  test('落選 → 当選のような定義外の巻き戻しは拒否すべき', () => {
    expect(canTransition('rejected', 'accept')).toBe(false);
    expect(canTransition('withdrawn', 'screen')).toBe(false);
    expect(canTransition('confirmed', 'accept')).toBe(false);
  });
});

describe('席を占有する状態', () => {
  test('当選・繰り上げ当選・受講確定が充足数に数えられるべき', () => {
    expect([...SEATED_STATUSES].sort()).toEqual(['accepted', 'confirmed', 'promoted']);
    for (const status of ['accepted', 'promoted', 'confirmed'] as JukuApplicationStatus[]) {
      expect(isSeated(status)).toBe(true);
    }
    for (const status of [
      'applied',
      'screening',
      'waitlisted',
      'rejected',
      'withdrawn',
    ] as JukuApplicationStatus[]) {
      expect(isSeated(status)).toBe(false);
    }
  });

  test('配席必須は当選・繰り上げ当選だけであるべき (受講確定は既に席を持つ)', () => {
    expect([...SEAT_REQUIRED_STATUSES].sort()).toEqual(['accepted', 'promoted']);
  });
});

describe('ガード', () => {
  test('当選系への遷移は配席が無ければ拒否すべき', () => {
    for (const to of ['accepted', 'promoted'] as JukuApplicationStatus[]) {
      expect(checkTransitionGuards(to, {})?.code).toBe('seat_required');
      expect(checkTransitionGuards(to, { classCode: 'A1' })).toBeNull();
    }
  });

  test('落選は理由区分が無ければ拒否すべき', () => {
    expect(checkTransitionGuards('rejected', {})?.code).toBe('rejection_reason_required');
    expect(checkTransitionGuards('rejected', { rejectionReason: 'slot' })).toBeNull();
  });

  test('補欠を希望しない応募の補欠化は拒否すべき', () => {
    expect(
      checkTransitionGuards('waitlisted', { waitlistOpt: WAITLIST_OPT_OUT })?.code,
    ).toBe('waitlist_opt_out');
    expect(checkTransitionGuards('waitlisted', { waitlistOpt: '希望する' })).toBeNull();
    // 未回答 (null) は拒否しない
    expect(checkTransitionGuards('waitlisted', { waitlistOpt: null })).toBeNull();
  });

  test('ガードの無い遷移先は素通しすべき', () => {
    for (const to of ['screening', 'confirmed', 'withdrawn'] as JukuApplicationStatus[]) {
      expect(checkTransitionGuards(to, {})).toBeNull();
    }
  });
});

describe('付随処理の導出', () => {
  test('T3 当選は配席を設定すべき', () => {
    expect(effectsFor('screening', 'accepted')).toMatchObject({
      setClassCode: true,
      releaseClassCode: false,
      clearWaitlistRank: false,
    });
  });

  test('T4 補欠化は順位を採番すべき', () => {
    expect(effectsFor('screening', 'waitlisted')).toMatchObject({
      assignWaitlistRank: true,
      setClassCode: false,
    });
  });

  test('T5 落選は理由を設定すべき', () => {
    expect(effectsFor('screening', 'rejected')).toMatchObject({
      setRejectionReason: true,
      clearWaitlistRank: false,
    });
  });

  test('T8 繰り上げは配席設定と順位クリアを同時に行うべき', () => {
    expect(effectsFor('waitlisted', 'promoted')).toMatchObject({
      setClassCode: true,
      clearWaitlistRank: true,
      releaseClassCode: false,
    });
  });

  test('T6 / T9 受講確定は席を持ったままなので解放しないべき', () => {
    for (const from of ['accepted', 'promoted'] as JukuApplicationStatus[]) {
      expect(effectsFor(from, 'confirmed')).toMatchObject({
        releaseClassCode: false,
        setClassCode: false,
      });
    }
  });

  test('T7 / T10 / T14 辞退は配席を解放すべき', () => {
    for (const from of ['accepted', 'promoted', 'confirmed'] as JukuApplicationStatus[]) {
      expect(effectsFor(from, 'withdrawn').releaseClassCode).toBe(true);
    }
  });

  test('T11 補欠 → 落選は理由設定と順位クリアを行うべき', () => {
    expect(effectsFor('waitlisted', 'rejected')).toMatchObject({
      setRejectionReason: true,
      clearWaitlistRank: true,
    });
  });

  test('T12 応募・選考中からの辞退は席も順位も触らないべき', () => {
    for (const from of ['applied', 'screening'] as JukuApplicationStatus[]) {
      expect(effectsFor(from, 'withdrawn')).toEqual({
        setClassCode: false,
        releaseClassCode: false,
        assignWaitlistRank: false,
        clearWaitlistRank: false,
        setRejectionReason: false,
      });
    }
  });

  test('T13 補欠 → 辞退は順位をクリアすべき', () => {
    expect(effectsFor('waitlisted', 'withdrawn')).toMatchObject({
      clearWaitlistRank: true,
      releaseClassCode: false,
    });
  });
});

describe('任意遷移 (adminTarget)', () => {
  test('理由が無ければ拒否すべき', () => {
    expect(checkAdminTransition('rejected', 'screening', {})?.code).toBe('reason_required');
    expect(checkAdminTransition('rejected', 'screening', { reason: '  ' })?.code).toBe(
      'reason_required',
    );
  });

  test('遷移表をバイパスしても通常のガードは維持すべき', () => {
    // 落選 → 当選 は表に無いが、任意遷移なら可。ただし配席は必須のまま
    expect(canTransition('rejected', 'accept')).toBe(false);
    expect(checkAdminTransition('rejected', 'accepted', { reason: '選考やり直し' })?.code).toBe(
      'seat_required',
    );
    expect(
      checkAdminTransition('rejected', 'accepted', { reason: '選考やり直し', classCode: 'A1' }),
    ).toBeNull();
  });

  test('任意遷移でも落選理由のガードは効くべき', () => {
    expect(checkAdminTransition('confirmed', 'rejected', { reason: '誤操作の回復' })?.code).toBe(
      'rejection_reason_required',
    );
    expect(
      checkAdminTransition('confirmed', 'rejected', {
        reason: '誤操作の回復',
        rejectionReason: 'other',
      }),
    ).toBeNull();
  });

  test('補欠希望なしでも任意遷移でなら補欠にできるべき', () => {
    // 通常経路では選択肢に出さず、任意遷移でだけ許すのが補欠化の設計。
    // ここで塞ぐと「本人の希望変更を確認したうえで補欠にする」経路が消える
    expect(
      checkAdminTransition('applied', 'waitlisted', {
        reason: '本人から希望変更の連絡あり',
        waitlistOpt: WAITLIST_OPT_OUT,
      }),
    ).toBeNull();
  });

  test('任意遷移では受講確定への直行にも配席を要求すべき', () => {
    // 通常の accepted→confirmed は既存の配席を引き継ぐので入力を求めないが、
    // 任意遷移は未配席の状態から直接跳べてしまう
    expect(
      checkAdminTransition('applied', 'confirmed', { reason: '入金確認済み' })?.code,
    ).toBe('seat_required');
    expect(
      checkAdminTransition('applied', 'confirmed', { reason: '入金確認済み', classCode: 'A1' }),
    ).toBeNull();
    // 既に席を持っている応募は追加の配席入力を求めない
    expect(
      checkAdminTransition('accepted', 'confirmed', {
        reason: '入金確認済み',
        currentClassCode: 'A1',
      }),
    ).toBeNull();
  });

  test('配席の指定が無い任意遷移では既存の配席を維持すべき', () => {
    // ガードが currentClassCode を根拠に省略を許した以上、書き込み側も
    // 既存値を保つ。当選系は既定で setClassCode=true なので明示的に落とす
    expect(
      effectsFor('accepted', 'promoted', { keepExistingClassCode: true }).setClassCode,
    ).toBe(false);
    // 指定があるときは従来どおり書く
    expect(
      effectsFor('accepted', 'promoted', { forceSetClassCode: true }).setClassCode,
    ).toBe(true);
    // 通常経路 (オプション無し) は不変
    expect(effectsFor('screening', 'accepted').setClassCode).toBe(true);
  });

  test('任意遷移の付随処理も通常遷移と同じ規則で導出されるべき', () => {
    // 受講確定 → 補欠: 席を解放しつつ末尾に採番する
    expect(effectsFor('confirmed', 'waitlisted')).toMatchObject({
      releaseClassCode: true,
      assignWaitlistRank: true,
      setClassCode: false,
    });
  });
});
