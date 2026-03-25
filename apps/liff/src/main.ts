/**
 * LINE Harness LIFF — The single entry point
 *
 * This URL IS the friend-add URL. Every user enters through here.
 *
 * Flow:
 *   LIFF URL → LINE Login (auto in LINE app) → UUID issued
 *   → friendship check → not friend? show add button → friend added → Webhook → scenario enroll
 *   → already friend? → show completion
 *
 * Query params:
 *   ?ref=xxx     — attribution tracking (which LP/campaign)
 *   ?redirect=x  — redirect after linking (for wrapped URLs)
 *   ?page=book   — booking page (calendar slot picker)
 */

import { initBooking } from './booking.js';
import { initForm } from './form.js';

declare const liff: {
  init(config: { liffId: string }): Promise<void>;
  isLoggedIn(): boolean;
  login(opts?: { redirectUri?: string }): void;
  getProfile(): Promise<{ userId: string; displayName: string; pictureUrl?: string; statusMessage?: string }>;
  getIDToken(): string | null;
  getDecodedIDToken(): { sub: string; name?: string; email?: string; picture?: string } | null;
  getFriendship(): Promise<{ friendFlag: boolean }>;
  isInClient(): boolean;
  closeWindow(): void;
};

const LIFF_ID = import.meta.env?.VITE_LIFF_ID || '';
const API_URL = import.meta.env?.VITE_API_URL || 'http://localhost:8787';
const UUID_STORAGE_KEY = 'lh_uuid';
const LP_VISIT_POINT_ID = import.meta.env?.VITE_LP_VISIT_POINT_ID || '';
// LINE公式アカウントの友だち追加URL（LINE Developers Console → Messaging API → Bot basic ID）
const BOT_BASIC_ID = import.meta.env?.VITE_BOT_BASIC_ID || '';

function apiCall(path: string, options?: RequestInit): Promise<Response> {
  return fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });
}

function getPage(): string | null {
  const path = window.location.pathname.replace(/^\/+/, '');
  if (path === 'book') return 'book';
  const params = new URLSearchParams(window.location.search);
  return params.get('page');
}

function getRedirectUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get('redirect');
}

function getRef(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get('ref');
}

function getSavedUuid(): string | null {
  try {
    return localStorage.getItem(UUID_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveUuid(uuid: string): void {
  try {
    localStorage.setItem(UUID_STORAGE_KEY, uuid);
  } catch {
    // silent fail
  }
}

function escapeHtml(str: string): string {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ─── UI States ──────────────────────────────────────────

function showFriendAdd(profile: { displayName: string; pictureUrl?: string }) {
  const container = document.getElementById('app')!;
  const friendAddUrl = BOT_BASIC_ID
    ? `https://line.me/R/ti/p/${BOT_BASIC_ID}`
    : '#';

  container.innerHTML = `
    <div class="card">
      <div class="profile">
        ${profile.pictureUrl ? `<img src="${profile.pictureUrl}" alt="" />` : ''}
        <p class="name">${escapeHtml(profile.displayName)} さん</p>
      </div>
      <p class="message">まずは友だち追加をお願いします</p>
      <a href="${friendAddUrl}" class="add-friend-btn" id="addFriendBtn">
        友だち追加して始める
      </a>
      <p class="sub-message">追加後、この画面に戻ってきてください</p>
    </div>
  `;

  // 友だち追加後に戻ってきたら自動で再チェック
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible') {
      try {
        const { friendFlag } = await liff.getFriendship();
        if (friendFlag) {
          showCompletion(profile, false);
        }
      } catch {
        // ignore
      }
    }
  });
}

function showCompletion(profile: { displayName: string; pictureUrl?: string }, isRecovery: boolean) {
  const container = document.getElementById('app')!;
  const ref = getRef();
  container.innerHTML = `
    <div class="card">
      <div class="check-icon">${isRecovery ? '🔄' : '✓'}</div>
      <h2>${isRecovery ? 'おかえりなさい！' : '登録完了！'}</h2>
      <div class="profile">
        ${profile.pictureUrl ? `<img src="${profile.pictureUrl}" alt="" />` : ''}
        <p class="name">${escapeHtml(profile.displayName)} さん</p>
      </div>
      <p class="message">
        ${isRecovery
          ? '以前のアカウント情報を引き継ぎました。'
          : 'ありがとうございます！これからお役立ち情報をお届けします。'
        }
        <br>このページは閉じて大丈夫です。
      </p>
      ${ref ? `<p class="ref-badge">${escapeHtml(ref)}</p>` : ''}
    </div>
  `;

  // LINE内ブラウザなら3秒後に自動で閉じる
  if (liff.isInClient()) {
    setTimeout(() => {
      try { liff.closeWindow(); } catch { /* ignore */ }
    }, 3000);
  }
}

function showError(message: string) {
  const container = document.getElementById('app')!;
  container.innerHTML = `
    <div class="card">
      <h2>エラー</h2>
      <p class="error">${escapeHtml(message)}</p>
    </div>
  `;
}

// ─── Core Flow ──────────────────────────────────────────

function getTrackingParams(): Record<string, string> {
  const params = new URLSearchParams(window.location.search);
  const result: Record<string, string> = {};
  for (const key of ['ref', 'gclid', 'fbclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) {
    const val = params.get(key);
    if (val) result[key] = val;
  }
  return result;
}

async function linkAndAddFlow() {
  const redirectUrl = getRedirectUrl();
  const ref = getRef();
  const tracking = getTrackingParams();
  const hasTrackingParams = Object.keys(tracking).length > 0;

  try {
    const existingUuid = getSavedUuid();

    // Get profile, ID token, and friendship status in parallel
    const [profile, rawIdToken, friendship] = await Promise.all([
      liff.getProfile(),
      Promise.resolve(liff.getIDToken()),
      liff.getFriendship(),
    ]);

    // 1. UUID linking + attribution tracking
    // Use link-with-tracking when tracking params are present; otherwise use standard link
    const linkEndpoint = hasTrackingParams ? '/api/liff/link-with-tracking' : '/api/liff/link';
    const linkBody = hasTrackingParams
      ? {
          idToken: rawIdToken,
          lineUserId: profile.userId,
          displayName: profile.displayName,
          isFriend: friendship.friendFlag,
          ref: tracking.ref,
          gclid: tracking.gclid,
          fbclid: tracking.fbclid,
          utmSource: tracking.utm_source,
          utmMedium: tracking.utm_medium,
          utmCampaign: tracking.utm_campaign,
          utmContent: tracking.utm_content,
          utmTerm: tracking.utm_term,
        }
      : {
          idToken: rawIdToken,
          displayName: profile.displayName,
        };

    const linkPromise = apiCall(linkEndpoint, {
      method: 'POST',
      body: JSON.stringify(linkBody),
    }).then(async (res) => {
      if (res.ok) {
        const data = await res.json() as { success: boolean; data?: { userId?: string; friendId?: string } };
        if (data?.data?.userId) {
          saveUuid(data.data.userId);
        }
      }
      return res;
    }).catch(() => {
      // Silent fail — linking is best-effort
    });

    // 2. Redirect flow (for wrapped URLs — LP bridge)
    if (redirectUrl) {
      // Wait for link to complete (max 500ms)
      await Promise.race([linkPromise, new Promise((r) => setTimeout(r, 500))]);

      const url = new URL(redirectUrl);
      let friendId: string | null = null;

      // Get friend_id with timeout (800ms max to avoid blocking redirect)
      try {
        const profileRes = await Promise.race([
          apiCall('/api/liff/profile', {
            method: 'POST',
            body: JSON.stringify({ lineUserId: profile.userId }),
          }),
          new Promise<Response>((_, reject) => setTimeout(() => reject(new Error('timeout')), 800)),
        ]);
        if (profileRes.ok) {
          const data = await profileRes.json() as { success: boolean; data?: { id?: string; isFollowing?: boolean } };
          // Only attach fid for following users
          if (data?.data?.id && data?.data?.isFollowing) {
            friendId = data.data.id;
            url.searchParams.set('fid', friendId);
          }
        }
      } catch { /* timeout or error — redirect without fid */ }

      // Record lp_visit via sendBeacon (survives page navigation)
      if (friendId && LP_VISIT_POINT_ID) {
        const payload = JSON.stringify({
          conversionPointId: LP_VISIT_POINT_ID,
          friendId,
        });
        if (navigator.sendBeacon) {
          navigator.sendBeacon(
            `${API_URL}/api/conversions/public-track`,
            new Blob([payload], { type: 'application/json' }),
          );
        } else {
          fetch(`${API_URL}/api/conversions/public-track`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
          }).catch(() => {});
        }
      }

      window.location.href = url.toString();
      return;
    }

    // 3. Wait for linking to complete
    await linkPromise;

    // 4. Friendship check — the key decision point
    if (!friendship.friendFlag) {
      showFriendAdd(profile);
    } else {
      showCompletion(profile, !!existingUuid);
    }

  } catch (err) {
    if (redirectUrl) {
      window.location.href = redirectUrl;
    } else {
      showError(err instanceof Error ? err.message : 'エラーが発生しました');
    }
  }
}

// ─── Entry Point ────────────────────────────────────────

async function main() {
  try {
    await liff.init({ liffId: LIFF_ID });

    if (!liff.isLoggedIn()) {
      liff.login({ redirectUri: window.location.href });
      return;
    }

    const page = getPage();
    if (page === 'book') {
      await initBooking();
    } else if (page === 'form') {
      const params = new URLSearchParams(window.location.search);
      const formId = params.get('id');
      await initForm(formId);
    } else {
      await linkAndAddFlow();
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : 'LIFF初期化エラー');
  }
}

main();
