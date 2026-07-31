import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cancelPayment,
  cancelPaymentIfUndelivered,
  claimPaymentEffects,
  claimPaymentLinkNotification,
  claimPaymentNotification,
  claimPaymentCvFire,
  claimPaymentReminderNotification,
  claimPaymentSession,
  clearPaymentIntegrityError,
  countPaidPaymentsForCohort,
  getPaymentByChargeId,
  getPaymentByPaymentIntent,
  getPaymentByStripeSessionId,
  clearPaymentSession,
  discardPaymentSessionRequest,
  ensurePaymentLink,
  expirePayment,
  extendPaymentDueAt,
  finalizePaymentSession,
  getLivePaymentByTarget,
  getPaymentById,
  getPaymentLinkByToken,
  getPaymentNotification,
  getPaymentPurpose,
  getStripeCustomer,
  isPaymentLinkSendable,
  isPaymentStillPending,
  issuePayment,
  listPaymentsForAutoWithdraw,
  listPaymentsForEffects,
  listPaymentsForPriorityReconciliation,
  listPaymentsForReconciliation,
  listPaymentsForReminder,
  listStalledPayments,
  listPaymentsToExpire,
  markPaymentPaid,
  reactivateExpiredPayment,
  recordPaymentIntegrityError,
  recordPaymentLinkOpen,
  recordPaymentRefund,
  recoverStuckPaymentEffects,
  regeneratePaymentLinkToken,
  releasePaymentSessionClaim,
  resetPaymentEffects,
  resolvePaymentEffects,
  resolvePaymentNotification,
  savePaymentSessionRequest,
  saveStripeCustomer,
  setPaymentLinkRevoked,
  syncPromotionDeadlineOnSend,
  touchPaymentSessionChecked,
  updatePaymentDueAt,
  type PaymentRow,
} from '../src/payments.js';
import {
  claimLegacyStripeEventApply,
  claimStripeEventProcessing,
  createStripeEvent,
  listStripeEventsForProcessing,
  listUnprocessedStripeEvents,
  recoverStuckStripeEvents,
  resetStripeEventForReprocess,
  resolveStripeEvent,
  stripeEventBackoffAt,
} from '../src/stripe.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(PKG_ROOT, 'migrations');

const BENIGN = /duplicate column name|already exists/i;

function execSafe(db: Database.Database, sql: string): void {
  for (const stmt of sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!BENIGN.test(msg)) throw err;
    }
  }
}

/** better-sqlite3 を D1Database に見せる */
function asD1(sqlite: Database.Database): D1Database {
  const bound = (query: string, params: unknown[]) => {
    const exec = () => {
      const info = sqlite.prepare(query).run(...params);
      return { results: [], success: true, meta: { changes: info.changes } };
    };
    return {
      exec,
      async run() {
        return exec();
      },
      async first<T>() {
        return (sqlite.prepare(query).get(...params) as T) ?? null;
      },
      async all<T>() {
        return { results: sqlite.prepare(query).all(...params) as T[], success: true, meta: {} };
      },
    };
  };

  return {
    prepare(query: string) {
      return { bind: (...params: unknown[]) => bound(query, params) };
    },
    async batch(statements: Array<{ exec: () => unknown }>) {
      const tx = sqlite.transaction((list: Array<{ exec: () => unknown }>) =>
        list.map((st) => st.exec()),
      );
      return tx(statements);
    },
  } as unknown as D1Database;
}

let sqlite: Database.Database;
let db: D1Database;

const PURPOSE = 'juku_tuition';
const COHORT = '202610';
const TUITION = 98000;

/**
 * toJstString 形式 (`+09:00` 付き) の時刻を作る。SQL の述語はこの書式同士の
 * 辞書順でしか比較しないので、テストの閾値も同じ書式で組む。
 */
function jst(iso: string, offsetMinutes = 0): string {
  const d = new Date(new Date(iso).getTime() + offsetMinutes * 60_000);
  return new Date(d.getTime() + 9 * 60 * 60_000).toISOString().slice(0, -1) + '+09:00';
}

const NOW = jst('2026-08-20T01:00:00.000Z'); // = 2026-08-20T10:00 JST

function seedApplication(input: {
  id: string;
  friendId: string | null;
  status?: string;
  cohort?: string;
}): void {
  const submissionId = `sub-${input.id}`;
  sqlite
    .prepare(
      `INSERT INTO form_submissions (id, form_id, friend_id, data, created_at)
       VALUES (?, 'form-1', ?, '{}', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(submissionId, input.friendId);
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          duplicate_cleared, rev, confirmation_status, created_at, updated_at)
       VALUES (?, 'acc-1', ?, 1, ?, ?, ?, 0, ?, 'sent',
               '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(
      input.id,
      input.cohort ?? COHORT,
      submissionId,
      input.friendId,
      input.status ?? 'accepted',
      `rev-${input.id}`,
    );
}

async function issue(
  targetId = 'app-1',
  overrides: Partial<{ dueAt: string; friendId: string | null }> = {},
) {
  return issuePayment(db, {
    purpose: PURPOSE,
    targetId,
    lineAccountId: 'acc-1',
    friendId: overrides.friendId === undefined ? 'friend-1' : overrides.friendId,
    amount: TUITION,
    currency: 'jpy',
    dueAt: overrides.dueAt ?? jst('2026-08-26T14:59:59.999Z'),
  });
}

/** 状態を直接動かす (遷移そのものが検証対象でない前提を作るとき) */
function forceStatus(id: string, status: string, extra: Record<string, unknown> = {}): void {
  const sets = ['status = ?', ...Object.keys(extra).map((k) => `${k} = ?`)];
  sqlite
    .prepare(`UPDATE payments SET ${sets.join(', ')} WHERE id = ?`)
    .run(status, ...Object.values(extra), id);
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  execSafe(sqlite, readFileSync(join(PKG_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    execSafe(sqlite, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
      VALUES ('form-1', 'acc-1', '202610', 1, 1);
    INSERT INTO friends (id, line_user_id, line_account_id, display_name, is_following, created_at, updated_at)
      VALUES ('friend-1', 'U1', 'acc-1', '友だち 1', 1,
              '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00');
    INSERT INTO friends (id, line_user_id, line_account_id, display_name, is_following, created_at, updated_at)
      VALUES ('friend-2', 'U2', 'acc-1', '友だち 2', 1,
              '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00');
  `);
  db = asD1(sqlite);
  seedApplication({ id: 'app-1', friendId: 'friend-1' });
});

describe('migration 056 の前提', () => {
  test('juku_tuition の受講料マスタが 98000 円 (JPY は zero-decimal — 100 倍しない) であるべき', async () => {
    const purpose = await getPaymentPurpose(db, PURPOSE);
    expect(purpose).not.toBeNull();
    expect(purpose!.default_amount).toBe(98000);
    expect(purpose!.currency).toBe('jpy');
    expect(purpose!.kind).toBe('issued');
  });
});

describe('発行と部分 UNIQUE (1 対象 = 有効な決済 1 本)', () => {
  test('同じ対象への 2 回目の発行は既存の有効な行を返し、二重発行しないべき', async () => {
    const first = await issue();
    const second = await issue();

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.payment.id).toBe(first.payment.id);
    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM payments`).get() as { n: number },
    ).toEqual({ n: 1 });
  });

  test('発行した金額は 98000 のまま保存されるべき (100 倍事故の固定)', async () => {
    const { payment } = await issue();
    expect(payment.amount).toBe(98000);
    expect(payment.currency).toBe('jpy');
    expect(payment.status).toBe('pending');
    expect(payment.effects_status).toBe('pending');
  });

  test('expired に落ちた後は同じ対象へ再発行できるべき (部分 UNIQUE の外)', async () => {
    const first = await issue();
    forceStatus(first.payment.id, 'expired');

    const second = await issue();
    expect(second.created).toBe(true);
    expect(second.payment.id).not.toBe(first.payment.id);
  });

  test('refunded の行は部分 UNIQUE の外なので再発行できるべき', async () => {
    const first = await issue();
    forceStatus(first.payment.id, 'refunded');

    const second = await issue();
    expect(second.created).toBe(true);
  });

  test('paid の行がある間は新規発行せず既存を返すべき', async () => {
    const first = await issue();
    forceStatus(first.payment.id, 'paid');

    const second = await issue();
    expect(second.created).toBe(false);
    expect(second.payment.id).toBe(first.payment.id);
  });
});

describe('決済リンク (トークンは対象に紐づき不変)', () => {
  test('決済行を作り直してもトークンは変わらないべき', async () => {
    const link = await ensurePaymentLink(db, PURPOSE, 'app-1');
    const again = await ensurePaymentLink(db, PURPOSE, 'app-1');

    expect(again.token).toBe(link.token);
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  test('開封の計上は呼び出しごとに増えるべき (一致検証を通過した後にだけ呼ぶ)', async () => {
    const link = await ensurePaymentLink(db, PURPOSE, 'app-1');
    await recordPaymentLinkOpen(db, link.token);
    await recordPaymentLinkOpen(db, link.token);

    const row = sqlite
      .prepare(`SELECT open_count, last_open_at FROM payment_links WHERE token = ?`)
      .get(link.token) as { open_count: number; last_open_at: string | null };
    expect(row.open_count).toBe(2);
    expect(row.last_open_at).not.toBeNull();
  });
});

describe('paid 遷移 (単調・冪等・3 段の適用順)', () => {
  const paidInput = (paymentId: string) => ({
    paymentId,
    paidAt: NOW,
    stripeSessionId: 'cs_test_1',
    stripePaymentIntent: 'pi_test_1',
    stripeChargeId: 'ch_test_1',
    livemode: 0,
    heldIntegrityError: '取消済み / 無効化中の行への入金',
  });

  test('pending → paid は 1 段目で成立し、自動 effects へ進める状態になるべき', async () => {
    const { payment } = await issue();
    const outcome = await markPaymentPaid(db, paidInput(payment.id));

    expect(outcome).toBe('paid');
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.status).toBe('paid');
    expect(row.paid_at).toBe(NOW);
    expect(row.effects_status).toBe('pending');
    expect(row.stripe_payment_intent).toBe('pi_test_1');
  });

  test('同じイベントの再送は冪等で、paid_at を動かさないべき', async () => {
    const { payment } = await issue();
    await markPaymentPaid(db, paidInput(payment.id));
    const outcome = await markPaymentPaid(db, { ...paidInput(payment.id), paidAt: jst('2026-08-21T01:00:00.000Z') });

    expect(outcome).toBe('backfilled');
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.paid_at).toBe(NOW);
    expect(row.status).toBe('paid');
  });

  test('canceled 行への滑り込み支払いは paid にしつつ held に留め、事由を残すべき', async () => {
    const { payment } = await issue();
    await cancelPayment(db, payment.id);

    const outcome = await markPaymentPaid(db, paidInput(payment.id));

    expect(outcome).toBe('held');
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.status).toBe('paid');
    expect(row.effects_status).toBe('held');
    expect(row.integrity_error).toBe('取消済み / 無効化中の行への入金');
  });

  test('リンク無効化中の pending への入金も held に落ちるべき (自動 effects を起動しない)', async () => {
    const { payment } = await issue();
    await ensurePaymentLink(db, PURPOSE, 'app-1');
    await setPaymentLinkRevoked(db, PURPOSE, 'app-1', true);

    const outcome = await markPaymentPaid(db, paidInput(payment.id));

    expect(outcome).toBe('held');
    expect((await getPaymentById(db, payment.id))!.effects_status).toBe('held');
  });

  test('held の行は effects の自動 claim 対象から構造的に外れるべき', async () => {
    const { payment } = await issue();
    await cancelPayment(db, payment.id);
    await markPaymentPaid(db, paidInput(payment.id));

    expect(await listPaymentsForEffects(db, 10)).toEqual([]);
    expect(await claimPaymentEffects(db, payment.id, NOW)).toBeNull();
  });

  test('expired → paid の救済が再発行済み pending と衝突したら conflict を返すべき', async () => {
    const first = await issue();
    forceStatus(first.payment.id, 'expired', { expired_at: NOW });
    const second = await issue();

    const outcome = await markPaymentPaid(db, paidInput(first.payment.id));

    expect(outcome).toBe('conflict');
    expect((await getPaymentById(db, first.payment.id))!.status).toBe('expired');
    expect((await getPaymentById(db, second.payment.id))!.status).toBe('pending');
  });

  test('refunded 行への後着 paid は状態を動かさず NULL 列だけ補完すべき (順序逆転の正常ケース)', async () => {
    const { payment } = await issue();
    forceStatus(payment.id, 'refunded', { refunded_at: NOW });

    const outcome = await markPaymentPaid(db, paidInput(payment.id));

    expect(outcome).toBe('backfilled');
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.status).toBe('refunded');
    expect(row.paid_at).toBeNull();
    expect(row.stripe_charge_id).toBe('ch_test_1');
  });
});

describe('返金の記録 (累積値の単調更新)', () => {
  async function paidPayment(): Promise<PaymentRow> {
    const { payment } = await issue();
    await markPaymentPaid(db, {
      paymentId: payment.id,
      paidAt: NOW,
      stripeChargeId: 'ch_1',
      heldIntegrityError: 'x',
    });
    return (await getPaymentById(db, payment.id))!;
  }

  test('部分返金は paid のまま金額だけ記録すべき', async () => {
    const payment = await paidPayment();
    const row = await recordPaymentRefund(db, {
      paymentId: payment.id,
      refundedAmount: 10000,
      refundedAt: NOW,
    });

    expect(row!.status).toBe('paid');
    expect(row!.refunded_amount).toBe(10000);
    expect(row!.refunded_at).toBeNull();
  });

  test('累積値の順序が逆転して届いても refunded_amount は巻き戻らないべき', async () => {
    const payment = await paidPayment();
    await recordPaymentRefund(db, { paymentId: payment.id, refundedAmount: 50000, refundedAt: NOW });
    const row = await recordPaymentRefund(db, {
      paymentId: payment.id,
      refundedAmount: 10000,
      refundedAt: NOW,
    });

    expect(row!.refunded_amount).toBe(50000);
  });

  test('累積値が行 amount に達したら refunded へ落ちるべき', async () => {
    const payment = await paidPayment();
    const row = await recordPaymentRefund(db, {
      paymentId: payment.id,
      refundedAmount: TUITION,
      refundedAt: NOW,
    });

    expect(row!.status).toBe('refunded');
    expect(row!.refunded_at).toBe(NOW);
  });
});

describe('整合エラーの記録と解消 (生文字列 CAS)', () => {
  test('読んだ生文字列と一致するときだけ解消できるべき', async () => {
    const { payment } = await issue();
    await recordPaymentIntegrityError(db, payment.id, '効果未実行のまま返金');

    expect(await clearPaymentIntegrityError(db, payment.id, '別の文字列')).toBe(false);
    expect(await clearPaymentIntegrityError(db, payment.id, '効果未実行のまま返金')).toBe(true);
    expect((await getPaymentById(db, payment.id))!.integrity_error).toBeNull();
  });
});

describe('Session 発行の直列化 (claim → snapshot → 確定)', () => {
  test('並行 claim は 1 人だけ勝ち、seq が 1 つ進むべき', async () => {
    const { payment } = await issue();

    const winner = await claimPaymentSession(db, payment.id, NOW);
    const loser = await claimPaymentSession(db, payment.id, NOW);

    expect(winner.seq).toBe(1);
    expect(loser.payment).toBeNull();
    expect(loser.seq).toBeNull();
  });

  test('claim が 10 分を過ぎたら奪えるべき (stuck した発行を永久に塞がない)', async () => {
    const { payment } = await issue();
    await claimPaymentSession(db, payment.id, NOW);

    const later = jst('2026-08-20T01:11:00.000Z');
    const retaken = await claimPaymentSession(db, payment.id, later);

    expect(retaken.seq).toBe(2);
  });

  test('pending 以外の行は claim できないべき', async () => {
    const { payment } = await issue();
    forceStatus(payment.id, 'canceled');

    expect((await claimPaymentSession(db, payment.id, NOW)).payment).toBeNull();
  });

  test('snapshot は自 claim の seq と一致するときだけ保存できるべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);

    expect(await savePaymentSessionRequest(db, payment.id, seq! + 1, '{}')).toBe(false);
    expect(await savePaymentSessionRequest(db, payment.id, seq!, '{"a":1}')).toBe(true);

    const row = (await getPaymentById(db, payment.id))!;
    expect(row.session_request).toBe('{"a":1}');
    expect(row.session_request_seq).toBe(seq);
  });

  test('確定 CAS は revoke の割り込みを同一文で弾くべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await ensurePaymentLink(db, PURPOSE, 'app-1');
    await setPaymentLinkRevoked(db, PURPOSE, 'app-1', true);

    const ok = await finalizePaymentSession(db, {
      paymentId: payment.id,
      seq: seq!,
      sessionId: 'cs_1',
      sessionUrl: 'https://pay.example/cs_1',
      sessionExpiresAt: NOW,
    });

    expect(ok).toBe(false);
    expect((await getPaymentById(db, payment.id))!.stripe_session_id).toBeNull();
  });

  test('確定 CAS は取消の割り込みも弾くべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await cancelPayment(db, payment.id);

    const ok = await finalizePaymentSession(db, {
      paymentId: payment.id,
      seq: seq!,
      sessionId: 'cs_1',
      sessionUrl: 'https://pay.example/cs_1',
      sessionExpiresAt: NOW,
    });

    expect(ok).toBe(false);
  });

  test('確定が成立したら claim と snapshot がクリアされるべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await savePaymentSessionRequest(db, payment.id, seq!, '{"a":1}');

    const ok = await finalizePaymentSession(db, {
      paymentId: payment.id,
      seq: seq!,
      sessionId: 'cs_1',
      sessionUrl: 'https://pay.example/cs_1',
      sessionExpiresAt: jst('2026-08-21T00:00:00.000Z'),
    });

    expect(ok).toBe(true);
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.stripe_session_id).toBe('cs_1');
    expect(row.session_claimed_at).toBeNull();
    expect(row.session_request).toBeNull();
    expect(row.session_request_seq).toBeNull();
  });

  test('照会失敗の解放は snapshot を温存し、それ以外の解放は破棄すべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await savePaymentSessionRequest(db, payment.id, seq!, '{"a":1}');

    await releasePaymentSessionClaim(db, payment.id, seq!, { discardSnapshot: false });
    expect((await getPaymentById(db, payment.id))!.session_request).toBe('{"a":1}');
    expect((await getPaymentById(db, payment.id))!.session_claimed_at).toBeNull();

    await discardPaymentSessionRequest(db, payment.id, seq!);
    expect((await getPaymentById(db, payment.id))!.session_request).toBeNull();
  });

  test('Session 欄のクリアは記録済み id と一致するときだけ効くべき', async () => {
    const { payment } = await issue();
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await finalizePaymentSession(db, {
      paymentId: payment.id,
      seq: seq!,
      sessionId: 'cs_new',
      sessionUrl: 'https://pay.example/cs_new',
      sessionExpiresAt: NOW,
    });

    expect(await clearPaymentSession(db, payment.id, 'cs_old')).toBe(false);
    expect((await getPaymentById(db, payment.id))!.stripe_session_id).toBe('cs_new');
    expect(await clearPaymentSession(db, payment.id, 'cs_new')).toBe(true);
    expect((await getPaymentById(db, payment.id))!.stripe_session_id).toBeNull();
  });
});

describe('後続作用の claim', () => {
  async function paidPayment(): Promise<string> {
    const { payment } = await issue();
    await markPaymentPaid(db, { paymentId: payment.id, paidAt: NOW, heldIntegrityError: 'x' });
    return payment.id;
  }

  test('claim は running にして試行回数を進め、2 人目は取れないべき', async () => {
    const id = await paidPayment();

    const first = await claimPaymentEffects(db, id, NOW);
    const second = await claimPaymentEffects(db, id, NOW);

    expect(first!.effects_status).toBe('running');
    expect(first!.effects_attempts).toBe(1);
    expect(second).toBeNull();
  });

  test('試行上限に達した failed は自動 claim の対象外になるべき', async () => {
    const id = await paidPayment();
    sqlite
      .prepare(`UPDATE payments SET effects_status = 'failed', effects_attempts = 5 WHERE id = ?`)
      .run(id);

    expect(await listPaymentsForEffects(db, 10)).toEqual([]);
    expect(await claimPaymentEffects(db, id, NOW)).toBeNull();
  });

  test('管理画面の再試行 (attempts リセット) で自動取得へ戻るべき', async () => {
    const id = await paidPayment();
    sqlite
      .prepare(`UPDATE payments SET effects_status = 'failed', effects_attempts = 5 WHERE id = ?`)
      .run(id);

    expect(await resetPaymentEffects(db, id, 'failed')).toBe(true);
    expect((await listPaymentsForEffects(db, 10)).map((r) => r.id)).toEqual([id]);
  });

  test('held → pending の「effects 実行」操作で裁定後に起動できるべき', async () => {
    const { payment } = await issue();
    await cancelPayment(db, payment.id);
    await markPaymentPaid(db, { paymentId: payment.id, paidAt: NOW, heldIntegrityError: 'x' });

    expect(await resetPaymentEffects(db, payment.id, 'held')).toBe(true);
    expect((await listPaymentsForEffects(db, 10)).map((r) => r.id)).toEqual([payment.id]);
  });

  test('running のまま 10 分超えた claim は failed に戻り、再走できるべき', async () => {
    const id = await paidPayment();
    await claimPaymentEffects(db, id, NOW);

    const later = jst('2026-08-20T01:11:00.000Z');
    expect(await recoverStuckPaymentEffects(db, later)).toBe(1);
    expect((await getPaymentById(db, id))!.effects_status).toBe('failed');
    expect(await claimPaymentEffects(db, id, later)).not.toBeNull();
  });

  test('resolve は running のときだけ効き、恒久条件は done で終端できるべき', async () => {
    const id = await paidPayment();
    await claimPaymentEffects(db, id, NOW);

    expect(await resolvePaymentEffects(db, id, 'done', null)).toBe(true);
    expect(await resolvePaymentEffects(db, id, 'failed', 'again')).toBe(false);
    expect((await getPaymentById(db, id))!.effects_status).toBe('done');
  });
});

describe('期限切れと自動辞退', () => {
  const DUE = jst('2026-08-19T00:00:00.000Z');

  test('期限切れ化は expired_at を同じ文で刻むべき (猶予窓の起点)', async () => {
    const { payment } = await issue('app-1', { dueAt: DUE });

    expect((await listPaymentsToExpire(db, NOW, 50)).map((r) => r.id)).toEqual([payment.id]);
    expect(await expirePayment(db, payment.id, NOW)).toBe(true);

    const row = (await getPaymentById(db, payment.id))!;
    expect(row.status).toBe('expired');
    expect(row.expired_at).toBe(NOW);
  });

  test('期限未経過の行は期限切れ化されないべき', async () => {
    const { payment } = await issue('app-1', { dueAt: jst('2026-08-26T14:59:59.000Z') });

    expect(await listPaymentsToExpire(db, NOW, 50)).toEqual([]);
    expect(await expirePayment(db, payment.id, NOW)).toBe(false);
  });

  test('猶予窓を経過した expired だけが自動辞退の対象になるべき', async () => {
    const { payment } = await issue('app-1', { dueAt: DUE });
    await expirePayment(db, payment.id, NOW);

    const inWindow = { purpose: PURPOSE, graceBefore: jst('2026-08-20T00:45:00.000Z'), limit: 50 };
    const afterWindow = { purpose: PURPOSE, graceBefore: jst('2026-08-20T01:25:00.000Z'), limit: 50 };

    expect(await listPaymentsForAutoWithdraw(db, inWindow)).toEqual([]);
    expect((await listPaymentsForAutoWithdraw(db, afterWindow)).map((r) => r.id)).toEqual([payment.id]);
  });

  describe('層 1 の救済「成功」を確かめる (P1-RT1)', () => {
    const afterWindow = { purpose: PURPOSE, graceBefore: jst('2026-08-20T01:25:00.000Z'), limit: 50 };

    /** Session を発行した状態で expired にする (= 本人が支払えた可能性がある行) */
    async function expiredWithSession(): Promise<string> {
      const { payment } = await issue('app-1', { dueAt: DUE });
      const { seq } = await claimPaymentSession(db, payment.id, NOW);
      await finalizePaymentSession(db, {
        paymentId: payment.id,
        seq: seq!,
        sessionId: 'cs_1',
        sessionUrl: 'https://pay.example/x',
        sessionExpiresAt: jst('2026-08-21T00:00:00.000Z'),
      });
      await expirePayment(db, payment.id, NOW);
      return payment.id;
    }

    test('Session 発行済みで一度も照会できていなければ辞退させないべき', async () => {
      // reconcile が 429/5xx で猶予窓いっぱい失敗し続けた状況。実行順だけを
      // 根拠に辞退すると入金済みの ¥98,000 を withdrawn にして配席まで解放する
      await expiredWithSession();

      expect(await listPaymentsForAutoWithdraw(db, afterWindow)).toEqual([]);
    });

    test('expired 化より前の照会しかなければ辞退させないべき', async () => {
      // 古い照会は「期限切れ後に支払われていないこと」の根拠にならない
      const id = await expiredWithSession();
      await touchPaymentSessionChecked(db, id, jst('2026-08-19T01:00:00.000Z'));

      expect(await listPaymentsForAutoWithdraw(db, afterWindow)).toEqual([]);
    });

    test('expired 化より後に照会できていれば辞退対象になるべき', async () => {
      const id = await expiredWithSession();
      await touchPaymentSessionChecked(db, id, jst('2026-08-20T01:10:00.000Z'));

      expect((await listPaymentsForAutoWithdraw(db, afterWindow)).map((r) => r.id)).toEqual([id]);
    });

    test('Session 未発行なら照会を待たずに辞退できるべき (そもそも支払えない)', async () => {
      const { payment } = await issue('app-1', { dueAt: DUE });
      await expirePayment(db, payment.id, NOW);

      expect((await listPaymentsForAutoWithdraw(db, afterWindow)).map((r) => r.id)).toEqual([
        payment.id,
      ]);
    });
  });

  test('再発行された live 行があれば旧 expired 行を根拠に辞退させないべき', async () => {
    const { payment } = await issue('app-1', { dueAt: DUE });
    await expirePayment(db, payment.id, NOW);
    await issue();

    const afterWindow = { purpose: PURPOSE, graceBefore: jst('2026-08-20T01:25:00.000Z'), limit: 50 };
    expect(await listPaymentsForAutoWithdraw(db, afterWindow)).toEqual([]);
  });

  test('応募が accepted / promoted でなくなっていたら辞退対象から外れるべき', async () => {
    const { payment } = await issue('app-1', { dueAt: DUE });
    await expirePayment(db, payment.id, NOW);
    sqlite.prepare(`UPDATE juku_applications SET status = 'withdrawn' WHERE id = 'app-1'`).run();

    const afterWindow = { purpose: PURPOSE, graceBefore: jst('2026-08-20T01:25:00.000Z'), limit: 50 };
    expect(await listPaymentsForAutoWithdraw(db, afterWindow)).toEqual([]);
  });

  test('入金期限を更新できるべき (§7 の繰り上げ同期・§12-3 の延長)', async () => {
    const extended = jst('2026-08-28T14:59:59.000Z');
    const { payment } = await issue('app-1', { dueAt: DUE });

    expect(await updatePaymentDueAt(db, payment.id, extended)).toBe(true);
    const updated = (await getPaymentById(db, payment.id))!;
    expect(updated.due_at).toBe(extended);
    // rev を進めないと選考ボードの楽観ロックが更新を見落とす
    expect(updated.rev).not.toBe(payment.rev);
    expect(await listPaymentsToExpire(db, NOW, 50)).toEqual([]);
  });

  test('期限切れ済みの行の入金期限は動かせないべき', async () => {
    // 猶予窓の起点は expired_at なので、期限だけ後ろへ動かしても辞退判定は
    // 戻らない。再開したいなら再発行が正 (§6-1 の部分 UNIQUE)
    const { payment } = await issue('app-1', { dueAt: DUE });
    await expirePayment(db, payment.id, NOW);

    expect(await updatePaymentDueAt(db, payment.id, jst('2026-08-28T14:59:59.000Z'))).toBe(false);
    expect((await getPaymentById(db, payment.id))!.due_at).toBe(DUE);
  });
});

describe('管理操作 (§12-3・M-B2)', () => {
  function promote(id: string, deadline: string | null): void {
    sqlite
      .prepare(`UPDATE juku_applications SET status = 'promoted', promotion_deadline = ? WHERE id = ?`)
      .run(deadline, id);
  }
  function deadlineOf(id = 'app-1'): string | null {
    return (
      sqlite.prepare(`SELECT promotion_deadline AS d FROM juku_applications WHERE id = ?`).get(id) as {
        d: string | null;
      }
    ).d;
  }

  describe('期限延長', () => {
    test('短縮方向は拒否すべき (P1-RT3 — 生きた Session が旧期限まで開いたまま残る)', async () => {
      // 前倒し → expired → 自動辞退 まで進んだ後に旧 Session で支払えると
      // 「¥98,000 回収・席なし・通知なし」になる
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-26T14:59:59.000Z') });
      promote('app-1', jst('2026-08-26T14:59:59.000Z'));
      const earlier = jst('2026-08-21T03:00:00.000Z');

      expect(
        await extendPaymentDueAt(db, { paymentId: payment.id, applicationId: 'app-1', dueAt: earlier }),
      ).toBe(false);
      expect((await getPaymentById(db, payment.id))!.due_at).toBe(jst('2026-08-26T14:59:59.000Z'));
      // 決済が動いていないなら応募の締切も動いてはいけない (P2-C1)
      expect(deadlineOf()).toBe(jst('2026-08-26T14:59:59.000Z'));
    });

    test('同値も拒否すべき (単調増加のみ)', async () => {
      const same = jst('2026-08-26T14:59:59.999Z');
      const { payment } = await issue('app-1', { dueAt: same });
      // **promote してから同値 extend** (P2-C1 の同値残余)。第 2 文が `due_at = ?` を
      // 条件にしていると、第 1 文が 0 行なのに旧値一致で promotion_deadline だけ動く
      promote('app-1', jst('2026-08-22T03:00:00.000Z'));

      expect(
        await extendPaymentDueAt(db, { paymentId: payment.id, applicationId: 'app-1', dueAt: same }),
      ).toBe(false);
      // 決済 (payments) が動いていないなら応募の締切も動いてはいけない
      expect(deadlineOf()).toBe(jst('2026-08-22T03:00:00.000Z'));
    });

    test('決済が pending を外れていたら応募の締切だけ進めてはいけない (P2-C1)', async () => {
      // route の事前チェックと batch の間に入金が入ったケース。連動させないと
      // 「画面の締切と自動辞退の締切が違う」= この関数が防ぐはずの状態が残る
      const { payment } = await issue();
      promote('app-1', jst('2026-08-22T03:00:00.000Z'));
      forceStatus(payment.id, 'paid');

      expect(
        await extendPaymentDueAt(db, {
          paymentId: payment.id,
          applicationId: 'app-1',
          dueAt: jst('2026-08-28T03:00:00.000Z'),
        }),
      ).toBe(false);
      expect(deadlineOf()).toBe(jst('2026-08-22T03:00:00.000Z'));
    });

    test('繰り上げなら応募の締切も同値へ揃えるべき', async () => {
      // 片方だけ動かすと「画面の締切と自動辞退の締切が違う」状態になる
      const { payment } = await issue();
      promote('app-1', jst('2026-08-22T03:00:00.000Z'));
      const extended = jst('2026-08-28T03:00:00.000Z');

      expect(
        await extendPaymentDueAt(db, { paymentId: payment.id, applicationId: 'app-1', dueAt: extended }),
      ).toBe(true);
      expect((await getPaymentById(db, payment.id))!.due_at).toBe(extended);
      expect(deadlineOf()).toBe(extended);
    });

    test('繰り上げでない応募の締切は触らないべき', async () => {
      const { payment } = await issue();
      const extended = jst('2026-08-28T03:00:00.000Z');

      expect(
        await extendPaymentDueAt(db, { paymentId: payment.id, applicationId: 'app-1', dueAt: extended }),
      ).toBe(true);
      expect((await getPaymentById(db, payment.id))!.due_at).toBe(extended);
      expect(deadlineOf()).toBeNull();
    });

    test('pending でない決済は延長できないべき', async () => {
      const { payment } = await issue();
      forceStatus(payment.id, 'paid');

      expect(
        await extendPaymentDueAt(db, {
          paymentId: payment.id,
          applicationId: 'app-1',
          dueAt: jst('2026-08-28T03:00:00.000Z'),
        }),
      ).toBe(false);
    });
  });

  describe('expired の再有効化', () => {
    test('他に live 行が無ければ pending へ戻し、expired_at を消すべき', async () => {
      const { payment } = await issue();
      forceStatus(payment.id, 'expired', { expired_at: NOW });
      const dueAt = jst('2026-08-28T03:00:00.000Z');

      expect(await reactivateExpiredPayment(db, { paymentId: payment.id, dueAt })).toBe(true);
      const row = (await getPaymentById(db, payment.id))!;
      expect(row.status).toBe('pending');
      expect(row.due_at).toBe(dueAt);
      // 残すと猶予窓の計時が古い時刻のままになる
      expect(row.expired_at).toBeNull();
    });

    test('再発行済みなら復帰させないべき (部分 UNIQUE 衝突の防止)', async () => {
      const { payment: old } = await issue();
      forceStatus(old.id, 'expired', { expired_at: NOW });
      // 同じ対象へ再発行 (部分 UNIQUE の外なので通る)
      const { payment: fresh } = await issue();
      expect(fresh.id).not.toBe(old.id);

      expect(
        await reactivateExpiredPayment(db, {
          paymentId: old.id,
          dueAt: jst('2026-08-28T03:00:00.000Z'),
        }),
      ).toBe(false);
      expect((await getPaymentById(db, old.id))!.status).toBe('expired');
    });

    test('expired でない行は対象外であるべき', async () => {
      const { payment } = await issue();

      expect(
        await reactivateExpiredPayment(db, {
          paymentId: payment.id,
          dueAt: jst('2026-08-28T03:00:00.000Z'),
        }),
      ).toBe(false);
    });
  });

  describe('リンクトークンの再生成', () => {
    test('新しいトークンになり、旧トークンでは引けなくなるべき', async () => {
      // 漏洩対応。revoke と違い既送 URL は無効化される (意図どおり)
      const before = await ensurePaymentLink(db, PURPOSE, 'app-1');

      const after = await regeneratePaymentLinkToken(db, PURPOSE, 'app-1');

      expect(after).not.toBeNull();
      expect(after!.token).not.toBe(before.token);
      expect(await getPaymentLinkByToken(db, before.token)).toBeNull();
      expect((await getPaymentLinkByToken(db, after!.token))!.target_id).toBe('app-1');
    });

    test('再生成後は revoked が解除された状態で始まるべき', async () => {
      await ensurePaymentLink(db, PURPOSE, 'app-1');
      await setPaymentLinkRevoked(db, PURPOSE, 'app-1', true);

      const after = await regeneratePaymentLinkToken(db, PURPOSE, 'app-1');

      expect(after!.revoked).toBe(0);
    });
  });
});

describe('リマインド対象の検出', () => {
  test('24 時間窓の pending だけが出て、送信済みは二度と出ないべき', async () => {
    const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
    const window = { now: NOW, windowEnd: jst('2026-08-21T01:00:00.000Z'), limit: 50 };

    expect((await listPaymentsForReminder(db, window)).map((r) => r.id)).toEqual([payment.id]);

    const claimed = await claimPaymentNotification(db, {
      paymentId: payment.id,
      kind: 'reminder',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
    expect(await listPaymentsForReminder(db, window)).toEqual([]);

    // **failed だけは再抽出する** — push 未達が確実なので再送は安全 (§8-2 (c))
    await resolvePaymentNotification(db, { notificationId: claimed!.id, result: 'failed' });
    expect((await listPaymentsForReminder(db, window)).map((r) => r.id)).toEqual([payment.id]);

    // 届いた可能性があるもの (sending / unknown / success) は二度と出さない
    await claimPaymentNotification(db, {
      paymentId: payment.id,
      kind: 'reminder',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
    expect(await listPaymentsForReminder(db, window)).toEqual([]);

    await resolvePaymentNotification(db, { notificationId: claimed!.id, result: 'success' });
    expect(await listPaymentsForReminder(db, window)).toEqual([]);
  });

  test('窓の外 (24 時間より先) の期限は対象にならないべき', async () => {
    await issue('app-1', { dueAt: jst('2026-08-25T00:00:00.000Z') });
    const window = { now: NOW, windowEnd: jst('2026-08-21T01:00:00.000Z'), limit: 50 };

    expect(await listPaymentsForReminder(db, window)).toEqual([]);
  });

  describe('リマインドの claim (§9-3)', () => {
    const WINDOW = { now: NOW, windowEnd: jst('2026-08-21T01:00:00.000Z') };

    async function claimReminder(paymentId: string) {
      return claimPaymentReminderNotification(db, {
        paymentId,
        kind: 'reminder',
        sentFriendId: 'friend-1',
        sentLineUserId: 'U1',
        renderedContent: '本文',
        ...WINDOW,
      });
    }

    test('窓内の pending なら claim できるべき', async () => {
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });

      expect(await claimReminder(payment.id)).not.toBeNull();
      expect(await isPaymentStillPending(db, payment.id)).toBe(true);
    });

    test('事前抽出のあとに入金された決済へは送らないべき', async () => {
      // 「未入金です」を入金済みの人に送らないための同一文ガード
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
      forceStatus(payment.id, 'paid');

      expect(await claimReminder(payment.id)).toBeNull();
      expect(await isPaymentStillPending(db, payment.id)).toBe(false);
    });

    test('取消・期限切れになった決済へも送らないべき', async () => {
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
      forceStatus(payment.id, 'canceled');

      expect(await claimReminder(payment.id)).toBeNull();
    });

    test('窓の外へずれた決済は claim できないべき (延長で窓を外れた場合)', async () => {
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-25T00:00:00.000Z') });

      expect(await claimReminder(payment.id)).toBeNull();
    });

    test('2 回目の claim は取れないべき (1 決済 1 通)', async () => {
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });

      expect(await claimReminder(payment.id)).not.toBeNull();
      expect(await claimReminder(payment.id)).toBeNull();
    });

    test('failed なら再 claim できるべき (§8-2 (c) の claim 規則は reminder も共通)', async () => {
      // push のエラー応答を受けた = 未達確実なので再送は安全
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
      const first = await claimReminder(payment.id);
      await resolvePaymentNotification(db, {
        notificationId: first!.id,
        result: 'failed',
        failureReason: 'LINE 500',
      });

      const second = await claimReminder(payment.id);
      expect(second).not.toBeNull();
      expect(second!.id).toBe(first!.id);
      expect(second!.result).toBe('sending');
    });

    test('success / unknown は再 claim できないべき (push が届いた可能性がある)', async () => {
      // 期限を延長しても届いたリマインドは二度と送らない (§9-3・Phase 1 の確定契約)
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
      const first = await claimReminder(payment.id);
      await resolvePaymentNotification(db, { notificationId: first!.id, result: 'success' });

      expect(await claimReminder(payment.id)).toBeNull();
    });

    test('failed の再 claim にも pending + 窓の条件が掛かるべき', async () => {
      const { payment } = await issue('app-1', { dueAt: jst('2026-08-20T20:00:00.000Z') });
      const first = await claimReminder(payment.id);
      await resolvePaymentNotification(db, { notificationId: first!.id, result: 'failed' });
      forceStatus(payment.id, 'paid');

      expect(await claimReminder(payment.id)).toBeNull();
    });
  });
});

describe('送信フローの取消補償 (TOCTOU を単一文で塞ぐ)', () => {
  test('通知が届いた可能性がある間は取消を弾くべき', async () => {
    const { payment } = await issue();
    const claimed = await claimPaymentNotification(db, {
      paymentId: payment.id,
      kind: 'link',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
    await resolvePaymentNotification(db, { notificationId: claimed!.id, result: 'success' });

    const ok = await cancelPaymentIfUndelivered(db, {
      paymentId: payment.id,
      applicationId: 'app-1',
      notificationType: 'accepted',
    });

    expect(ok).toBe(false);
    expect((await getPaymentById(db, payment.id))!.status).toBe('pending');
  });

  test('自分の failed 行は取消を塞がないべき', async () => {
    const { payment } = await issue();
    const claimed = await claimPaymentNotification(db, {
      paymentId: payment.id,
      kind: 'link',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
    await resolvePaymentNotification(db, { notificationId: claimed!.id, result: 'failed' });

    const ok = await cancelPaymentIfUndelivered(db, {
      paymentId: payment.id,
      applicationId: 'app-1',
      notificationType: 'accepted',
    });

    expect(ok).toBe(true);
    const row = (await getPaymentById(db, payment.id))!;
    expect(row.status).toBe('canceled');
    expect(row.canceled_at).not.toBeNull();
  });

  test('当落通知が届いていたら (result != failed) 取消を弾くべき', async () => {
    const { payment } = await issue();
    sqlite
      .prepare(
        `INSERT INTO juku_notifications (id, application_id, type, result, rev, created_at, updated_at)
         VALUES ('n-1', 'app-1', 'accepted', 'success', 'r1',
                 '2026-08-20T10:00:00.000+09:00', '2026-08-20T10:00:00.000+09:00')`,
      )
      .run();

    const ok = await cancelPaymentIfUndelivered(db, {
      paymentId: payment.id,
      applicationId: 'app-1',
      notificationType: 'accepted',
    });

    expect(ok).toBe(false);
  });
});

describe('リコンシリエーション層 1 の選択', () => {
  async function withSession(targetId: string, appId: string): Promise<string> {
    if (appId !== 'app-1') seedApplication({ id: appId, friendId: 'friend-1' });
    const { payment } = await issue(targetId);
    const { seq } = await claimPaymentSession(db, payment.id, NOW);
    await finalizePaymentSession(db, {
      paymentId: payment.id,
      seq: seq!,
      sessionId: `cs_${targetId}`,
      sessionUrl: 'https://pay.example/x',
      sessionExpiresAt: jst('2026-08-21T00:00:00.000Z'),
    });
    return payment.id;
  }

  test('未照会の行が先に出て、照会したら 15 分間は再選択されないべき (飢餓防止)', async () => {
    const id = await withSession('app-1', 'app-1');
    const input = {
      now: NOW,
      checkedBefore: jst('2026-08-20T00:45:00.000Z'),
      settledSince: jst('2026-08-13T01:00:00.000Z'),
      limit: 10,
    };

    expect((await listPaymentsForReconciliation(db, input)).map((r) => r.id)).toEqual([id]);

    await touchPaymentSessionChecked(db, id, NOW);
    expect(await listPaymentsForReconciliation(db, input)).toEqual([]);
  });

  test('直近 7 日に expired / canceled へ落ちた行も回収対象に含めるべき', async () => {
    const id = await withSession('app-1', 'app-1');
    forceStatus(id, 'expired', { expired_at: jst('2026-08-19T01:00:00.000Z') });

    const input = {
      now: NOW,
      checkedBefore: jst('2026-08-20T00:45:00.000Z'),
      settledSince: jst('2026-08-13T01:00:00.000Z'),
      limit: 10,
    };
    expect((await listPaymentsForReconciliation(db, input)).map((r) => r.id)).toEqual([id]);

    forceStatus(id, 'expired', { expired_at: jst('2026-08-01T01:00:00.000Z') });
    expect(await listPaymentsForReconciliation(db, input)).toEqual([]);
  });

  test('優先枠は「expired かつ応募が accepted / promoted」だけを拾うべき', async () => {
    const id = await withSession('app-1', 'app-1');
    const input = { purpose: PURPOSE, checkedBefore: jst('2026-08-20T00:45:00.000Z'), limit: 30 };

    expect(await listPaymentsForPriorityReconciliation(db, input)).toEqual([]);

    forceStatus(id, 'expired', { expired_at: NOW });
    expect((await listPaymentsForPriorityReconciliation(db, input)).map((r) => r.id)).toEqual([id]);

    sqlite.prepare(`UPDATE juku_applications SET status = 'withdrawn' WHERE id = 'app-1'`).run();
    expect(await listPaymentsForPriorityReconciliation(db, input)).toEqual([]);
  });
});

describe('滞留の検出 (§12-2 ③)', () => {
  async function stallsOf(paymentId: string) {
    const rows = await listStalledPayments(db, { now: NOW });
    return rows.find((row) => row.id === paymentId);
  }

  test('期限超過なのに pending のままの行を cron 停止兆候として拾うべき', async () => {
    const { payment } = await issue('app-1', { dueAt: jst('2026-08-19T01:00:00.000Z') });

    expect((await stallsOf(payment.id))?.stalled_expiry).toBe(1);
  });

  test('held は「裁定待ち」として拾い、failed とは別の事由にすべき', async () => {
    // held (canceled→paid 救済の裁定待ち) を failed と混ぜると、裁定前に
    // 「再試行」で自動再開させてしまう
    const { payment } = await issue();
    forceStatus(payment.id, 'paid', { effects_status: 'held' });

    const row = await stallsOf(payment.id);
    expect(row?.stalled_held).toBe(1);
    expect(row?.stalled_effects_failed).toBe(0);
  });

  test('running のまま 10 分を超えた claim を拾うべき', async () => {
    const { payment } = await issue();
    forceStatus(payment.id, 'paid', {
      effects_status: 'running',
      effects_claimed_at: jst('2026-08-20T00:45:00.000Z'),
    });

    expect((await stallsOf(payment.id))?.stalled_effects_running).toBe(1);
  });

  test('expired なのに応募が accepted のままなら自動辞退未完了として拾うべき', async () => {
    const { payment } = await issue();
    forceStatus(payment.id, 'expired', { expired_at: jst('2026-08-19T01:00:00.000Z') });

    expect((await stallsOf(payment.id))?.stalled_auto_withdraw).toBe(1);
  });

  test('live 行なのに応募 friend と決済行 friend が食い違えば拾うべき', async () => {
    // /pay が使えないまま自動辞退へ進む前に人が気づけるようにする
    const { payment } = await issue();
    sqlite.prepare(`UPDATE juku_applications SET friend_id = 'friend-2' WHERE id = 'app-1'`).run();

    const row = await stallsOf(payment.id);
    expect(row?.friend_mismatch).toBe(1);
    expect(row?.application_friend_id).toBe('friend-2');
  });

  test('健全な pending は滞留に出ないべき', async () => {
    const { payment } = await issue();

    expect(await stallsOf(payment.id)).toBeUndefined();
  });
});

describe('決済通知の 1 回性台帳', () => {
  async function claimLink(paymentId: string) {
    return claimPaymentNotification(db, {
      paymentId,
      kind: 'link',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
  }

  test('同一 (決済, 種別) の 2 回目の claim は sending 中なら取れないべき', async () => {
    const { payment } = await issue();

    expect(await claimLink(payment.id)).not.toBeNull();
    expect(await claimLink(payment.id)).toBeNull();
  });

  test('failed の行は再 claim できるべき (再試行が通知を再送できる唯一の経路)', async () => {
    const { payment } = await issue();
    const first = await claimLink(payment.id);
    await resolvePaymentNotification(db, {
      notificationId: first!.id,
      result: 'failed',
      failureReason: 'LINE 500',
    });

    const second = await claimLink(payment.id);
    expect(second).not.toBeNull();
    expect(second!.id).toBe(first!.id);
    expect(second!.result).toBe('sending');
    expect(second!.failure_reason).toBeNull();
  });

  describe('個別送信の claim (§12-1 ②③)', () => {
    async function claim(paymentId: string) {
      return claimPaymentLinkNotification(db, {
        paymentId,
        kind: 'link',
        sentFriendId: 'friend-1',
        sentLineUserId: 'U1',
        renderedContent: '本文',
      });
    }

    test('live かつ非 revoked なら claim できるべき', async () => {
      const { payment } = await issue();
      await ensurePaymentLink(db, PURPOSE, 'app-1');

      expect(await claim(payment.id)).not.toBeNull();
      expect(await isPaymentLinkSendable(db, payment.id)).toBe(true);
    });

    test('取消済みの決済は claim できないべき (read-then-claim 競合の遮断)', async () => {
      const { payment } = await issue();
      await ensurePaymentLink(db, PURPOSE, 'app-1');
      await cancelPayment(db, payment.id);

      expect(await claim(payment.id)).toBeNull();
      expect(await isPaymentLinkSendable(db, payment.id)).toBe(false);
    });

    test('無効化されたリンクは claim できないべき (無効化中の URL を送らない)', async () => {
      const { payment } = await issue();
      await ensurePaymentLink(db, PURPOSE, 'app-1');
      await setPaymentLinkRevoked(db, PURPOSE, 'app-1', true);

      expect(await claim(payment.id)).toBeNull();
      expect(await isPaymentLinkSendable(db, payment.id)).toBe(false);
    });

    test('failed からの再 claim にも live + 非 revoked 条件が掛かるべき', async () => {
      // 初回 claim 後に取消された決済を「再試行」で送り直せると同じ穴が開く
      const { payment } = await issue();
      await ensurePaymentLink(db, PURPOSE, 'app-1');
      const first = await claim(payment.id);
      await resolvePaymentNotification(db, {
        notificationId: first!.id,
        result: 'failed',
        failureReason: 'LINE 500',
      });

      // 条件が生きている間は再 claim できる
      const retried = await claim(payment.id);
      expect(retried).not.toBeNull();
      await resolvePaymentNotification(db, { notificationId: retried!.id, result: 'failed' });

      await setPaymentLinkRevoked(db, PURPOSE, 'app-1', true);
      expect(await claim(payment.id)).toBeNull();
    });
  });

  describe('個別送信 ⑤ の期限同期 (§12-1)', () => {
    function promote(id: string, deadline: string | null): void {
      sqlite
        .prepare(`UPDATE juku_applications SET status = 'promoted', promotion_deadline = ? WHERE id = ?`)
        .run(deadline, id);
    }

    test('promotion_deadline が未同期なら応募と決済の期限を揃えるべき', async () => {
      const { payment } = await issue();
      promote('app-1', null);
      const deadline = jst('2026-08-25T03:00:00.000Z');

      expect(
        await syncPromotionDeadlineOnSend(db, {
          applicationId: 'app-1',
          paymentId: payment.id,
          deadline,
        }),
      ).toBe(true);
      expect(
        (sqlite.prepare(`SELECT promotion_deadline AS d FROM juku_applications WHERE id = 'app-1'`).get() as {
          d: string | null;
        }).d,
      ).toBe(deadline);
      expect((await getPaymentById(db, payment.id))!.due_at).toBe(deadline);
    });

    test('同期済みの行は動かさないべき (延長は §12-3 の管理操作)', async () => {
      const { payment } = await issue();
      const already = jst('2026-08-24T03:00:00.000Z');
      promote('app-1', already);
      const before = (await getPaymentById(db, payment.id))!.due_at;

      expect(
        await syncPromotionDeadlineOnSend(db, {
          applicationId: 'app-1',
          paymentId: payment.id,
          deadline: jst('2026-08-25T03:00:00.000Z'),
        }),
      ).toBe(false);
      expect(
        (sqlite.prepare(`SELECT promotion_deadline AS d FROM juku_applications WHERE id = 'app-1'`).get() as {
          d: string | null;
        }).d,
      ).toBe(already);
      expect((await getPaymentById(db, payment.id))!.due_at).toBe(before);
    });

    test('promoted でない応募には効かないべき', async () => {
      const { payment } = await issue();

      expect(
        await syncPromotionDeadlineOnSend(db, {
          applicationId: 'app-1',
          paymentId: payment.id,
          deadline: jst('2026-08-25T03:00:00.000Z'),
        }),
      ).toBe(false);
    });
  });

  describe('markResultUrlSent — C6a の恒久抑止 (§8-2 (c))', () => {
    function seedDiagnosis(state: string | null, applicationId = 'app-1'): void {
      sqlite
        .prepare(
          `INSERT INTO juku_diagnosis_results
             (id, external_id, line_user_id, application_id, taken_at,
              payload, received_at, result_url, result_url_send_state, superseded, archived)
           VALUES ('diag-1', 'ext-1', 'U1', ?, '2026-08-19T10:00:00.000+09:00',
                   '{}', '2026-08-19T10:05:00.000+09:00', 'https://diag.example/r/1', ?, 0, 0)`,
        )
        .run(applicationId, state);
    }

    function sendState(): string | null {
      return (
        sqlite
          .prepare(`SELECT result_url_send_state AS s FROM juku_diagnosis_results WHERE id = 'diag-1'`)
          .get() as { s: string | null }
      ).s;
    }

    async function resolveWithMark(paymentId: string) {
      const claimed = await claimPaymentNotification(db, {
        paymentId,
        kind: 'paid',
        sentFriendId: 'friend-1',
        sentLineUserId: 'U1',
        renderedContent: '本文 + URL',
      });
      return resolvePaymentNotification(db, {
        notificationId: claimed!.id,
        result: 'success',
        markResultUrlSent: { applicationId: 'app-1' },
      });
    }

    test('未送信 (NULL) の現在結果を sent へ畳むべき', async () => {
      const { payment } = await issue();
      seedDiagnosis(null);

      expect(await resolveWithMark(payment.id)).toBe(true);
      expect(sendState()).toBe('sent');
    });

    test('failed で待機中の行も sent へ畳むべき (単独 push の追い越しを止める)', async () => {
      // failed は runner の再送対象 (attempts<5) に残っている。同梱で届いた後に
      // URL 単独 push が追いかけると入金者への二重送信になる
      const { payment } = await issue();
      seedDiagnosis('failed');

      expect(await resolveWithMark(payment.id)).toBe(true);
      expect(sendState()).toBe('sent');
    });

    test('sending 中の行は横から確定させないべき (runner が push 済みかもしれない)', async () => {
      const { payment } = await issue();
      seedDiagnosis('sending');

      expect(await resolveWithMark(payment.id)).toBe(true);
      expect(sendState()).toBe('sending');
    });

    test('別の応募の結果には触れないべき', async () => {
      const { payment } = await issue();
      seedApplication({ id: 'app-2', friendId: 'friend-1' });
      seedDiagnosis(null, 'app-2');

      expect(await resolveWithMark(payment.id)).toBe(true);
      expect(sendState()).toBeNull();
    });
  });

  test('success / unknown は再 claim できないべき (push は取消不能)', async () => {
    const { payment } = await issue();
    const first = await claimLink(payment.id);
    await resolvePaymentNotification(db, { notificationId: first!.id, result: 'unknown' });

    expect(await claimLink(payment.id)).toBeNull();
    expect((await getPaymentNotification(db, payment.id, 'link'))!.result).toBe('unknown');
  });

  test('種別が違えば同一決済でも並行して claim できるべき', async () => {
    const { payment } = await issue();
    await claimLink(payment.id);

    const paid = await claimPaymentNotification(db, {
      paymentId: payment.id,
      kind: 'paid',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '完了',
    });
    expect(paid).not.toBeNull();
  });
});

describe('Stripe Customer (test / live の同時保持)', () => {
  test('livemode ごとに独立した対応を持ち、往復しても失われないべき', async () => {
    await saveStripeCustomer(db, { friendId: 'friend-1', livemode: 0, stripeCustomerId: 'cus_test' });
    await saveStripeCustomer(db, { friendId: 'friend-1', livemode: 1, stripeCustomerId: 'cus_live' });

    expect((await getStripeCustomer(db, 'friend-1', 0))!.stripe_customer_id).toBe('cus_test');
    expect((await getStripeCustomer(db, 'friend-1', 1))!.stripe_customer_id).toBe('cus_live');
  });

  test('同じキーへの再保存は先に入った値を正とすべき (並行 create の収束)', async () => {
    await saveStripeCustomer(db, { friendId: 'friend-1', livemode: 0, stripeCustomerId: 'cus_a' });
    const row = await saveStripeCustomer(db, {
      friendId: 'friend-1',
      livemode: 0,
      stripeCustomerId: 'cus_b',
    });

    expect(row.stripe_customer_id).toBe('cus_a');
  });
});

describe('stripe_events の記録と反映', () => {
  const record = (overrides: Record<string, unknown> = {}) =>
    createStripeEvent(db, {
      stripeEventId: 'evt_1',
      eventType: 'checkout.session.completed',
      processStatus: 'pending',
      payload: '{"id":"evt_1"}',
      stripeCreated: 1755600000,
      apiVersion: '2026-06-30',
      livemode: 0,
      ...overrides,
    });

  test('再送は INSERT OR IGNORE で収束し、inserted=false で ack できるべき', async () => {
    const first = await record();
    const second = await record();

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.payload).toBe('{"id":"evt_1"}');
  });

  test('旧 Worker が入れた行 (process_status 既定) は新パイプラインが拾わないべき', async () => {
    await createStripeEvent(db, { stripeEventId: 'evt_legacy', eventType: 'payment_intent.succeeded' });

    expect(await listStripeEventsForProcessing(db, NOW, 20)).toEqual([]);
  });

  test('claim は取得条件を再検証し、バックオフ中の行を奪えないべき', async () => {
    const { row } = await record();
    const claimed = await claimStripeEventProcessing(db, row.id, NOW);
    expect(claimed!.attempts).toBe(1);

    await resolveStripeEvent(db, {
      id: row.id,
      status: 'failed',
      lastError: 'boom',
      nextAttemptAt: stripeEventBackoffAt(NOW, 1),
    });

    expect(await claimStripeEventProcessing(db, row.id, NOW)).toBeNull();
    expect(await claimStripeEventProcessing(db, row.id, jst('2026-08-20T01:05:00.000Z'))).not.toBeNull();
  });

  test('processing のまま 10 分超えた行は failed に戻すべき (pending に戻さない)', async () => {
    const { row } = await record();
    await claimStripeEventProcessing(db, row.id, NOW);

    expect(await recoverStuckStripeEvents(db, jst('2026-08-20T01:11:00.000Z'))).toBe(1);
    const after = sqlite
      .prepare(`SELECT process_status FROM stripe_events WHERE id = ?`)
      .get(row.id) as { process_status: string };
    expect(after.process_status).toBe('failed');
  });

  test('試行を撃ち尽くした行だけが未処理一覧に載り、再処理で自動取得へ戻るべき', async () => {
    const { row } = await record();
    sqlite
      .prepare(`UPDATE stripe_events SET process_status = 'failed', attempts = 10 WHERE id = ?`)
      .run(row.id);

    expect((await listUnprocessedStripeEvents(db)).map((r) => r.id)).toEqual([row.id]);
    expect(await listStripeEventsForProcessing(db, NOW, 20)).toEqual([]);

    expect(await resetStripeEventForReprocess(db, row.id)).toBe(true);
    expect((await listStripeEventsForProcessing(db, NOW, 20)).map((r) => r.id)).toEqual([row.id]);
    expect(await listUnprocessedStripeEvents(db)).toEqual([]);
  });

  test('互換 handler のマーカーは 1 度しか取れないべき (二重発火の防止)', async () => {
    const { row } = await record();

    expect(await claimLegacyStripeEventApply(db, row.id)).toBe(true);
    expect(await claimLegacyStripeEventApply(db, row.id)).toBe(false);
  });

  test('マーカー設定後に失敗した legacy 行は再処理を拒否すべき (作用の実行有無が不明)', async () => {
    const { row } = await record();
    await claimLegacyStripeEventApply(db, row.id);
    sqlite
      .prepare(`UPDATE stripe_events SET process_status = 'failed', attempts = 10 WHERE id = ?`)
      .run(row.id);

    expect(await resetStripeEventForReprocess(db, row.id)).toBe(false);
    expect(await listStripeEventsForProcessing(db, NOW, 20)).toEqual([]);
  });

  test('バックオフは指数的に伸び、60 分で頭打ちになるべき', () => {
    expect(stripeEventBackoffAt(NOW, 1)).toBe(jst('2026-08-20T01:02:00.000Z'));
    expect(stripeEventBackoffAt(NOW, 3)).toBe(jst('2026-08-20T01:08:00.000Z'));
    expect(stripeEventBackoffAt(NOW, 10)).toBe(jst('2026-08-20T02:00:00.000Z'));
  });
});

// 金銭直結の読み取り関数は worker 層が全面モックのため実 SQL が未検証だった (P2)。
// 述語 (status IN 除外・複数マッチの最新選択・JOIN/DISTINCT) を実 SQLite で固定する。
describe('金銭直結の読み取り関数の実 SQL (P2 テスト不足の補填)', () => {
  test('getLivePaymentByTarget は pending / paid だけを live と見なすべき (重複入金防止)', async () => {
    const { payment } = await issue('app-1');
    // pending は live
    expect((await getLivePaymentByTarget(db, PURPOSE, 'app-1'))?.id).toBe(payment.id);
    // paid も live (二重発行を止めるのが目的)
    forceStatus(payment.id, 'paid');
    expect((await getLivePaymentByTarget(db, PURPOSE, 'app-1'))?.id).toBe(payment.id);
  });

  test('getLivePaymentByTarget は expired / canceled / failed / refunded を live 扱いしないべき', async () => {
    const { payment } = await issue('app-1');
    for (const dead of ['expired', 'canceled', 'failed', 'refunded'] as const) {
      forceStatus(payment.id, dead);
      expect(await getLivePaymentByTarget(db, PURPOSE, 'app-1')).toBeNull();
    }
  });

  test('getPaymentByChargeId は複数マッチのとき created_at が新しい行を返すべき (返金の行解決)', async () => {
    seedApplication({ id: 'app-2', friendId: 'friend-2' });
    const older = await issue('app-1');
    const newer = await issue('app-2', { friendId: 'friend-2' });
    // charge id は UNIQUE ではない (返金の再発行などで複数行が同じ charge を指し得る)
    forceStatus(older.payment.id, 'refunded', {
      stripe_charge_id: 'ch_dup',
      created_at: jst('2026-08-20T00:00:00.000Z'),
    });
    forceStatus(newer.payment.id, 'paid', {
      stripe_charge_id: 'ch_dup',
      created_at: jst('2026-08-21T00:00:00.000Z'),
    });

    expect((await getPaymentByChargeId(db, 'ch_dup'))?.id).toBe(newer.payment.id);
    expect(await getPaymentByChargeId(db, 'ch_missing')).toBeNull();
  });

  test('getPaymentByPaymentIntent / getPaymentByStripeSessionId は id で 1 行を引くべき', async () => {
    const { payment } = await issue('app-1');
    forceStatus(payment.id, 'paid', { stripe_payment_intent: 'pi_1', stripe_session_id: 'cs_1' });

    expect((await getPaymentByPaymentIntent(db, 'pi_1'))?.id).toBe(payment.id);
    expect((await getPaymentByStripeSessionId(db, 'cs_1'))?.id).toBe(payment.id);
    expect(await getPaymentByPaymentIntent(db, 'pi_missing')).toBeNull();
    expect(await getPaymentByStripeSessionId(db, 'cs_missing')).toBeNull();
  });

  test('countPaidPaymentsForCohort は paid 行を cohort ごとに数え、非 paid と別 cohort を除くべき (KPI 8)', async () => {
    seedApplication({ id: 'app-2', friendId: 'friend-2' });
    seedApplication({ id: 'app-3', friendId: null, cohort: '202699' });
    seedApplication({ id: 'app-4', friendId: null });

    const p1 = await issue('app-1');
    const p2 = await issue('app-2', { friendId: 'friend-2' });
    const p3 = await issue('app-3', { friendId: null });
    await issue('app-4', { friendId: null }); // pending のまま残す

    forceStatus(p1.payment.id, 'paid');
    forceStatus(p2.payment.id, 'paid');
    forceStatus(p3.payment.id, 'paid'); // 別 cohort (202699)

    // JOIN で cohort を絞り、status='paid' だけを数える
    expect(await countPaidPaymentsForCohort(db, PURPOSE, COHORT)).toBe(2);
    // 別 cohort の paid は JOIN で除外される
    expect(await countPaidPaymentsForCohort(db, PURPOSE, '202699')).toBe(1);
    // 一致しない cohort は 0
    expect(await countPaidPaymentsForCohort(db, PURPOSE, '999999')).toBe(0);
  });
});

describe('cv_fire の at-most-once claim (RT-P2-3・4)', () => {
  test('最初の claim は cv_fired_at を立てて勝ち、2 回目以降は負けるべき', async () => {
    const { payment } = await issue('app-1');
    forceStatus(payment.id, 'paid');

    expect(await claimPaymentCvFire(db, payment.id)).toBe(true);
    expect((await getPaymentById(db, payment.id))?.cv_fired_at).not.toBeNull();

    // stuck 回収・返金ガードの再走で handler が再実行されても、発火は 1 回に固定
    expect(await claimPaymentCvFire(db, payment.id)).toBe(false);
  });
});

describe('effects 再開の status ガード (P2-C5)', () => {
  test('held + paid なら effects を pending に戻せるべき', async () => {
    const { payment } = await issue('app-1');
    forceStatus(payment.id, 'paid', { effects_status: 'held' });

    expect(await resetPaymentEffects(db, payment.id, 'held')).toBe(true);
    expect((await getPaymentById(db, payment.id))?.effects_status).toBe('pending');
  });

  test('held + refunded は pending に戻さず held のまま残すべき (回収不能を防ぐ)', async () => {
    seedApplication({ id: 'app-2', friendId: 'friend-2' });
    const { payment } = await issue('app-2', { friendId: 'friend-2' });
    // 返金済み held を pending に戻すと claim (paid 必須) が二度と取れず一覧から消える
    forceStatus(payment.id, 'refunded', { effects_status: 'held' });

    expect(await resetPaymentEffects(db, payment.id, 'held')).toBe(false);
    expect((await getPaymentById(db, payment.id))?.effects_status).toBe('held');
  });
});

describe('整合エラーの併合 (P2-C3)', () => {
  test('複数 note は上書きせず併合し、同じ note は積み増さないべき', async () => {
    const { payment } = await issue('app-1');
    await recordPaymentIntegrityError(db, payment.id, '返金が割り込みました');
    await recordPaymentIntegrityError(db, payment.id, '応募が withdrawn のため確定できません');

    const merged = (await getPaymentById(db, payment.id))!.integrity_error!;
    // 最初の note (調査起点) が残り、後続 note も併合される
    expect(merged).toContain('返金が割り込みました');
    expect(merged).toContain('応募が withdrawn のため確定できません');

    // 再走で同じ note を書いても積み増さない (冪等)
    await recordPaymentIntegrityError(db, payment.id, '返金が割り込みました');
    const after = (await getPaymentById(db, payment.id))!.integrity_error!;
    expect((after.match(/返金が割り込みました/g) ?? []).length).toBe(1);
  });

  test('解消 CAS は併合後の文字列全体との一致で通るべき', async () => {
    const { payment } = await issue('app-1');
    await recordPaymentIntegrityError(db, payment.id, '返金が割り込みました');
    await recordPaymentIntegrityError(db, payment.id, '応募が withdrawn のため確定できません');
    const merged = (await getPaymentById(db, payment.id))!.integrity_error!;

    // 一部分だけでは解消できない (一覧が rawError を無加工で往復させる前提)
    expect(await clearPaymentIntegrityError(db, payment.id, '返金が割り込みました')).toBe(false);
    // 併合後の生文字列全体なら解消できる
    expect(await clearPaymentIntegrityError(db, payment.id, merged)).toBe(true);
    expect((await getPaymentById(db, payment.id))!.integrity_error).toBeNull();
  });
});

describe('(c) の C6a 抑止は resolve の勝者だけに連動する (P2-C4)', () => {
  function seedDiagnosis() {
    sqlite
      .prepare(
        `INSERT INTO juku_diagnosis_results (id, external_id, application_id, result_url, taken_at)
         VALUES ('diag-1', 'ext-1', 'app-1', 'https://diag.example/r/1', '2026-08-19T00:00:00.000+09:00')`,
      )
      .run();
  }
  function sendState(): string | null {
    return (
      sqlite
        .prepare(`SELECT result_url_send_state AS s FROM juku_diagnosis_results WHERE id = 'diag-1'`)
        .get() as { s: string | null }
    ).s;
  }
  async function claimPaid(paymentId: string) {
    return claimPaymentNotification(db, {
      paymentId,
      kind: 'paid',
      sentFriendId: 'friend-1',
      sentLineUserId: 'U1',
      renderedContent: '本文',
    });
  }

  test('resolve を勝ち取った呼び出しは診断行を sent に畳むべき', async () => {
    seedDiagnosis();
    const { payment } = await issue('app-1');
    const claimed = await claimPaid(payment.id);
    expect(sendState()).toBeNull();

    // 送信成功の resolve と同一バッチで C6a 抑止 (state='sent') を確定する
    await resolvePaymentNotification(db, {
      notificationId: claimed!.id,
      result: 'success',
      markResultUrlSent: { applicationId: 'app-1' },
    });
    expect(sendState()).toBe('sent');
  });

  test('別経路が先に resolve 済みなら C6a 抑止を立ててはいけない (resolve 0 行連動)', async () => {
    seedDiagnosis();
    const { payment } = await issue('app-1');
    const claimed = await claimPaid(payment.id);

    // 先に別経路 (stuck 回収等) が resolve 済み = notification はもう 'sending' でない
    await resolvePaymentNotification(db, { notificationId: claimed!.id, result: 'success' });

    // 2 回目に markResultUrlSent 付きで呼んでも、第 1 文は 0 行で rev が今回の値に
    // ならないので抑止は立たない。立ってしまうと C6a の正当な再送を恒久停止する
    const secondResolve = await resolvePaymentNotification(db, {
      notificationId: claimed!.id,
      result: 'success',
      markResultUrlSent: { applicationId: 'app-1' },
    });
    // 戻り値は「この呼び出しが resolve を勝ち取ったか」= false
    expect(secondResolve).toBe(false);
    expect(sendState()).toBeNull();
  });
});
