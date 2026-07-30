const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const worker = require(
  process.env.RELAY_WORKER_BUILD_PATH || '../dist/index.js',
).default;

const CHANNEL_SECRET = 'test-channel-secret';
const BODY = '{"events":[{"webhookEventId":"event-1"}]}';

function sign(body, secret = CHANNEL_SECRET) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64');
}

const MAGINAVI_URL = 'https://maginavi.example/api/line/webhook';

/**
 * 既定は maginavi 未設定（本番公開までの運用状態）。4 本目を見るテストだけ
 * `createEnv({ MAGINAVI_WEBHOOK_URL })` で足す。
 */
function createEnv(overrides = {}) {
  return {
    LINE_CHANNEL_SECRET: CHANNEL_SECRET,
    LSTEP_WEBHOOK_URL: 'https://lstep.example/webhook',
    LINE_HARNESS_WEBHOOK_URL: 'https://harness.example/webhook',
    MAGITAKU_WEBHOOK_URL: 'https://magitaku.example/line/webhook',
    ...overrides,
  };
}

function createExecutionContext() {
  const promises = [];
  return {
    waitUntil(promise) {
      promises.push(promise);
    },
    async drain() {
      await Promise.all(promises);
    },
  };
}

function postRequest({ path = '/webhook', body = BODY, signature = sign(body) } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (signature !== null) {
    headers['X-Line-Signature'] = signature;
  }
  return new Request(`https://wh.magical-pass.com${path}`, {
    method: 'POST',
    headers,
    body,
  });
}

/** globalThis.fetch をモックし、転送呼び出しを記録して restore 関数を返す */
function mockFetch(handler) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({
      url,
      body: await new Response(init.body).text(),
      signature: init.headers['X-Line-Signature'],
      contentType: init.headers['Content-Type'],
    });
    return handler ? handler(url) : new Response('ok', { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

test('正しい署名の場合は3系統へbody・署名・Content-Typeを無改変で転送すべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(postRequest(), createEnv(), ctx);
  await ctx.drain();

  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      'https://lstep.example/webhook',
      'https://harness.example/webhook',
      'https://magitaku.example/line/webhook',
    ],
  );
  for (const call of calls) {
    assert.equal(call.body, BODY);
    assert.equal(call.signature, sign(BODY));
    assert.equal(call.contentType, 'application/json');
  }
});

test('署名が不正な場合は401を返し転送しないべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest({ signature: sign(BODY, 'wrong-secret') }),
    createEnv(),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test('署名ヘッダーがない場合は401を返し転送しないべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest({ signature: null }),
    createEnv(),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test('POST以外のメソッドの場合は405を返すべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const response = await worker.fetch(
    new Request('https://wh.magical-pass.com/webhook', { method: 'GET' }),
    createEnv(),
    createExecutionContext(),
  );

  assert.equal(response.status, 405);
  assert.equal(calls.length, 0);
});

test('/webhook以外のパスの場合は404を返し転送しないべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest({ path: '/not-webhook' }),
    createEnv(),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 404);
  assert.equal(calls.length, 0);
});

test('bodyがサイズ上限を超える場合は413を返し転送しないべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const hugeBody = 'a'.repeat(1_000_001);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest({ body: hugeBody, signature: sign(hugeBody) }),
    createEnv(),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 413);
  assert.equal(calls.length, 0);
});

test('1系統の転送が失敗しても他の系統への転送は完了すべき', async (t) => {
  const { calls, restore } = mockFetch((url) => {
    if (String(url).includes('lstep')) {
      throw new Error('connection refused');
    }
    return new Response('ok', { status: 200 });
  });
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(postRequest(), createEnv(), ctx);
  await ctx.drain();

  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      'https://lstep.example/webhook',
      'https://harness.example/webhook',
      'https://magitaku.example/line/webhook',
    ],
  );
});

test('MAGINAVI_WEBHOOK_URL が設定されている場合は4本目へも無改変で転送すべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest(),
    createEnv({ MAGINAVI_WEBHOOK_URL: MAGINAVI_URL }),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      'https://lstep.example/webhook',
      'https://harness.example/webhook',
      'https://magitaku.example/line/webhook',
      MAGINAVI_URL,
    ],
  );
  const maginaviCall = calls.find((call) => call.url === MAGINAVI_URL);
  assert.equal(maginaviCall.body, BODY);
  assert.equal(maginaviCall.signature, sign(BODY));
  assert.equal(maginaviCall.contentType, 'application/json');
});

test('MAGINAVI_WEBHOOK_URL が未設定の場合は従来の3本のみへ転送すべき', async (t) => {
  const { calls, restore } = mockFetch();
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(postRequest(), createEnv(), ctx);
  await ctx.drain();

  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  // 空文字 URL への fetch も発生しない（未設定なら転送先に入れない）
  assert.equal(calls.some((call) => String(call.url).includes('maginavi')), false);
  assert.equal(calls.some((call) => !call.url), false);
});

test('4本目の転送が失敗しても他の3本と200応答に影響しないべき', async (t) => {
  const { calls, restore } = mockFetch((url) => {
    if (String(url).includes('maginavi')) {
      throw new Error('connection refused');
    }
    return new Response('ok', { status: 200 });
  });
  t.after(restore);

  const ctx = createExecutionContext();
  const response = await worker.fetch(
    postRequest(),
    createEnv({ MAGINAVI_WEBHOOK_URL: MAGINAVI_URL }),
    ctx,
  );
  await ctx.drain();

  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      'https://lstep.example/webhook',
      'https://harness.example/webhook',
      'https://magitaku.example/line/webhook',
      MAGINAVI_URL,
    ],
  );
});
