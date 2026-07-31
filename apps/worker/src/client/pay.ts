/**
 * `/pay` LIFF ページ (決済実装要件定義書 §6-3)。
 *
 * `main.ts` の `?page=pay` ディスパッチから呼ばれる。liff.init / login は
 * main.ts が既に済ませているので、ここでやるのは:
 *   1. success_url / cancel_url からの帰着 (`done=1` / `canceled=1`) の表示分岐
 *   2. token を持って POST /api/pay/session (ID トークンは Authorization ヘッダ)
 *   3. 応答が redirect なら Stripe へ遷移、message なら案内文を表示
 */

import { escapeHtml } from './form-text.js';

declare const liff: {
  getIDToken(): string | null;
};

function getApp(): HTMLElement {
  return document.getElementById('app')!;
}

/** liff.getIDToken() は LIFF 外・初期化前に throw することがある */
function safeIdToken(): string | null {
  try {
    return liff.getIDToken();
  } catch {
    return null;
  }
}

function authHeaders(): Record<string, string> {
  const token = safeIdToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function renderMessage(kind: 'loading' | 'success' | 'error' | 'info', text: string): void {
  if (kind === 'loading') {
    getApp().innerHTML = `
      <div class="card">
        <div class="loading-spinner"></div>
        <p class="message">${escapeHtml(text)}</p>
      </div>`;
    return;
  }
  if (kind === 'success') {
    getApp().innerHTML = `
      <div class="success-card">
        <div class="success-icon">✓</div>
        <h2>お支払いありがとうございました</h2>
        <p class="success-message">${escapeHtml(text)}</p>
      </div>`;
    return;
  }
  const cssClass = kind === 'error' ? 'error' : 'message';
  getApp().innerHTML = `
    <div class="card">
      <p class="${cssClass}">${escapeHtml(text)}</p>
    </div>`;
}

interface PaySessionResponse {
  success: boolean;
  data?: { redirect?: string; message?: string };
  error?: string;
}

export async function initPay(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');

  // success_url / cancel_url からの帰着 (判断 #5)。この画面には Session を
  // 再発行させず、案内だけ表示する
  if (params.get('done') === '1') {
    renderMessage(
      'success',
      '受講料のお支払いが完了しました。詳しいご案内は LINE のメッセージをご確認ください。',
    );
    return;
  }
  if (params.get('canceled') === '1') {
    renderMessage(
      'info',
      'お支払いを中断しました。もう一度お手続きいただくには、届いたリンクを開き直してください。',
    );
    return;
  }

  if (!token) {
    renderMessage('error', 'お支払いリンクが正しくありません。届いたリンクからもう一度お試しください。');
    return;
  }

  renderMessage('loading', '確認しています...');

  try {
    const res = await fetch('/api/pay/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ token }),
    });
    const json = (await res.json()) as PaySessionResponse;

    if (!json.success) {
      renderMessage('error', '確認中にエラーが発生しました。時間をおいて再度お試しください。');
      return;
    }
    if (json.data?.redirect) {
      window.location.href = json.data.redirect;
      return;
    }
    renderMessage('info', json.data?.message ?? 'お手続きを進められませんでした。');
  } catch {
    renderMessage('error', '通信エラーが発生しました。電波の良い場所で再度お試しください。');
  }
}
