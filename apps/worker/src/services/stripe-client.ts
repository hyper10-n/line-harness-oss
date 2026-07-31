// =============================================================================
// Stripe API の薄い自前ラッパ (実装要件定義書 §4)
//
// 公式 SDK は同梱しない (@line-crm/line-sdk と同じ「薄い自前ラッパ」の慣習)。
// 使うのは Checkout Session と Customer の 4 操作だけで、SDK を積むと Workers の
// バンドルサイズと依存の更新コストの方が大きい。
//
// 呼び出しは素の fetch + form-urlencoded。fetcher を注入できるようにしてあるので、
// テストは実 API を叩かない。検証は test モード (sk_test_) で完結させ、本番キーの
// 投入はプロビジョニング作業 (スコープ外)。
// =============================================================================

/**
 * 固定する API バージョン (判断 #1)。2026-07-31 時点の最新安定版。
 *
 * **本番 webhook エンドポイントの API version はこの値と同一に設定する** — 版がずれると
 * 受信する payload の形が変わり、金額・id の取り出し規則 (§5-4 の写像表) が静かに
 * 壊れる。値を上げるときは Stripe の changelog で破壊的変更を確認し、エンドポイント
 * 側の設定も同時に上げること。
 */
export const STRIPE_API_VERSION = '2026-07-29.dahlia';

const STRIPE_API_BASE = 'https://api.stripe.com';

export type StripeFetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface StripeClientOptions {
  secretKey: string;
  fetcher?: StripeFetcher;
  apiVersion?: string;
}

/**
 * Stripe のエラー応答を正規化したもの。`retryable` は反映フェーズのバックオフと
 * §6-2 の分岐 (429/5xx なら claim を解放して再試行させる / 4xx なら状態を確定させる)
 * の両方が判断材料に使う。
 */
export class StripeApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly type: string | null;
  readonly requestId: string | null;
  readonly retryable: boolean;

  constructor(input: {
    message: string;
    status: number;
    code?: string | null;
    type?: string | null;
    requestId?: string | null;
    retryable: boolean;
  }) {
    super(input.message);
    this.name = 'StripeApiError';
    this.status = input.status;
    this.code = input.code ?? null;
    this.type = input.type ?? null;
    this.requestId = input.requestId ?? null;
    this.retryable = input.retryable;
  }

  /** idempotency キーの再生で「パラメータが違う」と言われた = 再送側のバグの兆候 */
  get isIdempotencyMismatch(): boolean {
    return this.code === 'idempotency_key_in_use' || this.type === 'idempotency_error';
  }
}

/** ネットワーク断。応答が無いので到達の有無が判定できず、常に retryable */
export class StripeNetworkError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'StripeNetworkError';
  }
}

export type StripeFormValue = string | number | boolean | null | undefined | StripeFormObject | StripeFormValue[];
export interface StripeFormObject {
  [key: string]: StripeFormValue;
}

/**
 * Stripe のブラケット記法へ平坦化する。
 * `{ payment_intent_data: { metadata: { payment_id: 'p1' } } }`
 *   → `payment_intent_data[metadata][payment_id]=p1`
 * 配列は添字付き (`line_items[0][quantity]=1`)。null / undefined は送らない —
 * 空文字で送ると Stripe 側で「明示的に空にする」意味になる項目がある。
 */
export function encodeStripeForm(params: StripeFormObject): string {
  const pairs: string[] = [];

  const walk = (prefix: string, value: StripeFormValue): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(`${prefix}[${index}]`, item));
      return;
    }
    if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) walk(`${prefix}[${key}]`, child);
      return;
    }
    pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };

  for (const [key, value] of Object.entries(params)) walk(key, value);
  return pairs.join('&');
}

export interface StripeCheckoutSession {
  id: string;
  object: string;
  url: string | null;
  status: 'open' | 'complete' | 'expired' | string;
  payment_status: 'paid' | 'unpaid' | 'no_payment_required' | string;
  expires_at: number;
  amount_total: number | null;
  currency: string | null;
  customer: string | null;
  payment_intent: string | null;
  livemode: boolean;
  metadata: Record<string, string> | null;
}

export interface StripeCustomer {
  id: string;
  object: string;
  livemode: boolean;
}

export class StripeClient {
  private readonly secretKey: string;
  private readonly fetcher: StripeFetcher;
  private readonly apiVersion: string;

  /**
   * **今使っているキー**が live か test か (§6-4 の Customer 解決キー)。
   * `payments.livemode` は webhook から記録される列で pending 行では NULL のため、
   * Customer の (friend_id, livemode) キーには使えない — test キーで作った Customer を
   * live の Checkout へ渡す事故になる。
   */
  readonly livemode: number;

  constructor(options: StripeClientOptions) {
    this.secretKey = options.secretKey;
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
    this.apiVersion = options.apiVersion ?? STRIPE_API_VERSION;
    this.livemode = /^(sk|rk)_live_/.test(options.secretKey) ? 1 : 0;
  }

  private async request<T>(input: {
    method: 'GET' | 'POST';
    path: string;
    params?: StripeFormObject;
    idempotencyKey?: string;
  }): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.secretKey}`,
      'Stripe-Version': this.apiVersion,
    };
    if (input.method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (input.idempotencyKey) {
      headers['Idempotency-Key'] = input.idempotencyKey;
    }

    let response: Response;
    try {
      response = await this.fetcher(`${STRIPE_API_BASE}${input.path}`, {
        method: input.method,
        headers,
        body: input.method === 'POST' ? encodeStripeForm(input.params ?? {}) : undefined,
      });
    } catch (error) {
      throw new StripeNetworkError(error instanceof Error ? error.message : String(error));
    }

    const text = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }

    if (!response.ok) {
      const error = (body.error ?? {}) as Record<string, unknown>;
      throw new StripeApiError({
        message: typeof error.message === 'string' ? error.message : `Stripe API error (${response.status})`,
        status: response.status,
        code: typeof error.code === 'string' ? error.code : null,
        type: typeof error.type === 'string' ? error.type : null,
        requestId: response.headers.get('Request-Id'),
        // 5xx / 429 は一時障害。4xx はパラメータか状態の問題なので再送しても同じ
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    return body as T;
  }

  /**
   * Checkout Session の作成。Idempotency-Key は必須引数にする — タイムアウトで
   * 応答を取り逃した再送が「支払える URL を 2 本」作ると二重課金の経路になる。
   */
  createCheckoutSession(
    params: StripeFormObject,
    idempotencyKey: string,
  ): Promise<StripeCheckoutSession> {
    return this.request<StripeCheckoutSession>({
      method: 'POST',
      path: '/v1/checkout/sessions',
      params,
      idempotencyKey,
    });
  }

  getCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
    return this.request<StripeCheckoutSession>({
      method: 'GET',
      path: `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    });
  }

  /** open な Session でなければ 4xx が返る。呼び出し側は状態を照会して分岐する */
  expireCheckoutSession(sessionId: string): Promise<StripeCheckoutSession> {
    return this.request<StripeCheckoutSession>({
      method: 'POST',
      path: `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
    });
  }

  /** キーは `customer:{friend_id}:{livemode}` (§4)。同時作成で Customer を重複させない */
  createCustomer(params: StripeFormObject, idempotencyKey: string): Promise<StripeCustomer> {
    return this.request<StripeCustomer>({
      method: 'POST',
      path: '/v1/customers',
      params,
      idempotencyKey,
    });
  }
}

/** env 未設定なら null。発行系 API は null を「設定不足」のエラー応答に写像する */
export function resolveStripeClient(
  env: { STRIPE_SECRET_KEY?: string },
  fetcher?: StripeFetcher,
): StripeClient | null {
  if (!env.STRIPE_SECRET_KEY) return null;
  return new StripeClient({ secretKey: env.STRIPE_SECRET_KEY, fetcher });
}
