import { describe, expect, test, beforeEach, vi } from 'vitest';

// ── 宛先ループが叩く DB 関数の fake ───────────────────────────────────────────
// claim の排他 (0 行 = スキップ) と確定の CAS は packages/db 側で実 SQLite に
// 対して検証済み。ここでは「claim が通らなかった宛先に push しない」「push の
// 成否が確定内容に正しく写る」というループの制御だけを見る。

interface ClaimCall {
  applicationId: string;
  renderedContent: string;
}

interface ResolveCall {
  id: string;
  result: string;
  hasMessagesLog: boolean;
  promotionDeadline: string | null;
}

const claims: ClaimCall[] = [];
const resolves: ResolveCall[] = [];
const pushed: Array<{ to: string; message: unknown }> = [];

/** claim を失敗させる応募 (既存行・expected_targets 不一致の再現) */
let unclaimable = new Set<string>();
/** push 直前の再確認で false を返す通知行 */
let notSendable = new Set<string>();
/** push を失敗させる宛先 */
let pushFailures = new Set<string>();
/** 確定 UPDATE が 0 行になる (手動 resolve 済み) 宛先 */
let resolveConflicts = new Set<string>();
/** 定員超過しているクラス。宛先ループが push ごとに引き直す */
let overCapacityClasses: string[] = [];

vi.mock('@line-crm/db', () => ({
  toJstString: (date: Date) =>
    new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, -1) + '+09:00',
  listJukuOverCapacityClasses: async () => overCapacityClasses,
  claimJukuNotificationTarget: async (
    _db: unknown,
    input: { applicationId: string; renderedContent: string },
  ) => {
    if (unclaimable.has(input.applicationId)) return null;
    claims.push({
      applicationId: input.applicationId,
      renderedContent: input.renderedContent,
    });
    return {
      id: `notif-${input.applicationId}`,
      result: 'sending',
      // 宛先は run の expected_targets 由来。ループはこの値で push する
      sent_friend_id: `friend-${input.applicationId}`,
      sent_line_user_id: `U-${input.applicationId}`,
    };
  },
  isJukuNotificationSendable: async (_db: unknown, input: { notificationId: string }) =>
    !notSendable.has(input.notificationId),
  resolveJukuNotification: async (
    _db: unknown,
    input: {
      id: string;
      result: string;
      messagesLog?: unknown;
      promotionDeadline?: { deadline: string } | null;
    },
  ) => {
    resolves.push({
      id: input.id,
      result: input.result,
      hasMessagesLog: Boolean(input.messagesLog),
      promotionDeadline: input.promotionDeadline?.deadline ?? null,
    });
    return { applied: !resolveConflicts.has(input.id) };
  },
}));

/** push 直後に走らせる割り込み (送信中の配席変更を再現する) */
let onPush: (() => void) | null = null;

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    async pushMessage(to: string, messages: unknown[]) {
      if (pushFailures.has(to)) throw new Error('LINE API error');
      pushed.push({ to, message: messages[0] });
      onPush?.();
    }
  },
}));

vi.mock('./step-delivery.js', () => ({
  buildMessage: (messageType: string, content: string) => ({ type: messageType, text: content }),
}));

import {
  PAYMENT_SEND_TARGET_LIMIT,
  PAYMENT_URL_PLACEHOLDER,
  breakdownCounts,
  buildAutoVariables,
  classifyNotificationTargets,
  collectPlaceholders,
  executeNotificationSend,
  forbiddenVariablesIn,
  hashTargets,
  hashTemplateContent,
  hashVariables,
  isCapacityBlocked,
  isSupportedTemplateType,
  missingVariableValues,
  promotionDeadlineFrom,
  renderTemplate,
  restrictedVariablesIn,
  targetSnapshotOf,
  usesPaymentUrl,
  type JukuNotifierApplication,
  type PaymentLinkHooks,
} from './juku-notifier.js';

/** 展開に成功した本文だけを取り出す (失敗は別のテストで検証する) */
function rendered(result: ReturnType<typeof renderTemplate>) {
  if (!result.ok) throw new Error(`render failed: ${result.reason}`);
  return result.rendered;
}

function makeApplication(
  overrides: Partial<JukuNotifierApplication> & { id: string },
): JukuNotifierApplication {
  return {
    round: 1,
    status: 'accepted',
    classCode: 'A1',
    friendId: `friend-${overrides.id}`,
    lineUserId: `U-${overrides.id}`,
    isFollowing: true,
    duplicateKind: null,
    applicantName: `応募者 ${overrides.id}`,
    ...overrides,
  };
}

function makeNotification(applicationId: string, result: string, type = 'accepted') {
  return {
    id: `notif-${applicationId}`,
    application_id: applicationId,
    type,
    result,
    run_id: null,
    template_id: null,
    sent_friend_id: null,
    sent_line_user_id: null,
    rendered_content: null,
    rendered_message_type: null,
    actor_staff_id: null,
    actor_name: null,
    application_status_at_send: null,
    failure_reason: null,
    alt_contact_at: null,
    messages_log_id: null,
    rev: 'rev-1',
    created_at: '2026-07-29T10:00:00.000+09:00',
    updated_at: '2026-07-29T10:00:00.000+09:00',
  };
}

beforeEach(() => {
  claims.length = 0;
  resolves.length = 0;
  pushed.length = 0;
  unclaimable = new Set();
  notSendable = new Set();
  pushFailures = new Set();
  resolveConflicts = new Set();
  overCapacityClasses = [];
  onPush = null;
});

describe('対象抽出と 7 種内訳 (spec §7.5.2 手順 2)', () => {
  test('対象は選択ラウンド内の対象状態だけに限られるべき', () => {
    const applications = [
      makeApplication({ id: 'a' }),
      makeApplication({ id: 'b', status: 'rejected' }),
      makeApplication({ id: 'c', round: 2 }),
    ];

    const result = classifyNotificationTargets(applications, [], { type: 'accepted', round: 1 });

    expect(result.targets.map((t) => t.id)).toEqual(['a']);
    expect(result.sendable.map((t) => t.id)).toEqual(['a']);
  });

  test('内訳は相互排他で 対象 − 内訳合計 = 送信できる が成立すべき', () => {
    const applications = [
      makeApplication({ id: 'dup-old', duplicateKind: 'old' }),
      makeApplication({ id: 'dup-new', duplicateKind: 'new' }),
      makeApplication({ id: 'sent' }),
      makeApplication({ id: 'alt' }),
      makeApplication({ id: 'failed' }),
      makeApplication({ id: 'unknown' }),
      makeApplication({ id: 'sending' }),
      makeApplication({ id: 'unlinked', friendId: null, lineUserId: null }),
      makeApplication({ id: 'blocked', isFollowing: false }),
      makeApplication({ id: 'ok-1' }),
      makeApplication({ id: 'ok-2' }),
    ];
    const notifications = [
      makeNotification('sent', 'success'),
      makeNotification('alt', 'alt_contact'),
      makeNotification('failed', 'failed'),
      makeNotification('unknown', 'unknown'),
      makeNotification('sending', 'sending'),
    ];

    const result = classifyNotificationTargets(applications, notifications, {
      type: 'accepted',
      round: 1,
    });
    const counts = breakdownCounts(result.breakdown);
    const excluded = Object.values(counts).reduce((sum, n) => sum + n, 0);

    expect(result.targets.length).toBe(11);
    expect(excluded + result.sendable.length).toBe(result.targets.length);
    expect(result.sendable.map((t) => t.id)).toEqual(['ok-1', 'ok-2']);
    // 代替連絡は「送信済み」側 / 中断で残った送信中は「結果不明」側
    expect(counts.alreadySent).toBe(2);
    expect(counts.unknown).toBe(2);
    expect(counts.failed).toBe(1);
    expect(counts.duplicateOld).toBe(1);
    expect(counts.duplicateNew).toBe(1);
    expect(counts.unlinked).toBe(1);
    expect(counts.blocked).toBe(1);
  });

  test('重複扱いは送信済み・未紐づけ・ブロックより優先して分類されるべき', () => {
    const applications = [
      makeApplication({ id: 'dup-and-sent', duplicateKind: 'old' }),
      makeApplication({
        id: 'dup-and-blocked',
        duplicateKind: 'new',
        isFollowing: false,
        friendId: null,
        lineUserId: null,
      }),
    ];
    const notifications = [makeNotification('dup-and-sent', 'success')];

    const counts = breakdownCounts(
      classifyNotificationTargets(applications, notifications, { type: 'accepted', round: 1 })
        .breakdown,
    );

    expect(counts.duplicateOld).toBe(1);
    expect(counts.duplicateNew).toBe(1);
    expect(counts.alreadySent).toBe(0);
    expect(counts.unlinked).toBe(0);
    expect(counts.blocked).toBe(0);
  });

  test('別種別の通知記録は当該種別の消化として数えないべき', () => {
    const applications = [makeApplication({ id: 'a' })];
    const notifications = [makeNotification('a', 'success', 'rejected')];

    const result = classifyNotificationTargets(applications, notifications, {
      type: 'accepted',
      round: 1,
    });

    expect(result.sendable.map((t) => t.id)).toEqual(['a']);
    expect(breakdownCounts(result.breakdown).alreadySent).toBe(0);
  });
});

describe('定員超過ブロック (spec §7.4.2)', () => {
  test('当選系は期内に超過クラスがある間ブロックされるべき', () => {
    expect(isCapacityBlocked('accepted', ['C2'])).toBe(true);
    expect(isCapacityBlocked('promoted', ['C2'])).toBe(true);
  });

  test('落選・補欠は超過があってもブロックされないべき', () => {
    expect(isCapacityBlocked('rejected', ['C2'])).toBe(false);
    expect(isCapacityBlocked('waitlisted', ['C2'])).toBe(false);
  });

  test('超過が無ければ当選系もブロックされないべき', () => {
    expect(isCapacityBlocked('accepted', [])).toBe(false);
  });
});

describe('テストゲートの 3 hash', () => {
  test('本文が同じでもメッセージ種別が変われば hash が変わるべき', async () => {
    const text = await hashTemplateContent('text', '{"type":"bubble"}');
    const flex = await hashTemplateContent('flex', '{"type":"bubble"}');
    expect(text).not.toBe(flex);
  });

  test('変数はキーの並び順に依存せず同じ hash になるべき', async () => {
    const a = await hashVariables({ deadline: '2026-08-26', note: 'x' });
    const b = await hashVariables({ note: 'x', deadline: '2026-08-26' });
    expect(a).toBe(b);
    expect(a).not.toBe(await hashVariables({ deadline: '2026-08-27', note: 'x' }));
  });

  test('宛先 hash は取得順に依存せず、宛先の属性変化では変わるべき', async () => {
    const one = targetSnapshotOf(makeApplication({ id: 'a' }));
    const two = targetSnapshotOf(makeApplication({ id: 'b' }));
    const counts = { alreadySent: 0, blocked: 0 };

    expect(await hashTargets([one, two], counts)).toBe(await hashTargets([two, one], counts));
    expect(await hashTargets([one, two], counts)).not.toBe(
      await hashTargets([one, { ...two, classCode: 'A2' }], counts),
    );
  });

  test('送信できる集合が同じでも除外内訳の件数が変われば hash が変わるべき', async () => {
    const target = targetSnapshotOf(makeApplication({ id: 'a' }));
    expect(await hashTargets([target], { blocked: 0 })).not.toBe(
      await hashTargets([target], { blocked: 1 }),
    );
  });
});

describe('変数の展開 (判断 #11)', () => {
  test('text テンプレートは単純置換すべき', () => {
    const result = rendered(
      renderTemplate('text', '{{name}} 様 {{class}} に決まりました', {
        name: '山田 花子',
        class: 'A1',
      }),
    );
    expect(result.content).toBe('山田 花子 様 A1 に決まりました');
    expect(result.missing).toEqual([]);
  });

  test('Flex は JSON を壊さずに文字列ノードだけ置換すべき', () => {
    const template = JSON.stringify({
      type: 'bubble',
      body: { type: 'box', contents: [{ type: 'text', text: '{{name}} 様' }] },
    });
    const result = rendered(renderTemplate('flex', template, { name: '引用"付き\n改行' }));

    expect(result.messageType).toBe('flex');
    const parsed = JSON.parse(result.content) as {
      body: { contents: Array<{ text: string }> };
    };
    expect(parsed.body.contents[0].text).toBe('引用"付き\n改行 様');
  });

  test('値の無い変数は未解決として報告すべき', () => {
    const result = rendered(
      renderTemplate('text', '{{name}} 様 期限は {{deadline}}', { name: '山田' }),
    );
    expect(result.missing).toEqual(['deadline']);
  });

  test('text / flex 以外のテンプレートは展開せず種別エラーを返すべき', () => {
    expect(isSupportedTemplateType('image')).toBe(false);
    const result = renderTemplate('image', '{"originalContentUrl":"https://x/a.png"}', {});
    expect(result).toEqual({ ok: false, reason: 'unsupported_type' });
  });

  test('JSON として読めない Flex は生文字列に落とさずエラーを返すべき', () => {
    const result = renderTemplate('flex', '{"type":"bubble",', {});
    expect(result).toEqual({ ok: false, reason: 'invalid_flex' });
  });

  test('空文字・空白だけの手入力は未入力として検出すべき', () => {
    expect(missingVariableValues('{{name}} 様 {{deadline}}', { deadline: '   ' })).toEqual([
      'deadline',
    ]);
    expect(missingVariableValues('{{name}} 様 {{deadline}}', { deadline: '8/26' })).toEqual([]);
  });

  test('自動変数は手入力の未入力判定から外すべき', () => {
    expect(missingVariableValues('{{name}} 様 {{class}}', {})).toEqual([]);
  });

  test('繰り上げ当選の文面では期限を変数にできないべき', () => {
    expect(forbiddenVariablesIn('promoted', '{{name}} 様 期限 {{deadline}}')).toEqual(['deadline']);
    expect(forbiddenVariablesIn('accepted', '{{name}} 様 期限 {{deadline}}')).toEqual([]);
  });

  test('自動変数は応募の配席から組み立てるべき', () => {
    const variables = buildAutoVariables(makeApplication({ id: 'a' }), [
      { code: 'A1', weekdayTime: '月曜12:00〜13:15', schedule: '10/5・10/12' },
    ]);
    expect(variables).toEqual({
      name: '応募者 a',
      class: 'A1',
      classTime: '月曜12:00〜13:15',
      classSchedule: '10/5・10/12',
      // 決済を発行しない経路。実 URL は第 3 引数で注入する (§7)
      payment_url: PAYMENT_URL_PLACEHOLDER,
    });
  });

  test('決済 URL を渡したときだけ payment_url が実 URL になるべき', () => {
    const variables = buildAutoVariables(
      makeApplication({ id: 'a' }),
      [],
      'https://worker.example/pay/tok-a',
    );
    expect(variables.payment_url).toBe('https://worker.example/pay/tok-a');
  });

  test('プレースホルダは空文字にしない (未展開の検査をすり抜けさせない)', () => {
    expect(PAYMENT_URL_PLACEHOLDER.trim()).not.toBe('');
    expect(missingVariableValues('{{payment_url}}', {})).toEqual([]);
  });

  test('テンプレートが要求する変数名を列挙できるべき', () => {
    expect(collectPlaceholders('{{name}} 様 {{deadline}} まで {{name}}')).toEqual([
      'name',
      'deadline',
    ]);
  });
});

describe('宛先ループ (§4.3)', () => {
  const sendTargets = (applications: JukuNotifierApplication[]) =>
    applications.map((application) => ({
      application,
      rendered: {
        messageType: 'text' as const,
        content: `${application.applicantName} 様`,
        missing: [],
      },
    }));

  const run = (
    applications: JukuNotifierApplication[],
    type: 'accepted' | 'promoted' | 'rejected' = 'accepted',
  ) =>
    executeNotificationSend(
      { DB: {} as D1Database, LINE_CHANNEL_ACCESS_TOKEN: 'token' },
      {
        runId: 'run-1',
        cohort: '202610',
        type,
        templateId: 'tpl-1',
        lineAccountId: 'acc-1',
        accessToken: 'token',
        actorStaffId: 'staff-1',
        actorName: '高木',
        targets: sendTargets(applications),
      },
    );

  test('claim できた宛先にだけ push し、成功として確定すべき', async () => {
    const { outcomes } = await run([makeApplication({ id: 'a' })]);

    expect(pushed.map((p) => p.to)).toEqual(['U-a']);
    expect(outcomes[0].result).toBe('success');
    expect(resolves[0]).toMatchObject({ result: 'success', hasMessagesLog: true });
  });

  test('claim が衝突した宛先には push せず skipped にすべき (二重送信防止)', async () => {
    unclaimable = new Set(['a']);
    const { outcomes } = await run([makeApplication({ id: 'a' }), makeApplication({ id: 'b' })]);

    expect(claims.map((c) => c.applicationId)).toEqual(['b']);
    expect(pushed.map((p) => p.to)).toEqual(['U-b']);
    expect(outcomes.map((o) => o.result)).toEqual(['skipped', 'success']);
    expect(resolves.length).toBe(1);
  });

  test('push 直前の再確認に落ちた宛先は push せず failed で確定すべき', async () => {
    notSendable = new Set(['notif-a']);
    const { outcomes } = await run([makeApplication({ id: 'a' })]);

    expect(pushed.length).toBe(0);
    expect(outcomes[0].result).toBe('failed');
    expect(resolves[0]).toMatchObject({ result: 'failed', hasMessagesLog: false });
  });

  test('push が失敗した宛先は失敗として確定し messages_log を書かないべき', async () => {
    pushFailures = new Set(['U-a']);
    const { outcomes } = await run([makeApplication({ id: 'a' }), makeApplication({ id: 'b' })]);

    expect(outcomes.map((o) => o.result)).toEqual(['failed', 'success']);
    expect(resolves[0]).toMatchObject({ result: 'failed', hasMessagesLog: false });
    expect(outcomes[0].error).toContain('LINE API error');
  });

  test('繰り上げ当選の成功だけが 48h 期限を設定すべき', async () => {
    await run([makeApplication({ id: 'a', status: 'promoted' })], 'promoted');
    expect(resolves[0].promotionDeadline).not.toBeNull();

    resolves.length = 0;
    pushFailures = new Set(['U-b']);
    await run([makeApplication({ id: 'b', status: 'promoted' })], 'promoted');
    expect(resolves[0].promotionDeadline).toBeNull();
  });

  test('確定 UPDATE が 0 行だった宛先は結果不明として返すべき', async () => {
    resolveConflicts = new Set(['notif-a']);
    const { outcomes } = await run([makeApplication({ id: 'a' })]);
    expect(outcomes[0].result).toBe('unknown');
  });

  test('送信中に定員超過を検知したら以降を送らず打ち切るべき', async () => {
    // 1 通目の直後に別タブで配席が超過した状況を作る
    onPush = () => {
      overCapacityClasses = ['C2'];
    };
    const { outcomes, abortedByCapacity } = await run([
      makeApplication({ id: 'a' }),
      makeApplication({ id: 'b' }),
    ]);

    expect(abortedByCapacity).toEqual(['C2']);
    expect(outcomes.map((o) => o.applicationId)).toEqual(['a']);
    expect(pushed.map((p) => p.to)).toEqual(['U-a']);
    // 打ち切られた宛先は claim すらしていない = 1 回きりの枠を消費していない
    expect(claims.map((c) => c.applicationId)).toEqual(['a']);
  });

  test('超過を検知したら 1 通目の前でも 1 件も送らないべき', async () => {
    overCapacityClasses = ['C2'];
    const { outcomes, abortedByCapacity } = await run([makeApplication({ id: 'a' })]);

    expect(abortedByCapacity).toEqual(['C2']);
    expect(outcomes).toEqual([]);
    expect(claims.length).toBe(0);
    expect(pushed.length).toBe(0);
  });

  test('落選・補欠の送信は定員超過では止めないべき', async () => {
    overCapacityClasses = ['C2'];
    const { outcomes, abortedByCapacity } = await run(
      [makeApplication({ id: 'a', status: 'rejected', classCode: null })],
      'rejected',
    );

    expect(abortedByCapacity).toEqual([]);
    expect(outcomes[0].result).toBe('success');
  });

  test('48h 期限は送信時刻から 48 時間後になるべき', () => {
    expect(promotionDeadlineFrom(new Date('2026-08-21T06:00:00.000Z'))).toBe(
      '2026-08-23T15:00:00.000+09:00',
    );
  });
});

describe('決済リンクの許可規則 (§7・判断 #7)', () => {
  test('落選・補欠の文面で payment_url を使ったら検証エラーにすべき', () => {
    expect(restrictedVariablesIn('rejected', '{{name}} 様 {{payment_url}}')).toEqual([
      'payment_url',
    ]);
    expect(restrictedVariablesIn('waitlisted', '{{payment_url}}')).toEqual(['payment_url']);
  });

  test('当選・繰り上げ当選の文面では payment_url を許可すべき', () => {
    expect(restrictedVariablesIn('accepted', '{{payment_url}}')).toEqual([]);
    expect(restrictedVariablesIn('promoted', '{{payment_url}}')).toEqual([]);
  });

  test('payment_url を使わない文面はどの種別でも通すべき', () => {
    expect(restrictedVariablesIn('rejected', '{{name}} 様')).toEqual([]);
    expect(usesPaymentUrl('{{name}} 様')).toBe(false);
    expect(usesPaymentUrl('{{name}} 様 {{ payment_url }}')).toBe(true);
  });
});

describe('決済リンク送付の 5 手 (§7)', () => {
  interface HookCalls {
    issued: string[];
    rendered: Array<{ applicationId: string; paymentUrl: string }>;
    sendableChecks: string[];
    dueAtSyncs: Array<{ paymentId: string; deadline: string }>;
    canceled: Array<{ paymentId: string; applicationId: string }>;
  }

  let calls: HookCalls;
  /** 発行を拒否する応募 (無効化中のリンク・支払対象外を再現する) */
  let issueRejections: Map<string, string>;
  /** 既存 live 行の再利用 = この送信で新規発行していない応募 */
  let reusedPayments: Set<string>;
  /** ④の再確認で live でなくなっている決済行 */
  let notLivePayments: Set<string>;
  /** 実 URL を差し込めない応募 (②の失敗) */
  let unrenderable: Set<string>;

  const hooks = (): PaymentLinkHooks => ({
    async issue(application) {
      const reason = issueRejections.get(application.id);
      if (reason) return { ok: false, reason };
      calls.issued.push(application.id);
      return {
        ok: true,
        paymentId: `pay-${application.id}`,
        paymentUrl: `https://worker.example/pay/tok-${application.id}`,
        created: !reusedPayments.has(application.id),
      };
    },
    render(application, paymentUrl) {
      if (unrenderable.has(application.id)) return null;
      calls.rendered.push({ applicationId: application.id, paymentUrl });
      return {
        messageType: 'text',
        content: `${application.applicantName} 様 ${paymentUrl}`,
        missing: [],
      };
    },
    async isSendable(paymentId) {
      calls.sendableChecks.push(paymentId);
      return !notLivePayments.has(paymentId);
    },
    async syncDueAt(paymentId, deadline) {
      calls.dueAtSyncs.push({ paymentId, deadline });
    },
    async cancel(paymentId, applicationId) {
      calls.canceled.push({ paymentId, applicationId });
    },
  });

  const runWithPayment = (
    applications: JukuNotifierApplication[],
    type: 'accepted' | 'promoted' = 'accepted',
  ) =>
    executeNotificationSend(
      { DB: {} as D1Database, LINE_CHANNEL_ACCESS_TOKEN: 'token' },
      {
        runId: 'run-1',
        cohort: '202610',
        type,
        templateId: 'tpl-1',
        lineAccountId: 'acc-1',
        accessToken: 'token',
        actorStaffId: 'staff-1',
        actorName: '高木',
        targets: applications.map((application) => ({
          application,
          rendered: {
            messageType: 'text' as const,
            content: `${application.applicantName} 様 ${PAYMENT_URL_PLACEHOLDER}`,
            missing: [],
          },
        })),
        payment: hooks(),
      },
    );

  beforeEach(() => {
    calls = { issued: [], rendered: [], sendableChecks: [], dueAtSyncs: [], canceled: [] };
    issueRejections = new Map();
    reusedPayments = new Set();
    notLivePayments = new Set();
    unrenderable = new Set();
  });

  test('claim には実 URL 入りの本文を保存し、その本文を push すべき', async () => {
    const { outcomes } = await runWithPayment([makeApplication({ id: 'a' })]);

    expect(calls.issued).toEqual(['a']);
    expect(claims[0].renderedContent).toBe('応募者 a 様 https://worker.example/pay/tok-a');
    expect(pushed[0].message).toMatchObject({
      text: '応募者 a 様 https://worker.example/pay/tok-a',
    });
    expect(claims[0].renderedContent).not.toContain(PAYMENT_URL_PLACEHOLDER);
    expect(outcomes[0].result).toBe('success');
  });

  test('発行できない宛先は push せず、通知行を failed で確定すべき', async () => {
    // 行を作らずに outcome だけ返すと expected_targets が埋まらず run が
    // running のまま残り、次の送信が 409 で塞がれる
    issueRejections.set('a', '決済リンクが無効化されているため送信できませんでした');
    const { outcomes } = await runWithPayment([
      makeApplication({ id: 'a' }),
      makeApplication({ id: 'b' }),
    ]);

    expect(pushed.map((p) => p.to)).toEqual(['U-b']);
    expect(claims.map((c) => c.applicationId)).toEqual(['a', 'b']);
    expect(resolves[0]).toMatchObject({ id: 'notif-a', result: 'failed' });
    expect(outcomes[0]).toMatchObject({
      result: 'failed',
      notificationId: 'notif-a',
      error: '決済リンクが無効化されているため送信できませんでした',
    });
    // 発行していないので取消の対象も無い
    expect(calls.canceled).toEqual([]);
  });

  test('実 URL を差し込めなかった宛先は新規発行行を取り消すべき', async () => {
    unrenderable = new Set(['a']);
    const { outcomes } = await runWithPayment([makeApplication({ id: 'a' })]);

    expect(pushed.length).toBe(0);
    expect(outcomes[0].result).toBe('failed');
    expect(calls.canceled).toEqual([{ paymentId: 'pay-a', applicationId: 'a' }]);
  });

  test('claim 不成立の宛先は新規発行行だけを取り消すべき', async () => {
    unclaimable = new Set(['a', 'b']);
    reusedPayments = new Set(['b']);
    const { outcomes } = await runWithPayment([
      makeApplication({ id: 'a' }),
      makeApplication({ id: 'b' }),
    ]);

    expect(outcomes.map((o) => o.result)).toEqual(['skipped', 'skipped']);
    // 既存 live 行の再利用 (b) は別経路が既にリンクを配っている可能性があるため触らない
    expect(calls.canceled).toEqual([{ paymentId: 'pay-a', applicationId: 'a' }]);
  });

  test('push 直前の再確認に落ちた宛先は取消してから通知行を failed にすべき', async () => {
    notSendable = new Set(['notif-a']);
    await runWithPayment([makeApplication({ id: 'a' })]);

    expect(pushed.length).toBe(0);
    // 自分の通知行を failed にした後で取消する — 逆順だと自分の sending 行が CAS を塞ぐ
    expect(resolves[0]).toMatchObject({ id: 'notif-a', result: 'failed' });
    expect(calls.canceled).toEqual([{ paymentId: 'pay-a', applicationId: 'a' }]);
  });

  test('決済行が live でなくなり、この送信で新規発行した行なら取消補償すべき (P2-C6)', async () => {
    // リンクが revoke された等で送れない。新規発行した行を放置すると pending live の
    // まま誰にも URL が届かず、部分 UNIQUE で due_at まで再発行も塞ぐので取消す
    notLivePayments = new Set(['pay-a']);
    const { outcomes } = await runWithPayment([makeApplication({ id: 'a' })]);

    expect(calls.sendableChecks).toEqual(['pay-a']);
    expect(pushed.length).toBe(0);
    expect(outcomes[0]).toMatchObject({ result: 'failed', notificationId: 'notif-a' });
    expect(calls.canceled).toEqual([{ paymentId: 'pay-a', applicationId: 'a' }]);
  });

  test('決済行が live でなくなっても、既存 live 行の再利用なら取消さないべき (P2-C6)', async () => {
    // 再利用行は別経路が既にリンクを配っている可能性があるので触らない
    reusedPayments = new Set(['a']);
    notLivePayments = new Set(['pay-a']);
    const { outcomes } = await runWithPayment([makeApplication({ id: 'a' })]);

    expect(pushed.length).toBe(0);
    expect(outcomes[0]).toMatchObject({ result: 'failed', notificationId: 'notif-a' });
    expect(calls.canceled).toEqual([]);
  });

  test('push 失敗の宛先は通知行を failed にしてから取り消すべき', async () => {
    pushFailures = new Set(['U-a']);
    await runWithPayment([makeApplication({ id: 'a' })]);

    expect(resolves[0]).toMatchObject({ id: 'notif-a', result: 'failed' });
    expect(calls.canceled).toEqual([{ paymentId: 'pay-a', applicationId: 'a' }]);
  });

  test('push 成功の宛先は取り消さないべき', async () => {
    await runWithPayment([makeApplication({ id: 'a' })]);
    expect(calls.canceled).toEqual([]);
  });

  test('繰り上げの due_at は通知行に刻んだ 48h 期限と同一の文字列にすべき', async () => {
    await runWithPayment([makeApplication({ id: 'a', status: 'promoted' })], 'promoted');

    expect(resolves[0].promotionDeadline).not.toBeNull();
    expect(calls.dueAtSyncs).toEqual([
      { paymentId: 'pay-a', deadline: resolves[0].promotionDeadline! },
    ]);
  });

  test('当選は due_at を同期しない (暦日の締切が正)', async () => {
    await runWithPayment([makeApplication({ id: 'a' })], 'accepted');
    expect(calls.dueAtSyncs).toEqual([]);
  });

  test('確定できなかった繰り上げは due_at を同期しないべき', async () => {
    // 通知行に期限が刻まれていないのに決済だけ寄せると、両者がずれる
    resolveConflicts = new Set(['notif-a']);
    await runWithPayment([makeApplication({ id: 'a', status: 'promoted' })], 'promoted');
    expect(calls.dueAtSyncs).toEqual([]);
  });

  test('1 invocation の宛先上限に達したら打ち切るべき (判断 #24)', async () => {
    const applications = Array.from({ length: PAYMENT_SEND_TARGET_LIMIT + 5 }, (_, i) =>
      makeApplication({ id: `a${String(i).padStart(3, '0')}` }),
    );
    const { outcomes, abortedByLimit } = await runWithPayment(applications);

    expect(abortedByLimit).toBe(true);
    expect(outcomes.length).toBe(PAYMENT_SEND_TARGET_LIMIT);
    // 未着手の宛先に決済行は作られない (発行は宛先単位のため)
    expect(calls.issued.length).toBe(PAYMENT_SEND_TARGET_LIMIT);
  });

  test('決済を伴わない送信には宛先上限を掛けないべき', async () => {
    const applications = Array.from({ length: PAYMENT_SEND_TARGET_LIMIT + 5 }, (_, i) =>
      makeApplication({ id: `b${String(i).padStart(3, '0')}`, status: 'rejected', classCode: null }),
    );
    const { outcomes, abortedByLimit } = await executeNotificationSend(
      { DB: {} as D1Database, LINE_CHANNEL_ACCESS_TOKEN: 'token' },
      {
        runId: 'run-2',
        cohort: '202610',
        type: 'rejected',
        templateId: 'tpl-1',
        lineAccountId: 'acc-1',
        accessToken: 'token',
        actorStaffId: null,
        actorName: null,
        targets: applications.map((application) => ({
          application,
          rendered: { messageType: 'text' as const, content: '不合格', missing: [] },
        })),
      },
    );

    expect(abortedByLimit).toBe(false);
    expect(outcomes.length).toBe(PAYMENT_SEND_TARGET_LIMIT + 5);
  });
});
