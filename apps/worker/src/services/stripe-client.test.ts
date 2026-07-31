import { describe, expect, test } from 'vitest';

import {
  encodeStripeForm,
  resolveStripeClient,
  StripeApiError,
  StripeClient,
  StripeNetworkError,
  STRIPE_API_VERSION,
  type StripeFetcher,
} from './stripe-client.js';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function recordingFetcher(
  response: { status?: number; body?: unknown; headers?: Record<string, string> } = {},
): { fetcher: StripeFetcher; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetcher: StripeFetcher = async (url, init) => {
    calls.push({
      url,
      method: String(init.method),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? init.body : null,
    });
    return new Response(JSON.stringify(response.body ?? { id: 'cs_1' }), {
      status: response.status ?? 200,
      headers: response.headers ?? {},
    });
  };
  return { fetcher, calls };
}

function client(fetcher: StripeFetcher): StripeClient {
  return new StripeClient({ secretKey: 'sk_test_x', fetcher });
}

describe('form-urlencoded への平坦化', () => {
  test('ネストしたオブジェクトをブラケット記法に展開すべき', () => {
    const encoded = encodeStripeForm({
      mode: 'payment',
      payment_intent_data: { metadata: { payment_id: 'pay-1', purpose: 'juku_tuition' } },
    });

    expect(decodeURIComponent(encoded)).toBe(
      'mode=payment&payment_intent_data[metadata][payment_id]=pay-1&' +
        'payment_intent_data[metadata][purpose]=juku_tuition',
    );
  });

  test('配列は添字付きで展開すべき', () => {
    const encoded = encodeStripeForm({
      payment_method_types: ['card'],
      line_items: [{ quantity: 1, price_data: { currency: 'jpy', unit_amount: 98000 } }],
    });

    expect(decodeURIComponent(encoded)).toBe(
      'payment_method_types[0]=card&line_items[0][quantity]=1&' +
        'line_items[0][price_data][currency]=jpy&line_items[0][price_data][unit_amount]=98000',
    );
  });

  test('受講料は 98000 のまま送るべき (JPY は zero-decimal — 100 倍で ¥9,800,000 になる)', () => {
    const encoded = encodeStripeForm({
      line_items: [{ price_data: { currency: 'jpy', unit_amount: 98000 } }],
    });

    expect(encoded).toContain('unit_amount%5D=98000');
    expect(encoded).not.toContain('9800000');
  });

  test('null / undefined は送らないべき (空文字は「明示的に空にする」の意味になる)', () => {
    const encoded = encodeStripeForm({ customer: null, cancel_url: undefined, mode: 'payment' });
    expect(encoded).toBe('mode=payment');
  });

  test('値は URL エンコードすべき', () => {
    const encoded = encodeStripeForm({ success_url: 'https://x.example/?page=pay&done=1' });
    expect(encoded).toBe('success_url=https%3A%2F%2Fx.example%2F%3Fpage%3Dpay%26done%3D1');
  });
});

describe('リクエストの組み立て', () => {
  test('API バージョンを固定し、Idempotency-Key を必ず載せるべき', async () => {
    const { fetcher, calls } = recordingFetcher();
    await client(fetcher).createCheckoutSession({ mode: 'payment' }, 'payment_session:pay-1:1');

    expect(calls[0].url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(calls[0].headers['Idempotency-Key']).toBe('payment_session:pay-1:1');
    expect(calls[0].headers.Authorization).toBe('Bearer sk_test_x');
    expect(calls[0].body).toBe('mode=payment');
  });

  test('Customer 作成も Idempotency-Key 必須にすべき (同時作成での重複防止)', async () => {
    const { fetcher, calls } = recordingFetcher({ body: { id: 'cus_1' } });
    await client(fetcher).createCustomer({ name: '山田' }, 'customer:friend-1:0');

    expect(calls[0].url).toBe('https://api.stripe.com/v1/customers');
    expect(calls[0].headers['Idempotency-Key']).toBe('customer:friend-1:0');
  });

  test('照会は GET で本文を送らないべき', async () => {
    const { fetcher, calls } = recordingFetcher();
    await client(fetcher).getCheckoutSession('cs_1');

    expect(calls[0].url).toBe('https://api.stripe.com/v1/checkout/sessions/cs_1');
    expect(calls[0].method).toBe('GET');
    expect(calls[0].body).toBeNull();
    expect(calls[0].headers['Idempotency-Key']).toBeUndefined();
  });

  test('expire は Session の expire エンドポイントを叩くべき', async () => {
    const { fetcher, calls } = recordingFetcher();
    await client(fetcher).expireCheckoutSession('cs_1');

    expect(calls[0].url).toBe('https://api.stripe.com/v1/checkout/sessions/cs_1/expire');
    expect(calls[0].method).toBe('POST');
  });
});

describe('エラーの正規化 (retryable の分類)', () => {
  test('4xx は再送しても同じなので retryable にしないべき', async () => {
    const { fetcher } = recordingFetcher({
      status: 400,
      body: { error: { message: 'No such session', type: 'invalid_request_error', code: 'resource_missing' } },
      headers: { 'Request-Id': 'req_1' },
    });

    const error = await client(fetcher)
      .expireCheckoutSession('cs_1')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StripeApiError);
    expect((error as StripeApiError).status).toBe(400);
    expect((error as StripeApiError).code).toBe('resource_missing');
    expect((error as StripeApiError).requestId).toBe('req_1');
    expect((error as StripeApiError).retryable).toBe(false);
  });

  test('5xx と 429 は一時障害として retryable にすべき', async () => {
    for (const status of [500, 502, 429]) {
      const { fetcher } = recordingFetcher({ status, body: { error: { message: 'boom' } } });
      const error = await client(fetcher)
        .getCheckoutSession('cs_1')
        .catch((e: unknown) => e);

      expect((error as StripeApiError).retryable, `status=${status}`).toBe(true);
    }
  });

  test('idempotency の再生エラーは判別できるべき (再送側のパラメータ不一致の兆候)', async () => {
    const { fetcher } = recordingFetcher({
      status: 400,
      body: { error: { message: 'Keys for idempotent requests...', type: 'idempotency_error' } },
    });

    const error = await client(fetcher)
      .createCheckoutSession({}, 'k1')
      .catch((e: unknown) => e);

    expect((error as StripeApiError).isIdempotencyMismatch).toBe(true);
  });

  test('ネットワーク断は到達の有無が判定できないので retryable にすべき', async () => {
    const fetcher: StripeFetcher = async () => {
      throw new TypeError('fetch failed');
    };

    const error = await client(fetcher)
      .getCheckoutSession('cs_1')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StripeNetworkError);
    expect((error as StripeNetworkError).retryable).toBe(true);
  });

  test('本文が JSON でないエラー応答でも status から分類できるべき', async () => {
    const fetcher: StripeFetcher = async () => new Response('<html>502</html>', { status: 502 });

    const error = await client(fetcher)
      .getCheckoutSession('cs_1')
      .catch((e: unknown) => e);

    expect((error as StripeApiError).status).toBe(502);
    expect((error as StripeApiError).retryable).toBe(true);
  });
});

describe('env からの解決', () => {
  test('STRIPE_SECRET_KEY 未設定なら null を返すべき (勝手に無課金で通さない)', () => {
    expect(resolveStripeClient({})).toBeNull();
    expect(resolveStripeClient({ STRIPE_SECRET_KEY: 'sk_test_x' })).toBeInstanceOf(StripeClient);
  });
});
