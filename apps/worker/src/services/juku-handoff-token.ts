// =============================================================================
// 診断案内ハンドオフトークンの署名 (決済実装要件定義書 §10-3 / docs/50 §4-1)
//
// CRM が応募ごとに発行し、診断側 (school-fit-diagnosis) が共有秘密で検証する
// HS256 JWT。診断の入口はトークン必須 (docs/50 §4-2) なので、この署名が
// 応募〜受診の唯一の正規経路になる。
//
// 規律:
//   - `lineUserId` クレームは **応募の現在の紐づけ**から採る (呼び出し側の責務。
//     リクエスト入力を素通しすると訂正前の旧アカウントに権利が残る — §4-4)
//   - トークン値をログに出さない。失敗も「どの env が欠けているか」までに留める
//   - 個人情報 (氏名・表示名) をクレームに入れない (URL・アクセスログに残るため)
//   - iat/exp は **UTC epoch 秒** (JWT 標準)。DB の JST TEXT 時刻とは別系統 (§17)
// =============================================================================

export interface HandoffTokenEnv {
  /** JSON `{"<kid>":"<secret>"}`。kid 採番は CRM 側 */
  HANDOFF_SECRETS?: string;
  /** 署名に使う現行の kid。HANDOFF_SECRETS に実在しなければエラー (無言の代替鍵は使わない) */
  HANDOFF_SIGNING_KID?: string;
  /** 診断 LIFF。案内リンクの組み立てに使う (docs/51 §2) */
  DIAGNOSIS_LIFF_ID?: string;
}

export interface HandoffTokenInput {
  lineUserId: string;
  jukuApplicationId: string;
  cohort: string;
  /** テストの決定性のための注入。省略時は現在時刻 */
  now?: Date;
}

/** 有効期限は発行から 60 日 (応募期間と繰り上げ期間を覆う — docs/50 §4-1) */
export const HANDOFF_TOKEN_TTL_SECONDS = 60 * 24 * 60 * 60;

export const HANDOFF_TOKEN_ISSUER = 'line-harness-juku';
export const HANDOFF_TOKEN_AUDIENCE = 'school-fit-diagnosis';

export type HandoffTokenFailureCode =
  | 'signing_kid_not_configured'
  | 'signing_secrets_not_configured'
  | 'signing_secrets_invalid'
  | 'signing_secret_not_found'
  | 'liff_id_not_configured';

export type HandoffTokenResult =
  | { ok: true; token: string; url: string; expiresAt: number; kid: string }
  | { ok: false; code: HandoffTokenFailureCode };

export interface HandoffTokenClaims {
  iss: string;
  aud: string;
  v: 2;
  kind: 'juku';
  lineUserId: string;
  jukuApplicationId: string;
  cohort: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

/** kid → 秘密。値そのものは戻り値にも例外にも載せない */
function resolveSigningSecret(
  env: HandoffTokenEnv,
): { ok: true; kid: string; secret: string } | { ok: false; code: HandoffTokenFailureCode } {
  const kid = env.HANDOFF_SIGNING_KID?.trim();
  if (!kid) return { ok: false, code: 'signing_kid_not_configured' };
  if (!env.HANDOFF_SECRETS) return { ok: false, code: 'signing_secrets_not_configured' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(env.HANDOFF_SECRETS);
  } catch {
    return { ok: false, code: 'signing_secrets_invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'signing_secrets_invalid' };
  }

  const secret = (parsed as Record<string, unknown>)[kid];
  // 設定された kid に対応する鍵が無いのは設定事故。別の kid で署名すると診断側の
  // 検証が通ってしまい、鍵の取り違えが本番まで気づかれない
  if (typeof secret !== 'string' || !secret) {
    return { ok: false, code: 'signing_secret_not_found' };
  }
  return { ok: true, kid, secret };
}

async function signHs256(secret: string, signingInput: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
  return base64UrlEncode(new Uint8Array(signature));
}

/**
 * 案内リンクの組み立て。形は docs/51 §2 で確定
 * (`https://liff.line.me/{DIAGNOSIS_LIFF_ID}/apply?handoff=<JWT>`)。
 */
export function handoffApplyUrl(liffId: string, token: string): string {
  return `https://liff.line.me/${liffId}/apply?handoff=${encodeURIComponent(token)}`;
}

export async function issueJukuHandoffToken(
  env: HandoffTokenEnv,
  input: HandoffTokenInput,
): Promise<HandoffTokenResult> {
  const liffId = env.DIAGNOSIS_LIFF_ID?.trim();
  if (!liffId) return { ok: false, code: 'liff_id_not_configured' };

  const signing = resolveSigningSecret(env);
  if (!signing.ok) return signing;

  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const exp = iat + HANDOFF_TOKEN_TTL_SECONDS;

  const header = { alg: 'HS256', typ: 'JWT', kid: signing.kid };
  const claims: HandoffTokenClaims = {
    iss: HANDOFF_TOKEN_ISSUER,
    aud: HANDOFF_TOKEN_AUDIENCE,
    v: 2,
    kind: 'juku',
    lineUserId: input.lineUserId,
    jukuApplicationId: input.jukuApplicationId,
    cohort: input.cohort,
    iat,
    exp,
  };

  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = await signHs256(signing.secret, signingInput);
  const token = `${signingInput}.${signature}`;

  return { ok: true, token, url: handoffApplyUrl(liffId, token), expiresAt: exp, kid: signing.kid };
}
