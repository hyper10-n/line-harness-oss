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
