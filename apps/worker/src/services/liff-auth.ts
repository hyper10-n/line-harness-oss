// LIFF id_token verification.
// Mirrors the helper in routes/booking.ts but lives in services/ so that new
// route modules (e.g. events.ts) can import & share it. booking.ts keeps its
// own copy for now to avoid touching production-stable code in this PR.

import { getLineAccounts } from '@line-crm/db';

export interface VerifyEnv {
  LINE_LOGIN_CHANNEL_ID?: string;
  DB: D1Database;
}

/**
 * 検証の 3 値。
 *
 * `verifyCallerLineUserId` は「トークンが無効」も「LINE の verify API が落ちている」も
 * 同じ `null` に潰すため、決済のように**検証インフラの失敗と本人不一致を別の案内に
 * 写像したい**経路 (決済実装要件定義書 §6-3 ⓪) では区別できない。こちらを使う。
 *
 *   verified    … sub を取得できた
 *   unverified  … 候補チャネルすべてが 4xx (トークンが無効・失効・別チャネル発行)
 *   unavailable … 5xx / 429 / fetch 例外 = 検証できたかどうか自体が不明
 */
export type CallerVerification =
  | { status: 'verified'; lineUserId: string }
  | { status: 'unverified' }
  | { status: 'unavailable' };

export async function verifyCallerLineUserIdDetailed(
  authHeader: string | undefined,
  env: VerifyEnv,
): Promise<CallerVerification> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return { status: 'unverified' };
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) return { status: 'unverified' };

  const candidates: string[] = [];
  if (env.LINE_LOGIN_CHANNEL_ID) candidates.push(env.LINE_LOGIN_CHANNEL_ID);
  // DB 失敗は握り潰さず投げる (既存 verifyCallerLineUserId の挙動を変えない)。
  // 「検証不能」として扱いたい呼び出し側が例外を unavailable に写像する
  const dbAccounts = await getLineAccounts(env.DB);
  for (const a of dbAccounts) {
    const ch = (a as unknown as { login_channel_id?: string | null }).login_channel_id;
    if (ch && !candidates.includes(ch)) candidates.push(ch);
  }
  // 検証先が 1 つも無いのは設定不足であって「本人ではない」ではない
  if (candidates.length === 0) return { status: 'unavailable' };

  let sawUnavailable = false;
  for (const channelId of candidates) {
    let res: Response;
    try {
      res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
      });
    } catch {
      sawUnavailable = true;
      continue;
    }
    if (res.ok) {
      const verified = (await res.json()) as { sub?: string };
      if (verified.sub) return { status: 'verified', lineUserId: verified.sub };
      continue;
    }
    if (res.status >= 500 || res.status === 429) sawUnavailable = true;
  }
  return sawUnavailable ? { status: 'unavailable' } : { status: 'unverified' };
}

export async function verifyCallerLineUserId(
  authHeader: string | undefined,
  env: VerifyEnv,
): Promise<string | null> {
  const result = await verifyCallerLineUserIdDetailed(authHeader, env);
  return result.status === 'verified' ? result.lineUserId : null;
}
