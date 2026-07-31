import { describe, expect, it, vi } from 'vitest';

import { stripe } from './stripe.js';

// このエンドポイントは auth middleware をスキップする公開経路なので、
// 署名検証が無効な状態で本文を信頼してはいけない (誰でも metadata.line_friend_id を
// 指定してタグ付与・スコアリング・cv_fire を起こせてしまう)。
describe('POST /api/integrations/stripe/webhook — 署名検証', () => {
  const body = JSON.stringify({
    id: 'evt_test_1',
    type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_1', amount: 1000, currency: 'jpy', metadata: { line_friend_id: 'friend-1' } } },
  });

  const dbThatMustNotBeTouched = {
    prepare: vi.fn(() => {
      throw new Error('DB must not be touched when the webhook is refused');
    }),
  } as unknown as D1Database;

  it('STRIPE_WEBHOOK_SECRET 未設定なら 503 で拒否し DB に触らないべき', async () => {
    const res = await stripe.request(
      '/api/integrations/stripe/webhook',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
      { DB: dbThatMustNotBeTouched },
    );

    expect(res.status).toBe(503);
    expect(dbThatMustNotBeTouched.prepare).not.toHaveBeenCalled();
  });

  it('署名ヘッダーが無ければ 401 を返すべき', async () => {
    const res = await stripe.request(
      '/api/integrations/stripe/webhook',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
      { DB: dbThatMustNotBeTouched, STRIPE_WEBHOOK_SECRET: 'whsec_test' },
    );

    expect(res.status).toBe(401);
    expect(dbThatMustNotBeTouched.prepare).not.toHaveBeenCalled();
  });

  it('署名が不正なら 401 を返すべき', async () => {
    const res = await stripe.request(
      '/api/integrations/stripe/webhook',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=deadbeef' },
        body,
      },
      { DB: dbThatMustNotBeTouched, STRIPE_WEBHOOK_SECRET: 'whsec_test' },
    );

    expect(res.status).toBe(401);
    expect(dbThatMustNotBeTouched.prepare).not.toHaveBeenCalled();
  });
});

// 受信は「記録して 200 を返す」までで終える。業務処理を ack 後にインラインで
// 実行していた旧構造では、処理中に落ちても Stripe の再送が「重複」として捨てられ、
// 作用が黙って欠落した。
describe('POST /api/integrations/stripe/webhook — 記録と ack', () => {
  const secret = 'whsec_test';

  async function signedRequest(envelope: Record<string, unknown>, db: D1Database) {
    const rawBody = JSON.stringify(envelope);
    const timestamp = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${rawBody}`));
    const v1 = Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    return stripe.request(
      '/api/integrations/stripe/webhook',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${timestamp},v1=${v1}` },
        body: rawBody,
      },
      { DB: db, STRIPE_WEBHOOK_SECRET: secret },
    );
  }

  /** INSERT OR IGNORE の changes と、記録済み行の読み直しだけを再現する */
  function fakeDb(options: { alreadyRecorded?: boolean } = {}) {
    const inserts: unknown[][] = [];
    const db = {
      prepare: (sql: string) => ({
        bind: (...params: unknown[]) => ({
          run: async () => {
            if (sql.includes('INSERT OR IGNORE INTO stripe_events')) {
              inserts.push(params);
              return { meta: { changes: options.alreadyRecorded ? 0 : 1 } };
            }
            return { meta: { changes: 1 } };
          },
          first: async () => ({
            id: 'row-1',
            stripe_event_id: 'evt_test_1',
            event_type: 'checkout.session.completed',
            processed_at: '2026-08-20T10:00:00.000+09:00',
            process_status: 'pending',
            payload: '{}',
          }),
          all: async () => ({ results: [] }),
        }),
      }),
    } as unknown as D1Database;
    return { db, inserts };
  }

  const envelope = {
    id: 'evt_test_1',
    type: 'checkout.session.completed',
    created: 1_755_600_000,
    livemode: false,
    data: { object: { id: 'cs_1', amount_total: 98000, currency: 'jpy', metadata: { payment_id: 'pay-1' } } },
  };

  it('正しい署名なら 200 で ack し、生 payload ごと記録すべき', async () => {
    const { db, inserts } = fakeDb();
    const res = await signedRequest(envelope, db);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: { duplicate: false } });
    expect(inserts).toHaveLength(1);
    // 生 payload が丸ごと入っていること (再処理の成立条件)
    expect(inserts[0]).toContain(JSON.stringify(envelope));
  });

  it('同じイベントの再送も 200 で ack すべき (重複は 0 行で収束)', async () => {
    const { db } = fakeDb({ alreadyRecorded: true });
    const res = await signedRequest(envelope, db);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: { duplicate: true } });
  });

  it('署名は通ったが本文が JSON でなければ 400 を返すべき', async () => {
    const rawBody = 'not json';
    const timestamp = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${rawBody}`));
    const v1 = Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const { db } = fakeDb();
    const res = await stripe.request(
      '/api/integrations/stripe/webhook',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${timestamp},v1=${v1}` },
        body: rawBody,
      },
      { DB: db, STRIPE_WEBHOOK_SECRET: secret },
    );

    expect(res.status).toBe(400);
  });
});
