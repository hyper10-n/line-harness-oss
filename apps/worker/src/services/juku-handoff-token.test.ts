import { describe, expect, test } from 'vitest';
import {
  HANDOFF_TOKEN_TTL_SECONDS,
  handoffApplyUrl,
  issueJukuHandoffToken,
  type HandoffTokenEnv,
} from './juku-handoff-token.js';

// =============================================================================
// 診断案内ハンドオフ JWT (§10-3 / docs/50 §4-1)。
//
// 検証は「診断側が持つのと同じ材料 (共有秘密) だけで通ること」を、署名関数とは
// 別経路 (crypto.subtle.verify) で確かめる — 自分の sign を自分の verify で
// 突き合わせても相互運用性の証明にならない。
// =============================================================================

const NOW = new Date('2026-08-19T10:00:00.000Z');
const SECRET_V1 = 'secret-for-kid-v1';
const SECRET_V2 = 'secret-for-kid-v2';

function env(overrides: Partial<HandoffTokenEnv> = {}): HandoffTokenEnv {
  return {
    HANDOFF_SECRETS: JSON.stringify({ v1: SECRET_V1, v2: SECRET_V2 }),
    HANDOFF_SIGNING_KID: 'v2',
    DIAGNOSIS_LIFF_ID: '2000000000-abcdefgh',
    ...overrides,
  };
}

const INPUT = {
  lineUserId: 'U1234567890',
  jukuApplicationId: 'app-1',
  cohort: '202610',
  now: NOW,
};

function decodeSegment(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

/** 診断側の検証と同じ手順: kid で鍵を選び、signingInput の HMAC を照合する */
async function verifyWithSecret(token: string, secret: string): Promise<boolean> {
  const [header, claims, signature] = token.split('.');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const raw = atob(signature!.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
  return crypto.subtle.verify(
    'HMAC',
    key,
    bytes,
    new TextEncoder().encode(`${header}.${claims}`),
  );
}

describe('issueJukuHandoffToken', () => {
  test('docs/50 §4-1 のクレーム一式を載せ、kid はヘッダに出る', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;

    const [header, claims] = issued.token.split('.');
    expect(decodeSegment(header!)).toEqual({ alg: 'HS256', typ: 'JWT', kid: 'v2' });
    expect(decodeSegment(claims!)).toEqual({
      iss: 'line-harness-juku',
      aud: 'school-fit-diagnosis',
      v: 2,
      kind: 'juku',
      lineUserId: 'U1234567890',
      jukuApplicationId: 'app-1',
      cohort: '202610',
      iat: Math.floor(NOW.getTime() / 1000),
      exp: Math.floor(NOW.getTime() / 1000) + HANDOFF_TOKEN_TTL_SECONDS,
    });
  });

  test('氏名・表示名はクレームに含まれない (URL とアクセスログに残るため)', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    if (!issued.ok) throw new Error('expected ok');
    const claims = decodeSegment(issued.token.split('.')[1]!);
    expect(Object.keys(claims).sort()).toEqual(
      ['aud', 'cohort', 'exp', 'iat', 'iss', 'jukuApplicationId', 'kind', 'lineUserId', 'v'].sort(),
    );
  });

  test('有効期限は発行から 60 日ちょうど', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    if (!issued.ok) throw new Error('expected ok');
    const claims = decodeSegment(issued.token.split('.')[1]!) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(60 * 24 * 60 * 60);
    expect(issued.expiresAt).toBe(claims.exp);
  });

  test('署名は kid が指す秘密でだけ検証できる (別 kid の秘密では通らない)', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    if (!issued.ok) throw new Error('expected ok');

    await expect(verifyWithSecret(issued.token, SECRET_V2)).resolves.toBe(true);
    await expect(verifyWithSecret(issued.token, SECRET_V1)).resolves.toBe(false);
  });

  test('kid を切り替えると署名鍵も切り替わる (ローテーション)', async () => {
    const issued = await issueJukuHandoffToken(env({ HANDOFF_SIGNING_KID: 'v1' }), INPUT);
    if (!issued.ok) throw new Error('expected ok');

    expect(decodeSegment(issued.token.split('.')[0]!).kid).toBe('v1');
    await expect(verifyWithSecret(issued.token, SECRET_V1)).resolves.toBe(true);
  });

  test('改ざんしたクレームは検証に落ちる', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    if (!issued.ok) throw new Error('expected ok');

    const [header, , signature] = issued.token.split('.');
    const forgedClaims = btoa(JSON.stringify({ ...INPUT, jukuApplicationId: 'app-2' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const forged = `${header}.${forgedClaims}.${signature}`;
    await expect(verifyWithSecret(forged, SECRET_V2)).resolves.toBe(false);
  });

  test('案内リンクは docs/51 §2 の形 (LIFF の /apply?handoff=)', async () => {
    const issued = await issueJukuHandoffToken(env(), INPUT);
    if (!issued.ok) throw new Error('expected ok');

    expect(issued.url).toBe(
      `https://liff.line.me/2000000000-abcdefgh/apply?handoff=${issued.token}`,
    );
    // JWT は base64url なので URL エンコードで形が変わらないこと自体も契約
    expect(handoffApplyUrl('L1', issued.token)).toContain(issued.token);
  });

  test.each([
    ['HANDOFF_SIGNING_KID 未設定', { HANDOFF_SIGNING_KID: undefined }, 'signing_kid_not_configured'],
    ['HANDOFF_SECRETS 未設定', { HANDOFF_SECRETS: undefined }, 'signing_secrets_not_configured'],
    ['HANDOFF_SECRETS が JSON でない', { HANDOFF_SECRETS: 'not-json' }, 'signing_secrets_invalid'],
    ['HANDOFF_SECRETS が配列', { HANDOFF_SECRETS: '["a"]' }, 'signing_secrets_invalid'],
    ['DIAGNOSIS_LIFF_ID 未設定', { DIAGNOSIS_LIFF_ID: undefined }, 'liff_id_not_configured'],
  ])('%s は発行せずエラーコードを返す', async (_label, overrides, code) => {
    const issued = await issueJukuHandoffToken(env(overrides as Partial<HandoffTokenEnv>), INPUT);
    expect(issued).toEqual({ ok: false, code });
  });

  test('設定された kid に秘密が無ければ別の鍵で代替署名しない', async () => {
    const issued = await issueJukuHandoffToken(
      env({ HANDOFF_SIGNING_KID: 'v9', HANDOFF_SECRETS: JSON.stringify({ v1: SECRET_V1 }) }),
      INPUT,
    );
    // 取り違えた鍵で署名すると診断側の検証が通ってしまい、設定事故が本番まで残る
    expect(issued).toEqual({ ok: false, code: 'signing_secret_not_found' });
  });
});
