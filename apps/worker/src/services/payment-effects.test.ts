import { describe, expect, test, beforeEach, vi } from 'vitest';

// ── 後続作用が叩く DB 関数の fake ─────────────────────────────────────────────
// claim の排他と各 CAS は packages/db 側で実 SQLite に対して検証済み。ここでは
// 「どのステップをどの順で呼ぶか」「返金・遷移不能をどう扱うか」という §8 の
// 制御だけを見る。

interface PaymentModel {
  id: string;
  purpose: string;
  target_id: string;
  line_account_id: string;
  friend_id: string | null;
  amount: number;
  status: string;
  effects_status: string;
  effects_attempts: number;
  stripe_payment_intent: string | null;
  cv_fired_at: string | null;
}

interface ApplicationModel {
  id: string;
  cohort: string;
  status: string;
  rev: string;
  friend_id: string | null;
  waitlist_rank: number | null;
}

const state = {
  payment: null as PaymentModel | null,
  application: null as ApplicationModel | null,
  /**
   * status の再読を何回通したら返金が確定するか。実装は claim 直後と各外部作用の
   * 直前に再読するので、この回数で割り込む位置を指定できる
   */
  refundAfterStatusReads: null as number | null,
  statusReads: 0,
  transitions: [] as Array<{ id: string; toStatus: string; expectedRev: string }>,
  transitionApplied: true,
  tagsAttached: [] as Array<{ friendId: string; tagId: string }>,
  notificationClaims: [] as Array<{ paymentId: string; kind: string; renderedContent: string | null }>,
  /** claim が不成立になる (送信済み・結果不明の既存行) */
  notificationClaimable: true,
  notificationResolves: [] as Array<Record<string, unknown>>,
  pushes: [] as Array<{ to: string; text: string }>,
  pushFails: false,
  fired: [] as Array<Record<string, unknown>>,
  integrityNotes: [] as Array<{ paymentId: string; note: string }>,
  effectsResolves: [] as Array<{ paymentId: string; outcome: string; error: string | null }>,
  diagnosisRow: null as {
    result_url: string | null;
    line_user_id: string | null;
    // P2-C2: readGated は応募の現在 friend の lu (JOIN 由来) も一致条件に見る
    app_line_user_id?: string | null;
  } | null,
  friendRow: { id: 'friend-1', line_user_id: 'U-1' } as { id: string; line_user_id: string | null } | null,
};


vi.mock('@line-crm/db', () => ({
  PAYMENT_EFFECTS_MAX_ATTEMPTS: 5,
  claimPaymentEffects: vi.fn(async () => {
    const payment = state.payment;
    if (!payment) return null;
    if (payment.status !== 'paid') return null;
    if (payment.effects_status !== 'pending' && payment.effects_status !== 'failed') return null;
    payment.effects_status = 'running';
    payment.effects_attempts += 1;
    return { ...payment };
  }),
  listPaymentsForEffects: vi.fn(async () => (state.payment ? [{ ...state.payment }] : [])),
  recoverStuckPaymentEffects: vi.fn(async () => 0),
  resolvePaymentEffects: vi.fn(
    async (_db: unknown, paymentId: string, outcome: string, error: string | null) => {
      state.effectsResolves.push({ paymentId, outcome, error });
      if (state.payment) state.payment.effects_status = outcome;
      return true;
    },
  ),
  getPaymentById: vi.fn(async () => {
    if (!state.payment) return null;
    const snapshot = { ...state.payment };
    state.statusReads += 1;
    // この再読を通した「後」に返金が確定した状況を作る
    if (state.refundAfterStatusReads !== null && state.statusReads >= state.refundAfterStatusReads) {
      state.payment.status = 'refunded';
    }
    return snapshot;
  }),
  recordPaymentIntegrityError: vi.fn(async (_db: unknown, paymentId: string, note: string) => {
    state.integrityNotes.push({ paymentId, note });
  }),
  // cv_fire の at-most-once claim (RT-P2-3・4)。CAS を fake する — 初回勝ち・以降負け
  claimPaymentCvFire: vi.fn(async () => {
    if (!state.payment || state.payment.cv_fired_at) return false;
    state.payment.cv_fired_at = 'fired';
    return true;
  }),
  getJukuApplicationById: vi.fn(async () => (state.application ? { ...state.application } : null)),
  applyJukuTransition: vi.fn(
    async (_db: unknown, input: { id: string; toStatus: string; expectedRev: string }) => {
      state.transitions.push({
        id: input.id,
        toStatus: input.toStatus,
        expectedRev: input.expectedRev,
      });
      if (!state.transitionApplied) return { applied: false, tagPendingClaimed: false };
      if (state.application) state.application.status = input.toStatus;
      return { applied: true, tagPendingClaimed: true };
    },
  ),
  ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
  claimPaymentNotification: vi.fn(
    async (_db: unknown, input: { paymentId: string; kind: string; renderedContent: string | null }) => {
      if (!state.notificationClaimable) return null;
      state.notificationClaims.push(input);
      return { id: `pn-${input.kind}`, result: 'sending' };
    },
  ),
  resolvePaymentNotification: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
    state.notificationResolves.push(input);
    return true;
  }),
}));

vi.mock('./juku-funnel-tags.js', () => ({
  attachFunnelTag: vi.fn(async (_db: unknown, friendId: string, tagId: string) => {
    state.tagsAttached.push({ friendId, tagId });
    return { added: true };
  }),
  jukuTagName: (cohort: string, stage: string) => `塾${cohort}_${stage}`,
}));

vi.mock('./juku-transition-tags.js', () => ({
  resolveTransitionTagEffect: vi.fn(async () => ({
    effect: { friendId: 'friend-1', tagId: 'tag:confirmed' },
    warnings: [],
  })),
  completeTransitionTag: vi.fn(async () => []),
}));

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    async pushMessage(to: string, messages: Array<{ text: string }>) {
      if (state.pushFails) throw new Error('LINE API error');
      state.pushes.push({ to, text: messages[0].text });
    }
  },
}));

vi.mock('./step-delivery.js', () => ({
  buildMessage: (_type: string, content: string) => ({ type: 'text', text: content }),
}));

vi.mock('./payment-webhook.js', () => ({
  PAYMENT_JOB_COST: { apply: 6, effects: 20, expiry: 1, autoWithdraw: 6, reconcile: 3 },
}));

/** 予算の fake。残量を任意に固定して縮退の分岐だけを見る */
function budgetOf(remaining: number) {
  let left = remaining;
  return {
    get remaining() {
      return left;
    },
    consume(n: number) {
      left = Math.max(0, left - n);
    },
  };
}

import { runPaymentEffects, runPaymentEffectsFor, type PaymentEffectsDeps } from './payment-effects.js';

const dbStub = {
  prepare: (query: string) => ({
    bind: () => ({
      first: async () =>
        /FROM juku_diagnosis_results/.test(query) ? state.diagnosisRow : state.friendRow,
    }),
  }),
} as unknown as D1Database;

const deps: PaymentEffectsDeps = {
  push: { defaultAccessToken: 'token', workerUrl: 'https://worker.example' },
  accessTokenFor: async () => 'oa-token',
  fireEvent: async (_db, eventType, payload, _token, lineAccountId) => {
    state.fired.push({ eventType, lineAccountId, ...payload });
  },
};

function payment(overrides: Partial<PaymentModel> = {}): PaymentModel {
  return {
    id: 'pay-1',
    purpose: 'juku_tuition',
    target_id: 'app-1',
    line_account_id: 'acc-1',
    friend_id: 'friend-1',
    amount: 98000,
    status: 'paid',
    effects_status: 'pending',
    effects_attempts: 0,
    stripe_payment_intent: 'pi_1',
    cv_fired_at: null,
    ...overrides,
  };
}

function application(overrides: Partial<ApplicationModel> = {}): ApplicationModel {
  return {
    id: 'app-1',
    cohort: '202610',
    status: 'accepted',
    rev: 'rev-1',
    friend_id: 'friend-1',
    waitlist_rank: null,
    ...overrides,
  };
}

beforeEach(() => {
  state.payment = payment();
  state.application = application();
  state.refundAfterStatusReads = null;
  state.statusReads = 0;
  state.transitions = [];
  state.transitionApplied = true;
  state.tagsAttached = [];
  state.notificationClaims = [];
  state.notificationClaimable = true;
  state.notificationResolves = [];
  state.pushes = [];
  state.pushFails = false;
  state.fired = [];
  state.integrityNotes = [];
  state.effectsResolves = [];
  state.diagnosisRow = null;
  state.friendRow = { id: 'friend-1', line_user_id: 'U-1' };
});

describe('後続作用の完遂 (§8-2)', () => {
  test('(a)〜(d) を順に実行して done で終端すべき', async () => {
    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');

    expect(state.transitions).toEqual([
      { id: 'app-1', toStatus: 'confirmed', expectedRev: 'rev-1' },
    ]);
    expect(state.tagsAttached).toEqual([{ friendId: 'friend-1', tagId: 'tag:塾202610_paid' }]);
    expect(state.pushes[0].to).toBe('U-1');
    expect(state.fired.length).toBe(1);
    expect(state.effectsResolves).toEqual([{ paymentId: 'pay-1', outcome: 'done', error: null }]);
  });

  test('cv_fire は既存キー互換の payload を保つべき (§17 の回帰境界)', async () => {
    await runPaymentEffectsFor(dbStub, 'pay-1', deps);

    expect(state.fired[0]).toMatchObject({
      lineAccountId: 'acc-1',
      friendId: 'friend-1',
      eventType: 'cv_fire',
    });
    // eventData.type で分岐する automation・outgoing webhook・広告 CV 連携を
    // 塾決済で沈黙させない
    expect(state.fired[0].eventData).toMatchObject({
      type: 'purchase',
      amount: 98000,
      stripeEventId: 'pi_1',
      payment_id: 'pay-1',
      purpose: 'juku_tuition',
      target_id: 'app-1',
    });
  });

  test('cv_fire は再走しても再発火しないべき (at-most-once — RT-P2-3・4)', async () => {
    // 1 回目: 通常完走で cv を 1 回発火し、cv_fired_at を立てる
    await runPaymentEffectsFor(dbStub, 'pay-1', deps);
    expect(state.fired.length).toBe(1);
    expect(state.payment!.cv_fired_at).not.toBeNull();

    // stuck 回収で effects を failed に戻して再走 (claim は取れる) しても、
    // cv_fired_at ガードで発火は増えない — event-bus に受け手 dedup が無いので、
    // automation 経由 LINE の二重送信を発火側の 1 回性で止める
    state.payment!.effects_status = 'failed';
    await runPaymentEffectsFor(dbStub, 'pay-1', deps);
    expect(state.fired.length).toBe(1);
  });

  test('完走済みの claim を再実行しても遷移・タグ・通知が増えないべき', async () => {
    await runPaymentEffectsFor(dbStub, 'pay-1', deps);
    // effects_status が done になった行は claim 対象から外れる
    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('skipped');

    expect(state.transitions.length).toBe(1);
    expect(state.tagsAttached.length).toBe(1);
    expect(state.pushes.length).toBe(1);
  });

  test('既に confirmed の応募には遷移せず、残ステップは完遂すべき', async () => {
    state.application = application({ status: 'confirmed' });

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.transitions).toEqual([]);
    expect(state.tagsAttached.length).toBe(1);
    expect(state.pushes.length).toBe(1);
  });

  test('withdrawn 競合は integrity を残し、通知だけ抑止して done にすべき', async () => {
    state.application = application({ status: 'withdrawn' });

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.transitions).toEqual([]);
    expect(state.integrityNotes[0].note).toContain('withdrawn');
    // 辞退済みの応募者に「受講が確定しました」を送らない
    expect(state.pushes).toEqual([]);
    // 残ステップ (タグ・cv_fire) は完遂する
    expect(state.tagsAttached.length).toBe(1);
    expect(state.fired.length).toBe(1);
  });

  test('rev 競合が続いたら failed で自動リトライへ回すべき', async () => {
    state.transitionApplied = false;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('failed');
    expect(state.transitions.length).toBe(3);
    expect(state.effectsResolves[0].outcome).toBe('failed');
  });

  test('未対応の purpose は integrity に記録して終端させるべき', async () => {
    state.payment = payment({ purpose: 'unknown_purpose' });

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.integrityNotes[0].note).toContain('unknown_purpose');
    expect(state.effectsResolves[0]).toMatchObject({ outcome: 'done', error: 'unknown_purpose' });
  });

  test('claim が取れなければ何もしないべき (別経路が処理中)', async () => {
    state.payment = payment({ effects_status: 'running' });

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('skipped');
    expect(state.transitions).toEqual([]);
  });
});

describe('返金の割り込み (§5-4・§8-1)', () => {
  test('claim 直後の返金は残ステップを実行せず integrity を残すべき', async () => {
    // 1 回目の再読 = claim 直後のガード。その時点で既に返金済みにする
    state.refundAfterStatusReads = 0;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.transitions).toEqual([]);
    expect(state.tagsAttached).toEqual([]);
    expect(state.pushes).toEqual([]);
    expect(state.fired).toEqual([]);
    expect(state.integrityNotes[0].note).toContain('返金');
  });

  test('遷移後の返金は残ステップを中断すべき', async () => {
    // claim 直後 (1) と遷移前 (2) は paid を返し、(b) の直前 (3) で返金を検知する
    state.refundAfterStatusReads = 2;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.tagsAttached).toEqual([]);
    expect(state.pushes).toEqual([]);
    expect(state.fired).toEqual([]);
    expect(state.integrityNotes.some((n) => n.note.includes('返金'))).toBe(true);
  });

  test('返金が (d) で割り込んでも通知段で積んだ事由を落とさず併合すべき (P2-C8)', async () => {
    // 宛先未紐づけで (c) が integrity note を積んだ後、(d) の stillPaid で返金を検知する。
    // interrupted 返却が [積んだ note] を落として REFUND_INTERRUPT だけにすると調査起点が消える
    state.friendRow = { id: 'friend-1', line_user_id: null };
    state.refundAfterStatusReads = 4;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    const notes = state.integrityNotes.map((n) => n.note);
    expect(notes.some((n) => n.includes('未紐づけ'))).toBe(true);
    expect(notes.some((n) => n.includes('返金が割り込んだ'))).toBe(true);
    // 返金割り込みなので cv は発火しない
    expect(state.fired).toEqual([]);
  });
});

describe('決済完了通知 (§8-2 (c))', () => {
  test('取り込み済みかつ本人一致の結果 URL だけを同梱すべき', async () => {
    // 三者一致 (診断行 lu == 応募現在 lu == push 先) が成立する行だけ同梱する (P2-C2)
    state.diagnosisRow = {
      result_url: 'https://diag.example/r/1',
      line_user_id: 'U-1',
      app_line_user_id: 'U-1',
    };

    await runPaymentEffectsFor(dbStub, 'pay-1', deps);

    expect(state.pushes[0].text).toContain('https://diag.example/r/1');
    // 同梱送信の成功と send_state の 'sent' 化は同一バッチで確定させる
    expect(state.notificationResolves[0]).toMatchObject({
      result: 'success',
      markResultUrlSent: { applicationId: 'app-1' },
    });
  });

  test('結果の本人が応募の現在の本人と違えば同梱しないべき', async () => {
    // 紐づけ訂正後の結果 URL 誤送を防ぐ
    state.diagnosisRow = { result_url: 'https://diag.example/r/1', line_user_id: 'U-other' };

    await runPaymentEffectsFor(dbStub, 'pay-1', deps);

    expect(state.pushes[0].text).not.toContain('diag.example');
    expect(state.notificationResolves[0].markResultUrlSent).toBeNull();
  });

  test('結果が未取り込みなら同梱せずに送るべき (通知を遅らせない)', async () => {
    await runPaymentEffectsFor(dbStub, 'pay-1', deps);

    expect(state.pushes.length).toBe(1);
    expect(state.notificationResolves[0].markResultUrlSent).toBeNull();
  });

  test('オンデマンド照会が取れたら同梱すべき (§11-5 が配線されたとき)', async () => {
    // 照会の役目は**取り込ませること**。URL は戻り値ではなく取り込まれた行から
    // 読み直す (照会側は push 先を知らないので戻り値を信じると本人一致が抜ける)
    const withLookup: PaymentEffectsDeps = {
      ...deps,
      fetchDiagnosisResultUrl: async () => {
        state.diagnosisRow = {
          result_url: 'https://diag.example/on-demand',
          line_user_id: 'U-1',
          app_line_user_id: 'U-1',
        };
        return 'https://diag.example/on-demand';
      },
    };

    await runPaymentEffectsFor(dbStub, 'pay-1', withLookup);
    expect(state.pushes[0].text).toContain('https://diag.example/on-demand');
    expect(state.notificationResolves[0]).toMatchObject({
      result: 'success',
      markResultUrlSent: { applicationId: 'app-1' },
    });
  });

  test('オンデマンド照会が別人の結果を取り込んだら同梱しないべき', async () => {
    // 決済行の friend と応募の friend が食い違っている間 (§12-2 ③ の検知対象)、
    // 照会は応募側の本人で解決するので push 先とは別人の URL が返り得る。
    // 戻り値をそのまま使うと別人の結果 URL を送ったうえ 'sent' で C6a まで
    // 恒久抑止してしまうため、同じゲートで読み直して弾く
    const withLookup: PaymentEffectsDeps = {
      ...deps,
      fetchDiagnosisResultUrl: async () => {
        state.diagnosisRow = {
          result_url: 'https://diag.example/other',
          line_user_id: 'U-other',
        };
        return 'https://diag.example/other';
      },
    };

    await runPaymentEffectsFor(dbStub, 'pay-1', withLookup);
    expect(state.pushes[0].text).not.toContain('diag.example');
    expect(state.notificationResolves[0].markResultUrlSent).toBeNull();
  });

  test('push が失敗したら send_state を立てずに failed で再試行へ回すべき', async () => {
    // 立ててしまうと C6a の fallback まで殺してしまう
    state.diagnosisRow = { result_url: 'https://diag.example/r/1', line_user_id: 'U-1' };
    state.pushFails = true;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('failed');
    expect(state.notificationResolves[0]).toMatchObject({ result: 'failed' });
    expect(state.notificationResolves[0].markResultUrlSent).toBeNull();
    // cv_fire は通知が確定するまで進めない
    expect(state.fired).toEqual([]);
  });

  test('claim できない通知 (送信済み・結果不明) は再送せず先へ進むべき', async () => {
    state.notificationClaimable = false;

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.pushes).toEqual([]);
    expect(state.fired.length).toBe(1);
  });

  test('宛先が未紐づけなら送信せず integrity に残して先へ進むべき', async () => {
    state.friendRow = { id: 'friend-1', line_user_id: null };

    expect(await runPaymentEffectsFor(dbStub, 'pay-1', deps)).toBe('done');
    expect(state.pushes).toEqual([]);
    expect(state.integrityNotes.some((n) => n.note.includes('未紐づけ'))).toBe(true);
    expect(state.fired.length).toBe(1);
  });
});

describe('毎分 cron の一巡 (§8-1)', () => {
  test('stuck 回収を先に走らせて件数を返すべき', async () => {
    const result = await runPaymentEffects(dbStub, deps, { limit: 10 });

    expect(result).toMatchObject({ claimed: 1, done: 1, failed: 0, recovered: 0 });
  });

  test('対象が無ければ何もしないべき', async () => {
    state.payment = null;

    const result = await runPaymentEffects(dbStub, deps, { limit: 10 });
    expect(result).toMatchObject({ claimed: 0, done: 0, failed: 0 });
  });

  test('予算が足りなければ着手せず次 tick へ持ち越すべき (§9 の縮退)', async () => {
    const result = await runPaymentEffects(dbStub, deps, { limit: 10, budget: budgetOf(5) });

    expect(result).toMatchObject({ claimed: 0, deferred: 1 });
    // 1 件も走らせない — 途中で予算が尽きるより、次 tick でまとめて走る方が安全
    expect(state.transitions).toEqual([]);
  });

  test('予算が足りていれば通常どおり実行すべき', async () => {
    const result = await runPaymentEffects(dbStub, deps, { limit: 10, budget: budgetOf(300) });

    expect(result).toMatchObject({ claimed: 1, done: 1, deferred: 0 });
  });
});
