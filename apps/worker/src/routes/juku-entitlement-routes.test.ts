import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// =============================================================================
// 受講資格まわり (§10) のルート検証:
//   - entitlement の 2 世代 Bearer・判定行列 (basis × status × 照合条件 × revoked)
//   - 取り込み済み externalId は archived / 紐づけなしでも basis=result を保ち、
//     application 基準の暫定判定へ落ちないこと (docs/50 §5-3 の越境防止)
//   - 監査ログにトークン値と lineUserId 生値が出ないこと
//   - 資格喪失の裁定 (confirmed 経験ガード・理由必須・二重裁定・CAS 競合)
//   - ハンドオフリンク発行 (未紐づけ拒否・lineUserId は応募の現在値)
// =============================================================================

const TOKEN_CURRENT = 'entitlement-token-current';
const TOKEN_PREVIOUS = 'entitlement-token-previous';

interface ApplicationStub {
  id: string;
  cohort: string;
  friend_id: string | null;
  status: string;
  rev: string;
  entitlement_revoked_at: string | null;
  entitlement_revoked_reason: string | null;
}

interface DiagnosisStub {
  id: string;
  external_id: string;
  application_id: string | null;
  archived: number;
}

/** docs/50 §5-3 の応答契約 (success/data で包まない生の形) */
interface EntitlementBody {
  status: 'none' | 'confirmed' | 'revoked';
  basis: 'result' | 'application';
  cohort: string | null;
  jukuApplicationId: string | null;
}

interface AdminBody {
  success: boolean;
  error?: string;
  code?: string;
  /** 裁定とハンドオフ発行の応答をまとめて扱う (テストは実在する項目だけ見る) */
  data?: {
    id: string;
    rev: string | null;
    entitlementRevokedAt: string | null;
    entitlementRevokedReason: string | null;
    url: string;
    kid: string;
    expiresAt: number;
  };
}

const jsonOf = async <T>(res: Response): Promise<T> => (await res.json()) as T;

function application(overrides: Partial<ApplicationStub> = {}): ApplicationStub {
  return {
    id: 'app-1',
    cohort: '202610',
    friend_id: 'friend-1',
    status: 'confirmed',
    rev: 'rev-1',
    entitlement_revoked_at: null,
    entitlement_revoked_reason: null,
    ...overrides,
  };
}

const state = {
  applications: new Map<string, ApplicationStub>(),
  friends: new Map<string, { id: string; line_user_id: string | null }>(),
  diagnosis: new Map<string, DiagnosisStub>(),
  /** reachedStatusesOf が読む juku_activity_log の遷移先 */
  activityLog: [] as string[],
  adjudicateResult: { applied: true },
  adjudicateCalls: [] as Array<Record<string, unknown>>,
};

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    jstNow: () => '2026-08-20T10:00:00.000+09:00',
    getJukuApplicationById: vi.fn(async (_db: unknown, id: string) =>
      state.applications.get(id) ?? null,
    ),
    getFriendById: vi.fn(async (_db: unknown, id: string) => state.friends.get(id) ?? null),
    getJukuDiagnosisByExternalId: vi.fn(async (_db: unknown, externalId: string) =>
      state.diagnosis.get(externalId) ?? null,
    ),
    adjudicateJukuEntitlement: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.adjudicateCalls.push(input);
      if (state.adjudicateResult.applied) {
        const app = state.applications.get(input.applicationId as string);
        if (app) {
          const revoking = input.action === 'revoke';
          app.entitlement_revoked_at = revoking ? '2026-08-20T10:00:00.000+09:00' : null;
          app.entitlement_revoked_reason = revoking ? (input.reason as string) : null;
          app.rev = 'rev-2';
        }
      }
      return state.adjudicateResult;
    }),
  };
});

const { juku } = await import('./juku.js');

const dbStub = {
  prepare: (sql: string) => ({
    bind: (..._params: unknown[]) => ({
      first: async () => null,
      all: async () => {
        if (sql.includes('juku_activity_log')) {
          return {
            results: state.activityLog.map((to) => ({ detail: JSON.stringify({ to }) })),
          };
        }
        return { results: [] };
      },
      run: async () => ({ meta: { changes: 1 } }),
    }),
  }),
} as unknown as D1Database;

function envWith(overrides: Partial<Env['Bindings']> = {}): Env['Bindings'] {
  return {
    DB: dbStub,
    API_KEY: 'env-key',
    ENTITLEMENT_TOKEN_CURRENT: TOKEN_CURRENT,
    ENTITLEMENT_TOKEN_PREVIOUS: TOKEN_PREVIOUS,
    HANDOFF_SECRETS: JSON.stringify({ v1: 'handoff-secret' }),
    HANDOFF_SIGNING_KID: 'v1',
    DIAGNOSIS_LIFF_ID: '2000000000-abcdefgh',
    ...overrides,
  } as Env['Bindings'];
}

/** entitlement は auth ミドルウェアを素通りする公開経路 — staff を載せない */
function publicApp() {
  const a = new Hono<Env>();
  a.route('/', juku);
  return a;
}

function adminApp(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: '横山', role });
    await next();
  });
  a.route('/', juku);
  return a;
}

function entitlementRequest(
  query: Record<string, string>,
  options: { token?: string | null; env?: Partial<Env['Bindings']> } = {},
) {
  const search = new URLSearchParams(query).toString();
  const token = options.token === undefined ? TOKEN_CURRENT : options.token;
  return publicApp().request(
    `/api/juku/entitlement?${search}`,
    { headers: token === null ? {} : { Authorization: `Bearer ${token}` } },
    envWith(options.env),
  );
}

const post = (
  path: string,
  body: unknown,
  role: 'owner' | 'admin' | 'staff' = 'owner',
  env: Partial<Env['Bindings']> = {},
) =>
  adminApp(role).request(
    path,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
    envWith(env),
  );

const QUERY = { externalId: 'ext-1', jukuApplicationId: 'app-1', lineUserId: 'U1' };

beforeEach(() => {
  state.applications = new Map([['app-1', application()]]);
  state.friends = new Map([['friend-1', { id: 'friend-1', line_user_id: 'U1' }]]);
  state.diagnosis = new Map([
    ['ext-1', { id: 'diag-1', external_id: 'ext-1', application_id: 'app-1', archived: 0 }],
  ]);
  state.activityLog = ['confirmed'];
  state.adjudicateResult = { applied: true };
  state.adjudicateCalls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── 認証 (2 世代 Bearer) ────────────────────────────────────────────────────

describe('GET /api/juku/entitlement — 認証', () => {
  test('current 世代のトークンで通る', async () => {
    const res = await entitlementRequest(QUERY);
    expect(res.status).toBe(200);
  });

  test('previous 世代のトークンでも通る (無停止ローテーション)', async () => {
    const res = await entitlementRequest(QUERY, { token: TOKEN_PREVIOUS });
    expect(res.status).toBe(200);
  });

  test.each([
    ['Authorization なし', null],
    ['別のトークン', 'wrong-token'],
    ['空の Bearer', ''],
    ['前方一致するだけのトークン', TOKEN_CURRENT.slice(0, 10)],
  ])('%s は 401', async (_label, token) => {
    const res = await entitlementRequest(QUERY, { token });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  test('PREVIOUS 未設定のとき空文字の Bearer を一致させない', async () => {
    const res = await entitlementRequest(QUERY, {
      token: '',
      env: { ENTITLEMENT_TOKEN_PREVIOUS: undefined },
    });
    expect(res.status).toBe(401);
  });

  test('CURRENT・PREVIOUS とも未設定なら何を出しても 401', async () => {
    const res = await entitlementRequest(QUERY, {
      token: TOKEN_CURRENT,
      env: { ENTITLEMENT_TOKEN_CURRENT: undefined, ENTITLEMENT_TOKEN_PREVIOUS: undefined },
    });
    expect(res.status).toBe(401);
  });

  test('応答は no-store (古い応答で層を決めさせない — docs/50 §6 の鮮度要件)', async () => {
    const ok = await entitlementRequest(QUERY);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');
    const unauthorized = await entitlementRequest(QUERY, { token: null });
    expect(unauthorized.headers.get('Cache-Control')).toBe('no-store');
  });
});

// ─── 判定行列 ────────────────────────────────────────────────────────────────

describe('GET /api/juku/entitlement — 判定', () => {
  test('取り込み済み結果 + confirmed 経験 + 本人一致 → confirmed / basis=result', async () => {
    const res = await entitlementRequest(QUERY);
    expect(await res.json()).toEqual({
      status: 'confirmed',
      basis: 'result',
      cohort: '202610',
      jukuApplicationId: 'app-1',
    });
  });

  test('entitlement_revoked_at が立っていれば revoked', async () => {
    state.applications.set(
      'app-1',
      application({ entitlement_revoked_at: '2026-08-20T09:00:00.000+09:00' }),
    );
    const res = await entitlementRequest(QUERY);
    expect((await jsonOf<EntitlementBody>(res)).status).toBe('revoked');
  });

  test('確定後に辞退しても confirmed を維持する (裁定前に自動失効させない)', async () => {
    state.applications.set('app-1', application({ status: 'withdrawn' }));
    state.activityLog = ['accepted', 'confirmed', 'withdrawn'];
    const res = await entitlementRequest(QUERY);
    expect((await jsonOf<EntitlementBody>(res)).status).toBe('confirmed');
  });

  test('confirmed の経験が無ければ none', async () => {
    state.applications.set('app-1', application({ status: 'accepted' }));
    state.activityLog = ['accepted'];
    const res = await entitlementRequest(QUERY);
    expect(await res.json()).toEqual({
      status: 'none',
      basis: 'result',
      cohort: null,
      jukuApplicationId: null,
    });
  });

  test('lineUserId が応募の現在の紐づけと違えば none (越境防止)', async () => {
    const res = await entitlementRequest({ ...QUERY, lineUserId: 'U-other' });
    expect(await res.json()).toEqual({
      status: 'none',
      basis: 'result',
      cohort: null,
      jukuApplicationId: null,
    });
  });

  test('friend 未紐づけの応募は none', async () => {
    state.applications.set('app-1', application({ friend_id: null }));
    const res = await entitlementRequest(QUERY);
    expect((await jsonOf<EntitlementBody>(res)).status).toBe('none');
  });

  test('archived の結果は none。application 基準の暫定判定に落ちない', async () => {
    state.diagnosis.set('ext-1', {
      id: 'diag-1',
      external_id: 'ext-1',
      application_id: 'app-1',
      archived: 1,
    });
    const res = await entitlementRequest(QUERY);
    // basis=application へ落ちると、処分済みの結果が応募の権利で救済されてしまう
    expect(await res.json()).toEqual({
      status: 'none',
      basis: 'result',
      cohort: null,
      jukuApplicationId: null,
    });
  });

  test('紐づけ解除済み (application_id NULL) の結果も basis=result のまま none', async () => {
    state.diagnosis.set('ext-1', {
      id: 'diag-1',
      external_id: 'ext-1',
      application_id: null,
      archived: 0,
    });
    const res = await entitlementRequest(QUERY);
    expect(await res.json()).toEqual({
      status: 'none',
      basis: 'result',
      cohort: null,
      jukuApplicationId: null,
    });
  });

  test('未取り込みの externalId は応募で暫定判定する (basis=application)', async () => {
    state.diagnosis.clear();
    const res = await entitlementRequest(QUERY);
    expect(await res.json()).toEqual({
      status: 'confirmed',
      basis: 'application',
      cohort: '202610',
      jukuApplicationId: 'app-1',
    });
  });

  test('未取り込みで応募も未知なら none (存在を漏らさない)', async () => {
    state.diagnosis.clear();
    const res = await entitlementRequest({ ...QUERY, jukuApplicationId: 'app-unknown' });
    expect(await res.json()).toEqual({
      status: 'none',
      basis: 'application',
      cohort: null,
      jukuApplicationId: null,
    });
  });

  test('取り込み済み結果が別の応募に紐づいていればそちらで判定する', async () => {
    state.applications.set('app-2', application({ id: 'app-2', cohort: '202704' }));
    state.diagnosis.set('ext-1', {
      id: 'diag-1',
      external_id: 'ext-1',
      application_id: 'app-2',
      archived: 0,
    });
    const res = await entitlementRequest(QUERY);
    expect(await res.json()).toEqual({
      status: 'confirmed',
      basis: 'result',
      cohort: '202704',
      jukuApplicationId: 'app-2',
    });
  });

  test('lineUserId 欠落は 400 (契約違反を「開かない」症状に化けさせない)', async () => {
    const res = await entitlementRequest({ externalId: 'ext-1', jukuApplicationId: 'app-1' });
    expect(res.status).toBe(400);
  });

  test('externalId も jukuApplicationId も無ければ 400', async () => {
    const res = await entitlementRequest({ lineUserId: 'U1' });
    expect(res.status).toBe(400);
  });
});

// ─── アクセス監査 ────────────────────────────────────────────────────────────

describe('GET /api/juku/entitlement — 監査ログ', () => {
  function entitlementLogs(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
    return spy.mock.calls
      .map(([line]) => (typeof line === 'string' ? line : ''))
      .filter((line) => line.includes('juku.entitlement'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  test('照会と判定結果・トークン世代を記録する', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await entitlementRequest(QUERY, { token: TOKEN_PREVIOUS });

    const [log] = entitlementLogs(spy);
    expect(log).toMatchObject({
      event: 'juku.entitlement',
      tokenGeneration: 'previous',
      externalId: 'ext-1',
      jukuApplicationId: 'app-1',
      basis: 'result',
      status: 'confirmed',
      lineUserIdMatched: true,
    });
    expect(log!.at).toBeTruthy();
  });

  test('トークン値と lineUserId 生値は書かない (lineUserId は照合結果の bool のみ)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await entitlementRequest(QUERY);

    const [log] = entitlementLogs(spy);
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain(TOKEN_CURRENT);
    expect(serialized).not.toContain('U1');
    expect(log).not.toHaveProperty('lineUserId');
  });

  test('不一致でも照合結果の bool は残る (誤紐づけの検知材料)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await entitlementRequest({ ...QUERY, lineUserId: 'U-other' });

    expect(entitlementLogs(spy)[0]).toMatchObject({
      lineUserIdMatched: false,
      status: 'none',
    });
  });

  test('判定基準の応募が無い場合は照合結果を null にする (不一致と区別する)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    state.diagnosis.set('ext-1', {
      id: 'diag-1',
      external_id: 'ext-1',
      application_id: null,
      archived: 0,
    });
    await entitlementRequest(QUERY);

    expect(entitlementLogs(spy)[0]!.lineUserIdMatched).toBeNull();
  });

  test('401 も監査に残す (トークン値は書かない)', async () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await entitlementRequest(QUERY, { token: 'wrong-token' });

    const line = String(spy.mock.calls[0]?.[0] ?? '');
    expect(JSON.parse(line)).toMatchObject({
      event: 'juku.entitlement.unauthorized',
      hasAuthorizationHeader: true,
    });
    expect(line).not.toContain('wrong-token');
  });
});

// ─── 資格喪失の裁定 (§10-2) ──────────────────────────────────────────────────

describe('POST /api/juku/applications/:id/entitlement-revoke|restore', () => {
  const body = { reason: '全額返金のため', expectedRev: 'rev-1' };

  test('★ staff は 403', async () => {
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', body, 'staff');
    expect(res.status).toBe(403);
  });

  test('revoke が列と台帳に反映される', async () => {
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', body);
    expect(res.status).toBe(200);
    expect((await jsonOf<AdminBody>(res)).data).toMatchObject({
      id: 'app-1',
      rev: 'rev-2',
      entitlementRevokedAt: '2026-08-20T10:00:00.000+09:00',
      entitlementRevokedReason: '全額返金のため',
    });
    expect(state.adjudicateCalls[0]).toMatchObject({
      applicationId: 'app-1',
      action: 'revoke',
      reason: '全額返金のため',
      expectedRev: 'rev-1',
      actor: { actorStaffId: 'staff-1', actorName: '横山' },
    });
  });

  test('revoke 後に entitlement が revoked へ変わる', async () => {
    await post('/api/juku/applications/app-1/entitlement-revoke', body);
    const res = await entitlementRequest(QUERY);
    expect((await jsonOf<EntitlementBody>(res)).status).toBe('revoked');
  });

  test('restore で資格が戻る', async () => {
    await post('/api/juku/applications/app-1/entitlement-revoke', body);
    const res = await post('/api/juku/applications/app-1/entitlement-restore', {
      reason: '返金の取り消し',
      expectedRev: 'rev-2',
    });
    expect(res.status).toBe(200);
    expect((await jsonOf<AdminBody>(res)).data!.entitlementRevokedAt).toBeNull();
    const after = await entitlementRequest(QUERY);
    expect((await jsonOf<EntitlementBody>(after)).status).toBe('confirmed');
  });

  test('理由なしは 400', async () => {
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', {
      reason: '   ',
      expectedRev: 'rev-1',
    });
    expect(res.status).toBe(400);
    expect(state.adjudicateCalls).toHaveLength(0);
  });

  test('expectedRev なしは 400', async () => {
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', {
      reason: '返金',
    });
    expect(res.status).toBe(400);
    expect(state.adjudicateCalls).toHaveLength(0);
  });

  test('activity_log が失われても restore は閉じない (回復不能を作らない)', async () => {
    await post('/api/juku/applications/app-1/entitlement-revoke', body);
    // 確定 → 辞退の履歴が失われ、現在状態からは confirmed 経験を導出できない状態
    state.applications.get('app-1')!.status = 'withdrawn';
    state.activityLog = [];

    const res = await post('/api/juku/applications/app-1/entitlement-restore', {
      reason: '裁定の取り消し',
      expectedRev: 'rev-2',
    });
    expect(res.status).toBe(200);
    expect((await jsonOf<AdminBody>(res)).data!.entitlementRevokedAt).toBeNull();
  });

  test('confirmed の経験が無い応募には裁定を記録できない', async () => {
    state.applications.set('app-1', application({ status: 'accepted' }));
    state.activityLog = ['accepted'];
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', body);
    expect(res.status).toBe(400);
    expect((await jsonOf<AdminBody>(res)).code).toBe('not_confirmed');
    expect(state.adjudicateCalls).toHaveLength(0);
  });

  test('二重 revoke は 409 (最初の裁定時刻と理由を上書きしない)', async () => {
    await post('/api/juku/applications/app-1/entitlement-revoke', body);
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', {
      reason: '別の理由',
      expectedRev: 'rev-2',
    });
    expect(res.status).toBe(409);
    expect((await jsonOf<AdminBody>(res)).code).toBe('already_revoked');
  });

  test('裁定の無い応募への restore は 409', async () => {
    const res = await post('/api/juku/applications/app-1/entitlement-restore', body);
    expect(res.status).toBe(409);
    expect((await jsonOf<AdminBody>(res)).code).toBe('not_revoked');
  });

  test('rev 競合は 409', async () => {
    state.adjudicateResult = { applied: false };
    const res = await post('/api/juku/applications/app-1/entitlement-revoke', {
      reason: '返金',
      expectedRev: 'stale-rev',
    });
    expect(res.status).toBe(409);
    expect((await jsonOf<AdminBody>(res)).code).toBe('conflict');
  });

  test('存在しない応募は 404', async () => {
    const res = await post('/api/juku/applications/app-unknown/entitlement-revoke', body);
    expect(res.status).toBe(404);
  });
});

// ─── ハンドオフリンクの発行 (§10-3) ──────────────────────────────────────────

describe('POST /api/juku/applications/:id/handoff-link', () => {
  test('★ staff は 403', async () => {
    const res = await post('/api/juku/applications/app-1/handoff-link', {}, 'staff');
    expect(res.status).toBe(403);
  });

  test('診断 LIFF の案内 URL を返す', async () => {
    const res = await post('/api/juku/applications/app-1/handoff-link', {});
    expect(res.status).toBe(200);
    const data = (await jsonOf<AdminBody>(res)).data!;
    expect(data.url).toMatch(
      /^https:\/\/liff\.line\.me\/2000000000-abcdefgh\/apply\?handoff=[\w-]+\.[\w-]+\.[\w-]+$/,
    );
    expect(data.kid).toBe('v1');
  });

  test('lineUserId クレームは応募の現在の紐づけから採る', async () => {
    state.friends.set('friend-1', { id: 'friend-1', line_user_id: 'U-current' });
    const res = await post('/api/juku/applications/app-1/handoff-link', {
      lineUserId: 'U-attacker',
    });
    const data = (await jsonOf<AdminBody>(res)).data!;
    const claims = JSON.parse(
      atob(new URL(data.url).searchParams.get('handoff')!.split('.')[1]!),
    );
    expect(claims.lineUserId).toBe('U-current');
    expect(claims.jukuApplicationId).toBe('app-1');
    expect(claims.cohort).toBe('202610');
  });

  test('友だち未紐づけの応募には発行しない (docs/50 C3)', async () => {
    state.applications.set('app-1', application({ friend_id: null }));
    const res = await post('/api/juku/applications/app-1/handoff-link', {});
    expect(res.status).toBe(400);
    expect((await jsonOf<AdminBody>(res)).code).toBe('friend_required');
  });

  test('friend 行はあるが line_user_id が無ければ発行しない', async () => {
    state.friends.set('friend-1', { id: 'friend-1', line_user_id: null });
    const res = await post('/api/juku/applications/app-1/handoff-link', {});
    expect(res.status).toBe(400);
  });

  test('署名鍵が未設定なら 503 (勝手に代替鍵で署名しない)', async () => {
    const res = await post('/api/juku/applications/app-1/handoff-link', {}, 'owner', {
      HANDOFF_SECRETS: undefined,
    });
    expect(res.status).toBe(503);
    expect((await jsonOf<AdminBody>(res)).code).toBe('signing_secrets_not_configured');
  });

  test('存在しない応募は 404', async () => {
    const res = await post('/api/juku/applications/app-unknown/handoff-link', {});
    expect(res.status).toBe(404);
  });

  test('トークン値をログに出さない', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await post('/api/juku/applications/app-1/handoff-link', {});
    const data = (await jsonOf<AdminBody>(res)).data!;
    const token = new URL(data.url).searchParams.get('handoff')!;

    for (const [line] of spy.mock.calls) {
      expect(String(line)).not.toContain(token);
    }
  });
});
