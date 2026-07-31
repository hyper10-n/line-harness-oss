import { describe, expect, test, vi } from 'vitest';
import { overCapacityClassesFrom } from '@line-crm/db';
import type { JukuApplicationListRow, PaymentBoardSummary } from '@line-crm/db';

// 定員超過の判定は 2 か所から出る:
//   - 選考ボードの充足数 (routes/juku.ts の buildClassStats。事前ゲートの 409)
//   - 宛先ループの再評価 (packages/db の overCapacityClassesFrom / SQL 版)
// 片方だけ直されて定義が乖離すると「配席ボードでは超過なのに送信は通る」
// (逆もある) が起きる。同じデータで同じクラス集合になることをここで固定する。
//
// SQL 版と TS 版 (overCapacityClassesFrom) の一致は packages/db のテストが
// 実 SQLite に対して固定しているので、この 2 本で
// buildClassStats ≡ overCapacityClassesFrom ≡ SQL の連鎖が閉じる。

vi.mock('../services/juku-intake.js', () => ({
  reconcileDuplicates: async () => undefined,
  runJukuIntake: async () => ({ application: { id: 'app-1' }, failures: [] }),
}));

const { buildClassStats, toBoardRow } = await import('./juku.js');

const CLASSES = [
  { cohort: '202610', code: 'A1', weekday_time: '月曜12:00〜13:15', schedule: '10/5', capacity: 4 },
  { cohort: '202610', code: 'A2', weekday_time: '月曜14:00〜15:15', schedule: '10/5', capacity: 4 },
  { cohort: '202610', code: 'C2', weekday_time: '土曜10:30〜11:45', schedule: '10/10', capacity: 4 },
];

function row(input: {
  id: string;
  status: string;
  classCode: string | null;
  duplicateKind?: 'old' | 'new' | null;
}): JukuApplicationListRow {
  return {
    id: input.id,
    line_account_id: 'acc-1',
    cohort: '202610',
    round: 1,
    form_submission_id: `sub-${input.id}`,
    friend_id: `friend-${input.id}`,
    status: input.status as JukuApplicationListRow['status'],
    rejection_reason: null,
    class_code: input.classCode,
    waitlist_rank: null,
    note: null,
    duplicate_of: null,
    duplicate_kind: input.duplicateKind ?? null,
    duplicate_cleared: 0,
    promotion_deadline: null,
    integrity_error: null,
    rev: `rev-${input.id}`,
    confirmation_status: 'sent',
    entitlement_revoked_at: null,
    entitlement_revoked_reason: null,
    created_at: '2026-07-01T00:00:00.000+09:00',
    updated_at: '2026-07-01T00:00:00.000+09:00',
    answers: '{}',
    submitted_at: '2026-07-01T00:00:00.000+09:00',
    friend_display_name: null,
    friend_line_user_id: `U-${input.id}`,
    friend_is_following: 1,
    flag_kinds: null,
    notifications_json: '[]',
    diagnosis_id: null,
    diagnosis_taken_at: null,
    diagnosis_payload: null,
    diagnosis_link_kind: null,
    diagnosis_total: 0,
  };
}

/** 選考ボード側の超過集合 (buildClassStats の isOver がそのまま事前ゲートになる) */
function boardOverCapacity(rows: JukuApplicationListRow[]): string[] {
  const scope = rows.map((row) => toBoardRow(row)).filter((r) => r.raw.duplicate_kind !== 'old');
  return buildClassStats(CLASSES, scope)
    .filter((cls) => cls.isOver)
    .map((cls) => cls.code)
    .sort();
}

/** 宛先ループ側の超過集合 (SQL 版と同じ規則の TS 実装) */
function loopOverCapacity(rows: JukuApplicationListRow[]): string[] {
  return overCapacityClassesFrom(
    CLASSES.map((c) => ({ code: c.code, capacity: c.capacity })),
    rows.map((r) => ({
      status: r.status,
      class_code: r.class_code,
      duplicate_kind: r.duplicate_kind,
    })),
  );
}

describe('定員超過の判定 — 選考ボードと宛先ループの突合', () => {
  test('席占有 3 状態・仮置き・重複・未配席が混ざっても同じ集合になるべき', () => {
    const rows = [
      // A1: 席を占有するのは 5 名 (超過)
      row({ id: 'a', status: 'accepted', classCode: 'A1' }),
      row({ id: 'b', status: 'promoted', classCode: 'A1' }),
      row({ id: 'c', status: 'confirmed', classCode: 'A1' }),
      row({ id: 'd', status: 'confirmed', classCode: 'A1' }),
      row({ id: 'e', status: 'confirmed', classCode: 'A1' }),
      // 数に入らないもの
      row({ id: 'f', status: 'screening', classCode: 'A1' }),
      row({ id: 'g', status: 'confirmed', classCode: 'A1', duplicateKind: 'old' }),
      // A2: 4 名ちょうど (超過なし)
      row({ id: 'h', status: 'accepted', classCode: 'A2' }),
      row({ id: 'i', status: 'confirmed', classCode: 'A2' }),
      row({ id: 'j', status: 'confirmed', classCode: 'A2' }),
      row({ id: 'k', status: 'confirmed', classCode: 'A2', duplicateKind: 'new' }),
      // 未配席・落選
      row({ id: 'l', status: 'rejected', classCode: null }),
      row({ id: 'm', status: 'applied', classCode: null }),
    ];

    expect(boardOverCapacity(rows)).toEqual(['A1']);
    expect(loopOverCapacity(rows)).toEqual(boardOverCapacity(rows));
  });

  test('複数クラスが同時に超過しても同じ集合になるべき', () => {
    const rows = [
      ...['a', 'b', 'c', 'd', 'e'].map((id) =>
        row({ id, status: 'confirmed', classCode: 'A1' }),
      ),
      ...['f', 'g', 'h', 'i', 'j'].map((id) =>
        row({ id, status: 'accepted', classCode: 'C2' }),
      ),
    ];

    expect(boardOverCapacity(rows)).toEqual(['A1', 'C2']);
    expect(loopOverCapacity(rows)).toEqual(boardOverCapacity(rows));
  });

  test('超過が無ければどちらも空集合を返すべき', () => {
    const rows = [
      row({ id: 'a', status: 'confirmed', classCode: 'A1' }),
      row({ id: 'b', status: 'screening', classCode: 'A1' }),
      row({ id: 'c', status: 'confirmed', classCode: 'A1', duplicateKind: 'old' }),
    ];

    expect(boardOverCapacity(rows)).toEqual([]);
    expect(loopOverCapacity(rows)).toEqual([]);
  });

  test('重複(旧) だけで定員を超えても超過にしないべき (両者とも数から外す)', () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id) =>
      row({ id, status: 'confirmed', classCode: 'A1', duplicateKind: 'old' }),
    );

    expect(boardOverCapacity(rows)).toEqual([]);
    expect(loopOverCapacity(rows)).toEqual([]);
  });
});

// 選考ボードの導入前データ誤警告の除外 (P2)。F13 導入前は payments 行が無いので、
// 決済行の有無 (paymentExperienced) を条件に足さないと confirmed が全件「未入金で確定」、
// 確定経験ありの辞退が全件「裁定待ち」になり破壊的操作ボタンが並ぶ。
function paymentSummary(targetId: string, status: string): PaymentBoardSummary {
  return {
    target_id: targetId,
    payment_id: `pay-${targetId}`,
    status: status as PaymentBoardSummary['status'],
    due_at: '2026-08-26T14:59:59.000+09:00',
    paid_at: status === 'paid' ? '2026-08-20T00:00:00.000+09:00' : null,
    link_issued: 1,
    link_revoked: 0,
  };
}

function paymentCtx(opts: {
  byTarget?: PaymentBoardSummary[];
  confirmedExperienced?: string[];
  paymentExperienced?: string[];
}) {
  return {
    byTarget: new Map((opts.byTarget ?? []).map((s) => [s.target_id, s] as const)),
    confirmedExperienced: new Set(opts.confirmedExperienced ?? []),
    paymentExperienced: new Set(opts.paymentExperienced ?? []),
  };
}

describe('選考ボードの導入前データ誤警告の除外 (P2)', () => {
  test('F13 導入前の confirmed (決済行なし) は未入金警告を出さないべき', () => {
    const view = toBoardRow(
      row({ id: 'a', status: 'confirmed', classCode: 'A1' }),
      undefined,
      paymentCtx({}),
    ).view;
    expect(view.unpaidConfirmWarning).toBe(false);
  });

  test('決済行があり pending の confirmed は未入金警告を出すべき', () => {
    const view = toBoardRow(
      row({ id: 'a', status: 'confirmed', classCode: 'A1' }),
      undefined,
      paymentCtx({ byTarget: [paymentSummary('a', 'pending')], paymentExperienced: ['a'] }),
    ).view;
    expect(view.unpaidConfirmWarning).toBe(true);
  });

  test('F13 導入前の確定経験あり・辞退済み (決済行なし) は裁定待ちにしないべき', () => {
    const view = toBoardRow(
      row({ id: 'a', status: 'withdrawn', classCode: null }),
      undefined,
      paymentCtx({ confirmedExperienced: ['a'] }),
    ).view;
    expect(view.entitlementAdjudicationPending).toBe(false);
  });

  test('決済行があり確定経験ありの辞退済みは裁定待ちにするべき', () => {
    const view = toBoardRow(
      row({ id: 'a', status: 'withdrawn', classCode: null }),
      undefined,
      paymentCtx({
        confirmedExperienced: ['a'],
        paymentExperienced: ['a'],
        byTarget: [paymentSummary('a', 'paid')],
      }),
    ).view;
    expect(view.entitlementAdjudicationPending).toBe(true);
  });
});
