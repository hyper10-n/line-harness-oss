import { Hono } from 'hono';
import { getStripeEvents } from '@line-crm/db';
import {
  recordStripeWebhookEvent,
  verifyStripeWebhookSignature,
  claimAndApplyStripeEvent,
  type ApplyStripeEventDeps,
  type StripeEventEnvelope,
} from '../services/payment-webhook.js';
import type { Env } from '../index.js';

const stripe = new Hono<Env>();

// ========== Stripeイベント一覧 ==========

stripe.get('/api/integrations/stripe/events', async (c) => {
  try {
    const friendId = c.req.query('friendId') ?? undefined;
    const eventType = c.req.query('eventType') ?? undefined;
    const limit = Number(c.req.query('limit') ?? '100');
    const items = await getStripeEvents(c.env.DB, { friendId, eventType, limit });
    return c.json({
      success: true,
      data: items.map((e) => ({
        id: e.id,
        stripeEventId: e.stripe_event_id,
        eventType: e.event_type,
        friendId: e.friend_id,
        amount: e.amount,
        currency: e.currency,
        metadata: e.metadata ? JSON.parse(e.metadata) : null,
        processedAt: e.processed_at,
      })),
    });
  } catch (err) {
    console.error('GET /api/integrations/stripe/events error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ========== Stripe Webhookレシーバー ==========
//
// 受信は「署名検証 → 記録 → 200 ack」で終える。業務処理は反映フェーズ
// (services/payment-webhook.ts) が claim して回す。ack 後にインラインで処理して
// いた旧構造では、処理中に落ちると Stripe の再送が「重複」として捨てられ、
// 作用が黙って欠落した。

/** 互換 handler の副作用。反映フェーズにだけ渡す (受信経路は DB にしか触らない) */
/**
 * 反映の依存。`onPaid` で paid になった決済を `sink` に積み、呼び出し側が同じ
 * waitUntil の中で後続作用 (§8) まで続けて走らせる — 入金から受講確定・完了通知
 * までの体感を毎分 cron 待ちにしないため。完遂保証は cron 側が持つので、ここでの
 * 失敗はログに残すだけでよい。
 */
async function applyDeps(
  env: Env['Bindings'],
  sink: Array<Promise<unknown>>,
): Promise<ApplyStripeEventDeps> {
  const [{ applyScoring }, { fireEvent }, effects, { resolveStripeClient }] = await Promise.all([
    import('@line-crm/db'),
    import('../services/event-bus.js'),
    import('../services/payment-effects.js'),
    import('../services/stripe-client.js'),
  ]);
  // 反映を許す環境の livemode をキーから導く (RT-P2-1)。キー未設定なら未指定 = 検証しない
  const stripe = resolveStripeClient(env);
  return {
    legacy: { applyScoring, fireEvent },
    expectedLivemode: stripe ? ((stripe.livemode ? 1 : 0) as 0 | 1) : undefined,
    onPaid: (paymentId) => {
      sink.push(
        effects
          .buildPaymentEffectsDeps(env)
          .then((deps) => effects.runPaymentEffectsFor(env.DB, paymentId, deps))
          .catch((e) => console.error('[stripe] inline effects error:', e)),
      );
    },
  };
}

stripe.post('/api/integrations/stripe/webhook', async (c) => {
  try {
    const secret = c.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      // このエンドポイントは auth middleware をスキップする公開経路なので、
      // 署名検証なしで本文を信頼すると、誰でも metadata.line_friend_id を指定して
      // タグ付与・スコアリング・cv_fire のファンアウト (automation / outgoing
      // webhook / 通知ルール) を起こせる。
      // ローカル開発では apps/worker/.dev.vars に STRIPE_WEBHOOK_SECRET を置く。
      console.error('[stripe] STRIPE_WEBHOOK_SECRET is not configured — webhook refused');
      return c.json({ success: false, error: 'Stripe webhook is not configured' }, 503);
    }

    const rawBody = await c.req.text();
    const verified = await verifyStripeWebhookSignature({
      secret,
      rawBody,
      signatureHeader: c.req.header('Stripe-Signature'),
      // 署名の t は UTC epoch 秒。DB の JST TEXT 時刻とは別系統なので jstNow() を混ぜない
      nowEpochSeconds: Math.floor(Date.now() / 1000),
    });
    if (!verified.ok) {
      console.error(`[stripe] signature verification failed: ${verified.reason}`);
      return c.json({ success: false, error: 'Stripe signature verification failed' }, 401);
    }

    let envelope: StripeEventEnvelope;
    try {
      envelope = JSON.parse(rawBody) as StripeEventEnvelope;
    } catch {
      return c.json({ success: false, error: 'Malformed event payload' }, 400);
    }
    if (!envelope.id || !envelope.type) {
      return c.json({ success: false, error: 'Malformed event payload' }, 400);
    }

    const { row, inserted } = await recordStripeWebhookEvent(c.env.DB, envelope, rawBody);

    // 反映は 200 を返した後に 1 回だけ試行する (完遂保証は毎分 cron)。重複受信では
    // 既に処理済みの行なので claim が空振りして何も起きない
    if (inserted && row.process_status === 'pending') {
      try {
        const pendingEffects: Array<Promise<unknown>> = [];
        c.executionCtx.waitUntil(
          applyDeps(c.env, pendingEffects)
            .then((deps) => claimAndApplyStripeEvent(c.env.DB, row.id, deps))
            // 反映が paid まで進んだ分の後続作用を同じ waitUntil の中で待ち合わせる
            .then(() => Promise.allSettled(pendingEffects))
            .catch((e) => console.error('[stripe] inline apply error:', e)),
        );
      } catch {
        // executionCtx が無い実行環境 (テスト等) では毎分 cron に委ねる
      }
    }

    return c.json({
      success: true,
      data: {
        id: row.id,
        stripeEventId: row.stripe_event_id,
        eventType: row.event_type,
        processedAt: row.processed_at,
        duplicate: !inserted,
      },
    });
  } catch (err) {
    console.error('POST /api/integrations/stripe/webhook error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { stripe };
