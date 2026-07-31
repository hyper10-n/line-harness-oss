import { describe, it, expect, vi } from 'vitest';

// `/pay/:token` は index.ts の app に直接生えているので、worker の default export
// 越しに叩く (not-found.test.ts と同じ型紙)。
//
// 下のスタブは「index.ts の import グラフを解決するのに要る分」の写しでしかない。
// route モジュールが module load 時に呼ぶ db 関数を増やしたらここに足す —
// 一見無関係な失敗に見えるが、原因はほぼこのリストの不足。
vi.mock('@line-crm/db', () => ({
  getLineAccounts: vi.fn().mockResolvedValue([]),
  getTrafficPoolBySlug: vi.fn(),
  getTrafficPoolById: vi.fn(),
  getRandomPoolAccount: vi.fn(),
  getPoolAccounts: vi.fn(),
  getEntryRouteByRefCode: vi.fn(),
  getStaffByApiKey: vi.fn(),
  recoverStalledBroadcasts: vi.fn(),
  recoverStuckDeliveries: vi.fn(),
}));

const worker = (await import('./index.js')).default;

/**
 * DB バインディングは「触ったら落ちる」ものを渡す。`/pay/:token` は副作用ゼロの
 * 302 でなければならない (§6-3) ので、LINE の link preview が GET を先読みしても
 * Session 発行・open_count 加算が起きないことをこの env で構造的に検証する。
 */
function explodingDb(): D1Database {
  return new Proxy(
    {},
    {
      get() {
        throw new Error('/pay/:token must not touch the database');
      },
    },
  ) as D1Database;
}

function fetchPay(path: string, env: Record<string, unknown>) {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  return worker.fetch(
    new Request(`https://worker.example.com${path}`),
    { DB: explodingDb(), ...env } as never,
    ctx,
  );
}

describe('GET /pay/:token — 無副作用リダイレクト (§6-3)', () => {
  it('DB に触れず ?page=pay&token=…&liffId=… へ 302 すべき', async () => {
    const res = await fetchPay('/pay/tok-abc', { PAY_LIFF_ID: 'liff-juku' });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/?page=pay&token=tok-abc&liffId=liff-juku');
  });

  it('token をエスケープして載せるべき', async () => {
    const res = await fetchPay('/pay/a%2Fb%3Fc', { PAY_LIFF_ID: 'liff-juku' });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/?page=pay&token=a%2Fb%3Fc&liffId=liff-juku');
  });

  it('PAY_LIFF_ID 未設定なら旧 LIFF へ飛ばさず 503 で止まるべき', async () => {
    // 付与しないと detectLiffId() が塾とは別の旧 LIFF にフォールバックし、
    // ID トークンが別チャネルのものになって本人一致検証が全件失敗する
    const res = await fetchPay('/pay/tok-abc', {});

    expect(res.status).toBe(503);
  });
});
