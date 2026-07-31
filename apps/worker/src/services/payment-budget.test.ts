import { describe, expect, test } from 'vitest';
import {
  PAYMENT_JOB_COST,
  PAYMENT_JOB_LIMIT,
  PAYMENT_BLOCK_STATEMENT_BUDGET,
} from './payment-webhook.js';

// 決済ブロックの共有予算 300 は「Σ(件数上限 × 1 件コスト) ≤ 300」でなければ、前段ジョブが
// カウンタを食い切って後段 (層 1・自動辞退・リマインド・C6a) が飢える — 特に層 1 が枯れると
// session_checked_at が進まず配席デッドロックになる。判断 #19 の再導出 (RT-P2-2) が満たすべき
// 唯一の受け入れ条件をここで機械的に固定する (実際に据え置き前は Σ=487 で超過していた)。
describe('決済ブロックの文数予算 (RT-P2-2 の Σ≤300 不変条件)', () => {
  test('全ジョブの最悪合計が共有予算を超えないべき', () => {
    const worstCase =
      PAYMENT_JOB_LIMIT.apply * PAYMENT_JOB_COST.apply +
      PAYMENT_JOB_LIMIT.effects * PAYMENT_JOB_COST.effects +
      PAYMENT_JOB_LIMIT.expiry * PAYMENT_JOB_COST.expiry +
      // 層 1 で救済した入金をその tick で流す effects も同じ 1 件コストで勘定に入れる
      PAYMENT_JOB_LIMIT.rescueEffects * PAYMENT_JOB_COST.effects +
      PAYMENT_JOB_LIMIT.autoWithdraw * PAYMENT_JOB_COST.autoWithdraw +
      PAYMENT_JOB_LIMIT.reminder * PAYMENT_JOB_COST.reminder +
      PAYMENT_JOB_LIMIT.resultUrl * PAYMENT_JOB_COST.resultUrl +
      // 層 1 は通常枠 + 優先枠を 1 tick で回す
      (PAYMENT_JOB_LIMIT.reconcile + PAYMENT_JOB_LIMIT.reconcilePriority) *
        PAYMENT_JOB_COST.reconcile;

    expect(worstCase).toBeLessThanOrEqual(PAYMENT_BLOCK_STATEMENT_BUDGET);
  });

  test('層 1 (reconcile 通常 + 優先) は据え置き最優先で確保されているべき (裁定 A)', () => {
    expect(PAYMENT_JOB_LIMIT.reconcile).toBe(10);
    expect(PAYMENT_JOB_LIMIT.reconcilePriority).toBe(30);
  });
});
