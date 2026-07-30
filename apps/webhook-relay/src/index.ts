/**
 * LINE Webhook Relay Worker
 *
 * LINE公式アカウントからのWebhookを受け取り、
 * Lステップ、line-mp(LINE Harness)、マジタクAPIに並行転送する。
 *
 * - LINEへは即座に200を返す（3秒ルール対策）
 * - relay自身も署名検証する（第三者がrelayを転送増幅・無料枠消費に使えないように）
 * - 各転送はwaitUntilで非同期実行。どれかが失敗しても他の転送先には影響しない
 * - 転送は永続化しないfire-and-forget（欠落リスクと運用上の注意は docs/webhook-relay.md）
 */

interface Env {
  /** Messaging APIチャネルシークレット（relay自身の署名検証用） */
  LINE_CHANNEL_SECRET: string;
  /** Lステップの Webhook URL */
  LSTEP_WEBHOOK_URL: string;
  /**
   * line-mp の Webhook URL (例: https://line-crm-worker.{subdomain}.workers.dev/webhook)
   *
   * mk.magical-pass.com は同一Cloudflareゾーンの plain Route のため、Workerからの
   * サブリクエストでは相手のWorkerが起動しない。workers.dev URL を設定すること
   * （詳細は docs/webhook-relay.md）。
   */
  LINE_HARNESS_WEBHOOK_URL: string;
  /** マジタク API の Webhook URL (例: https://webhook-production.magical-pass.app/line/webhook) */
  MAGITAKU_WEBHOOK_URL: string;
  /**
   * maginavi の Webhook URL (例: https://maginavi.example/api/line/webhook)
   *
   * **optional** — maginavi 本番公開まで未設定で運用し、その間は転送先に含めない
   * (空文字の URL へ fetch して毎回失敗ログを出さないため)。
   */
  MAGINAVI_WEBHOOK_URL?: string;
}

// LINEのwebhook payloadは高々数十KB。上限は防御目的の余裕値
const MAX_BODY_BYTES = 1_000_000;
const FORWARD_TIMEOUT_MS = 10_000;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    if (new URL(request.url).pathname !== '/webhook') {
      return new Response('Not Found', { status: 404 });
    }

    const declaredLength = Number(request.headers.get('Content-Length') ?? '0');
    if (declaredLength > MAX_BODY_BYTES) {
      return new Response('Payload Too Large', { status: 413 });
    }

    // bodyを再シリアライズすると転送先の署名検証が壊れるため、raw bodyのまま扱う
    const rawBody = await request.arrayBuffer();
    if (rawBody.byteLength > MAX_BODY_BYTES) {
      return new Response('Payload Too Large', { status: 413 });
    }

    const signature = request.headers.get('X-Line-Signature') || '';
    if (!(await isValidSignature(rawBody, signature, env.LINE_CHANNEL_SECRET))) {
      return new Response('Unauthorized', { status: 401 });
    }

    const contentType = request.headers.get('Content-Type') || 'application/json';

    ctx.waitUntil(relayToTargets(rawBody, signature, contentType, env));

    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  },
};

async function isValidSignature(
  body: ArrayBuffer,
  signature: string,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret) {
    console.error('[relay] LINE_CHANNEL_SECRET is not set');
    return false;
  }
  if (!signature) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, body);
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(expected, signature);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function relayToTargets(
  body: ArrayBuffer,
  signature: string,
  contentType: string,
  env: Env,
): Promise<void> {
  const headers: HeadersInit = {
    'Content-Type': contentType,
    'X-Line-Signature': signature,
  };

  const targets = [
    { name: 'lstep', url: env.LSTEP_WEBHOOK_URL },
    { name: 'line-harness', url: env.LINE_HARNESS_WEBHOOK_URL },
    { name: 'magitaku', url: env.MAGITAKU_WEBHOOK_URL },
    // maginavi だけ条件付き: 未設定でも既存 3 本の挙動を 1 bit も変えないため、
    // 他の 3 本の「未設定なら fetch が失敗してログに出る」挙動には合わせない
    ...(env.MAGINAVI_WEBHOOK_URL ? [{ name: 'maginavi', url: env.MAGINAVI_WEBHOOK_URL }] : []),
  ];

  const results = await Promise.allSettled(
    targets.map(async (target) => {
      const res = await fetch(target.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      if (!res.ok) {
        // 本文はログしない（宛先障害時に巨大な本文でメモリ・ログ量が膨らむため）
        console.error(`[relay] ${target.name} returned ${res.status}`);
      }
      return { name: target.name, status: res.status };
    })
  );

  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected') {
      console.error(`[relay] ${targets[i].name} forward failed:`, result.reason);
    }
  }
}
