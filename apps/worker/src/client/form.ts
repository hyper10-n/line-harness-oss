/**
 * LIFF Form Page — Dynamic form renderer for LINE surveys / questionnaires
 *
 * Flow:
 * 1. Fetch form definition from API using form ID from query params
 * 2. Render form fields dynamically (text, email, select, radio, etc.)
 * 3. On submit: POST to /api/forms/:id/submit with user's lineUserId
 * 4. Show success message (auto-close in LINE app)
 *
 * URL format: https://liff.line.me/{LIFF_ID}?page=form&id={FORM_ID}
 */

import { validateJukuField, validateJukuCrossFields } from '../services/juku-validation.js';
import { escapeHtml, renderDescriptionHtml } from './form-text.js';
import { DRAFT_SAVED_AT_KEY, buildDraftClearBody, readDraftAnswers } from './form-draft.js';

declare const liff: {
  init(config: { liffId: string }): Promise<void>;
  isLoggedIn(): boolean;
  login(opts?: { redirectUri?: string }): void;
  getProfile(): Promise<{ userId: string; displayName: string; pictureUrl?: string }>;
  getIDToken(): string | null;
  isInClient(): boolean;
  closeWindow(): void;
};

const UUID_STORAGE_KEY = 'lh_uuid';
const FORM_VERSION = '2.0.0'; // cache buster

/** 送信試行の冪等キーを保持する sessionStorage のキー接頭辞 */
const IDEMPOTENCY_STORAGE_PREFIX = 'lh_form_idem_';

interface FormField {
  name: string;
  label: string;
  type:
    | 'text'
    | 'email'
    | 'tel'
    | 'number'
    | 'textarea'
    | 'select'
    | 'radio'
    | 'checkbox'
    | 'date'
    /** 見出し + 説明文。入力欄は持たず、ここでページを区切る */
    | 'section';
  required?: boolean;
  options?: string[];
  placeholder?: string;
  columns?: number;
  /** 設問の下に表示する説明文 (同意文・記入例) */
  description?: string;
  /** checkbox: 必須時に全選択肢のチェックを要求する */
  requireAll?: boolean;
  /** checkbox: 選択数の上限 */
  maxSelect?: number;
}

/** section フィールドで区切った 1 画面分 */
interface FormSection {
  header: FormField | null;
  fields: FormField[];
}

interface FormDef {
  id: string;
  name: string;
  description: string | null;
  fields: FormField[];
  isActive: boolean;
  onSubmitWebhookUrl?: string | null;
  onSubmitWebhookHeaders?: string | null;
  onSubmitWebhookFailMessage?: string | null;
  onSubmitMessageContent?: string | null;
  ogTitle?: string | null;
  /**
   * juku 応募フォームだけに付く受付状態。未登録フォームでは undefined なので、
   * `=== false` で判定して既存フォームの挙動を変えない
   */
  isOpen?: boolean;
}

interface XFollowerSuggestion {
  username: string;
  displayName: string;
  profileImageUrl: string | null;
}

interface FormState {
  formDef: FormDef | null;
  xHarnessBaseUrl: string | null;
  profile: { userId: string; displayName: string; pictureUrl?: string } | null;
  friendId: string | null;
  submitting: boolean;
  verifiedXUsername: string;
  /**
   * Tracked link id that brought the user to this form (`?ref=` query param,
   * propagated from /r/:ref → LIFF). When present, the server uses the
   * tracked link's reward_template_id (per-campaign reward) instead of the
   * friend's first-touch attribution.
   */
  refTrackedLinkId: string | null;
  /** section 区切りのフォーム (juku 応募フォーム) のときだけ非空 */
  sections: FormSection[];
  sectionIndex: number;
  /** セクションをまたいで保持する回答 */
  answers: Record<string, unknown>;
  /** 保存済みドラフトから回答を復元して開いたか (再開の案内を 1 度だけ出す) */
  resumedFromDraft: boolean;
  /** 送信が成立したか。成立後はドラフトを一切保存しない (空ドラフトの再作成防止) */
  submitted: boolean;
}

const state: FormState = {
  formDef: null,
  xHarnessBaseUrl: null,
  profile: null,
  friendId: null,
  submitting: false,
  verifiedXUsername: '',
  refTrackedLinkId: null,
  sections: [],
  sectionIndex: 0,
  answers: {},
  resumedFromDraft: false,
  submitted: false,
};

// Replier pool loading state (shared between renderFormPage and attachXAutocomplete)
let _replierPoolReady = false;

function apiCall(path: string, options?: RequestInit): Promise<Response> {
  return fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });
}

/** liff.getIDToken() は LIFF 外・初期化前に throw することがある */
function safeIdToken(): string | null {
  try {
    return liff.getIDToken();
  } catch {
    return null;
  }
}

/**
 * getProfile の失敗を握ったまま持ち回る。致命にするかは呼び出し側が決める —
 * セクション型 (juku) は ID トークンで本人性を確定するので続行できるが、
 * 非セクション型は送信時の本人特定を profile に頼っているので続行できない
 */
type ProfileResult =
  | { profile: NonNullable<FormState['profile']>; error: null }
  | { profile: null; error: Error };

async function safeProfile(): Promise<ProfileResult> {
  try {
    return { profile: await liff.getProfile(), error: null };
  } catch (error) {
    // throw undefined 等の falsy 値でも「失敗した」判定が崩れないよう Error に正規化する
    // (再 throw 側は profileResult.error の truthiness で非セクション型を止めている)
    return {
      profile: null,
      error: error instanceof Error ? error : new Error(String(error ?? 'プロフィールの取得に失敗しました')),
    };
  }
}

/** サーバーが本人性を確定するための ID トークン。取得できない送信は未紐づけ扱い */
function authHeaders(): Record<string, string> {
  const token = safeIdToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function nl2br(text: string): string {
  return escapeHtml(text).replace(/\\n|\n/g, '<br>');
}

function getApp(): HTMLElement {
  return document.getElementById('app')!;
}

// ========== Field Rendering ==========

function renderField(field: FormField): string {
  // section は見出しなので入力欄を持たない (renderSectionedForm が見出しを描く)
  if (field.type === 'section') return '';

  const required = field.required ? ' required' : '';
  const placeholder = field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : '';
  const requiredMark = field.required
    ? '<span class="field-chip is-required">必須</span>'
    : '<span class="field-chip is-optional">任意</span>';
  const description = renderDescriptionHtml(field.description, 'form-field-description');

  // If this is an x_username field, render a fuzzy-search autocomplete input
  if (field.name === 'x_username') {
    return `
      <div class="form-field">
        <label class="form-label" for="field-${escapeHtml(field.name)}">
          ${escapeHtml(field.label)}${requiredMark}
        </label>
        <div class="x-autocomplete-wrap">
          <input
            type="text"
            name="${escapeHtml(field.name)}"
            id="field-${escapeHtml(field.name)}"
            class="form-input x-autocomplete-input"
            placeholder="${field.placeholder ? escapeHtml(field.placeholder) : 'X ID or 名前で検索（3文字以上）'}"
            autocomplete="off"
            ${required} />
          <ul class="x-suggest-list" id="x-suggest-list" hidden></ul>
          <p class="x-suggest-hint" id="x-suggest-hint" hidden>3文字以上入力してください</p>
        </div>
        <div class="x-conditions" id="x-conditions" hidden></div>
        <p class="x-conditions-result" id="x-conditions-result" hidden></p>
      </div>
    `;
  }

  let inputHtml = '';

  switch (field.type) {
    case 'textarea':
      inputHtml = `<textarea
        name="${escapeHtml(field.name)}"
        id="field-${escapeHtml(field.name)}"
        class="form-textarea"
        rows="4"
        ${placeholder}${required}></textarea>`;
      break;

    case 'select': {
      const opts = (field.options ?? [])
        .map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`)
        .join('');
      inputHtml = `<select
        name="${escapeHtml(field.name)}"
        id="field-${escapeHtml(field.name)}"
        class="form-select"${required}>
        <option value="">選択してください</option>
        ${opts}
      </select>`;
      break;
    }

    case 'radio': {
      const radios = (field.options ?? [])
        .map(
          (o) =>
            `<label class="radio-label">
              <input type="radio" name="${escapeHtml(field.name)}" value="${escapeHtml(o)}"${required} />
              ${escapeHtml(o)}
            </label>`,
        )
        .join('');
      inputHtml = `<div class="radio-group${field.columns === 2 ? ' two-col' : ''}">${radios}</div>`;
      break;
    }

    case 'checkbox': {
      const boxes = (field.options ?? [])
        .map(
          (o) =>
            `<label class="checkbox-label">
              <input type="checkbox" name="${escapeHtml(field.name)}" value="${escapeHtml(o)}" />
              ${escapeHtml(o)}
            </label>`,
        )
        .join('');
      const maxHint =
        field.maxSelect !== undefined
          ? `<p class="form-field-hint">最大 ${field.maxSelect} つまで選択できます</p>`
          : '';
      inputHtml = `<div class="checkbox-group${field.columns === 2 ? ' two-col' : ''}"${
        field.maxSelect !== undefined ? ` data-max-select="${field.maxSelect}"` : ''
      }>${boxes}</div>${maxHint}`;
      break;
    }

    default:
      inputHtml = `<input
        type="${escapeHtml(field.type)}"
        name="${escapeHtml(field.name)}"
        id="field-${escapeHtml(field.name)}"
        class="form-input"
        ${placeholder}${required} />`;
      break;
  }

  return `
    <div class="form-field">
      <label class="form-label" for="field-${escapeHtml(field.name)}">
        ${escapeHtml(field.label)}${requiredMark}
      </label>
      ${description}
      ${inputHtml}
    </div>
  `;
}

// ========== Styles ==========

function injectStyles(): void {
  if (document.getElementById('form-styles')) return;
  const style = document.createElement('style');
  style.id = 'form-styles';
  style.textContent = `
    .form-page { max-width: 480px; margin: 0 auto; padding: 16px; }
    .form-header { text-align: center; margin-bottom: 20px; }
    .form-header h1 { font-size: 20px; font-weight: 700; line-height: 1.5; color: #1a1a1a; margin-bottom: 8px; }
    .form-description { font-size: 14px; color: #555; line-height: 1.8; }
    .form-profile { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 12px; }
    .form-profile img { width: 36px; height: 36px; border-radius: 50%; }
    .form-profile span { font-size: 14px; font-weight: 600; }
    .form-body { background: #fff; border-radius: 12px; padding: 22px 18px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .form-field { margin-bottom: 28px; }
    .form-label { display: block; font-size: 15px; font-weight: 700; line-height: 1.6; color: #1a1a1a; margin-bottom: 10px; }
    .field-chip {
      display: inline-block; margin-left: 6px; padding: 2px 7px; border-radius: 4px;
      font-size: 11px; font-weight: 700; line-height: 1.5; vertical-align: 2px; white-space: nowrap;
    }
    .field-chip.is-required { background: #FFECEC; color: #C53030; border: 1px solid #F7CFCF; }
    .field-chip.is-optional { background: #F2F2F2; color: #777; border: 1px solid #E4E4E4; }
    .form-input, .form-textarea, .form-select {
      width: 100%; padding: 13px 12px; border: 1.5px solid #e0e0e0; border-radius: 10px;
      font-size: 16px; line-height: 1.6; font-family: inherit; color: #222; background: #fafafa;
      transition: border-color 0.15s, box-shadow 0.15s, background 0.15s; box-sizing: border-box;
      -webkit-appearance: none;
    }
    .form-input:focus, .form-textarea:focus, .form-select:focus {
      outline: none; border-color: #06C755; background: #fff;
      box-shadow: 0 0 0 3px rgba(6,199,85,0.14);
    }
    .form-input::placeholder, .form-textarea::placeholder { color: #aaa; }
    .form-textarea { resize: vertical; min-height: 132px; line-height: 1.7; }
    .form-select { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath fill='%23666' d='M6 8L1 3h10z'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-position: right 12px center; padding-right: 32px; }
    .radio-group, .checkbox-group { display: flex; flex-direction: column; gap: 10px; }
    .radio-group.two-col, .checkbox-group.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .radio-label, .checkbox-label {
      display: flex; align-items: flex-start; gap: 10px; font-size: 14px; line-height: 1.7; color: #333;
      padding: 13px 14px; background: #fff; border-radius: 10px; border: 1.5px solid #e2e2e2;
      cursor: pointer; transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
    }
    .radio-label:has(input:checked), .checkbox-label:has(input:checked) {
      border-color: #06C755; background: #F2FCF6; box-shadow: 0 0 0 1px #06C755;
    }
    .radio-label input, .checkbox-label input {
      accent-color: #06C755; width: 18px; height: 18px; margin-top: 3px; flex-shrink: 0;
    }
    /* accent-color だと Chrome がコントラスト計算でチェックを黒にするため、
       checkbox は自前描画で「LINE緑地に白チェック」を保証する */
    .checkbox-label input[type="checkbox"] {
      appearance: none; -webkit-appearance: none;
      border: 2px solid #cfd4da; border-radius: 5px; background: #fff;
      cursor: pointer; transition: background 0.15s, border-color 0.15s;
    }
    .checkbox-label input[type="checkbox"]:checked {
      border-color: #06C755; background: #06C755 url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath fill='none' stroke='%23fff' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round' d='M3.2 8.5l3.2 3.2 6.4-7'/%3E%3C/svg%3E") center / 14px no-repeat;
    }
    .radio-label input[type="radio"] { appearance: none; -webkit-appearance: none; width: 18px; height: 18px; border: 2px solid #ccc; border-radius: 50%; background: #fff; cursor: pointer; }
    .radio-label input[type="radio"]:checked { background: #fff; border-color: #06C755; border-width: 5px; }
    .submit-btn {
      width: 100%; padding: 15px; border: none; border-radius: 10px;
      background: #06C755; color: #fff; font-size: 16px; font-weight: 700;
      cursor: pointer; font-family: inherit; margin-top: 8px; transition: opacity 0.15s;
    }
    .submit-btn:active { opacity: 0.85; }
    .submit-btn:disabled { background: #bbb; cursor: not-allowed; }
    .form-error { color: #e53e3e; font-size: 12px; margin-top: 4px; }
    .x-loading-spinner {
      width: 28px; height: 28px; border: 3px solid #333; border-top-color: #1D9BF0;
      border-radius: 50%; animation: x-spin 0.8s linear infinite;
    }
    @keyframes x-spin { to { transform: rotate(360deg); } }
    .x-autocomplete-wrap { position: relative; }
    .x-suggest-list {
      position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 100;
      background: #1a1a1a; border: 1.5px solid #333; border-radius: 8px;
      list-style: none; margin: 0; padding: 4px 0; box-shadow: 0 4px 12px rgba(0,0,0,0.4);
      max-height: 240px; overflow-y: auto;
    }
    .x-suggest-item {
      display: flex; align-items: center; gap: 10px;
      padding: 10px 12px; cursor: pointer; transition: background 0.1s;
    }
    .x-suggest-item:hover, .x-suggest-item.focused { background: #2a2a2a; }
    .x-suggest-avatar {
      width: 32px; height: 32px; border-radius: 50%; object-fit: cover; flex-shrink: 0;
      background: #333;
    }
    .x-suggest-avatar-placeholder {
      width: 32px; height: 32px; border-radius: 50%; background: #444;
      display: flex; align-items: center; justify-content: center;
      font-size: 14px; color: #aaa; flex-shrink: 0;
    }
    .x-suggest-names { display: flex; flex-direction: column; overflow: hidden; }
    .x-suggest-display { font-size: 14px; font-weight: 600; color: #f0f0f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .x-suggest-username { font-size: 12px; color: #888; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .x-suggest-hint { font-size: 12px; color: #888; margin-top: 4px; }
    .x-conditions-card {
      margin-top: 12px;
      padding: 16px;
      background: #111;
      border-radius: 12px;
      border: 1px solid #222;
    }
    .x-condition-row {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 0;
      border-bottom: 1px solid #1a1a1a;
      font-size: 14px;
      color: #ccc;
    }
    .x-condition-row:last-child { border-bottom: none; }
    .x-condition-check {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      font-weight: bold;
      flex-shrink: 0;
    }
    .x-condition-check.pass {
      background: rgba(6, 199, 85, 0.15);
      color: #06C755;
      border: 2px solid #06C755;
    }
    .x-condition-check.fail {
      background: rgba(229, 62, 62, 0.15);
      color: #e53e3e;
      border: 2px solid #e53e3e;
    }
    .x-condition-check.na {
      background: rgba(255,255,255,0.05);
      color: #555;
      border: 2px solid #333;
    }
    .x-condition-check.checking {
      background: rgba(255,255,255,0.05);
      color: #888;
      border: 2px solid #444;
    }
    .x-condition-check.checking .spin {
      display: inline-block;
      animation: spin 1s linear infinite;
      font-size: 12px;
    }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    .x-conditions-summary {
      margin-top: 12px;
      padding: 10px 16px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      text-align: center;
    }
    .x-conditions-summary.pass {
      background: rgba(6, 199, 85, 0.1);
      color: #06C755;
      border: 1px solid rgba(6, 199, 85, 0.3);
    }
    .x-conditions-summary.fail {
      background: rgba(229, 62, 62, 0.1);
      color: #e53e3e;
      border: 1px solid rgba(229, 62, 62, 0.3);
    }
    .form-field-description { margin: 0 0 12px; }
    .form-field-hint { font-size: 12px; color: #888; margin: 8px 0 0; }
    .form-error-msg { color: #e53e3e; font-size: 14px; font-weight: 600; line-height: 1.6; margin: 10px 0 0; text-align: center; }
    /* 説明文 (form-text.ts の規約で構造化したブロック) */
    .fd-para { font-size: 15px; line-height: 1.8; color: #555; margin: 0 0 10px; }
    .fd-heading {
      font-size: 15px; font-weight: 700; line-height: 1.5; color: #1a1a1a;
      margin: 18px 0 8px; padding-left: 10px; border-left: 3px solid #06C755;
    }
    .fd-list { list-style: none; margin: 0 0 10px; padding: 0; }
    .fd-list li { position: relative; padding-left: 16px; font-size: 15px; line-height: 1.7; color: #555; margin-bottom: 7px; }
    .fd-list li::before {
      content: ''; position: absolute; left: 3px; top: 0.62em;
      width: 5px; height: 5px; border-radius: 50%; background: #06C755;
    }
    .fd-note {
      font-size: 13px; line-height: 1.7; color: #666; margin: 0 0 10px;
      padding: 9px 11px; background: #fafafa; border-left: 3px solid #ddd; border-radius: 0 6px 6px 0;
    }
    .fd-kv { margin: 0 0 12px; border: 1px solid #e8e8e8; border-radius: 10px; overflow: hidden; background: #fff; }
    .fd-kv-row { display: grid; grid-template-columns: minmax(0, 42%) 1fr; border-bottom: 1px solid #eee; }
    .fd-kv-row:last-child { border-bottom: none; }
    .fd-kv-row dt {
      padding: 9px 10px; font-size: 13px; font-weight: 700; line-height: 1.5;
      color: #4a4a4a; background: #F4F9F6; margin: 0;
    }
    .fd-kv-row dd { padding: 9px 10px; font-size: 14px; font-weight: 600; line-height: 1.6; color: #222; margin: 0; }
    .fd-sched { margin: 0 0 12px; border: 1px solid #e8e8e8; border-radius: 10px; overflow: hidden; background: #fff; }
    .fd-sched-row { display: flex; align-items: center; gap: 10px; padding: 9px 11px; border-bottom: 1px solid #eee; }
    .fd-sched-row:last-child { border-bottom: none; }
    .fd-sched-badge {
      flex: none; min-width: 36px; text-align: center; padding: 4px 7px;
      font-size: 13px; font-weight: 800; letter-spacing: 0.02em; line-height: 1.4;
      color: #067a38; background: #eaf8f0; border-radius: 8px;
    }
    .fd-sched-body { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
    .fd-sched-main { font-size: 13.5px; font-weight: 700; line-height: 1.5; color: #222; }
    .fd-sched-detail { font-size: 12.5px; line-height: 1.5; color: #777; font-variant-numeric: tabular-nums; }
    .form-field-description > :last-child, .form-section-desc > :last-child { margin-bottom: 0; }
    .form-field-description > :first-child, .form-section-desc > :first-child { margin-top: 0; }
    .form-progress { margin-bottom: 18px; }
    .form-progress-track { height: 6px; background: #e8e8e8; border-radius: 3px; overflow: hidden; }
    .form-progress-fill { height: 100%; background: #06C755; transition: width 0.25s; }
    .form-progress-meta { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-top: 7px; }
    .form-progress-text { font-size: 12px; font-weight: 600; color: #555; margin: 0; text-align: right; white-space: nowrap; }
    .form-autosave-note { font-size: 12px; line-height: 1.6; color: #888; margin: 0; }
    .form-autosave-note.is-preview { color: #b45309; font-weight: 700; }
    .form-resume-note {
      display: flex; align-items: flex-start; gap: 8px; margin-bottom: 14px;
      padding: 10px 12px; background: #EAF9F0; border: 1px solid #BFE9D1; border-radius: 10px;
      font-size: 13px; line-height: 1.6; color: #167A45;
    }
    .form-resume-note .icon { flex-shrink: 0; font-weight: 700; }
    .form-section-head { margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1.5px solid #eee; }
    .form-section-step {
      display: inline-block; margin-bottom: 8px; padding: 3px 9px; border-radius: 999px;
      background: #EAF9F0; color: #0A9B4A; font-size: 11px; font-weight: 700; letter-spacing: 0.04em;
    }
    .form-section-head h2 { font-size: 17px; font-weight: 700; line-height: 1.5; color: #1a1a1a; margin: 0 0 10px; }
    .form-nav { display: flex; gap: 10px; margin-top: 8px; }
    .form-nav .submit-btn { flex: 1; margin-top: 0; }
    .back-btn {
      padding: 14px 20px; border: 1.5px solid #ddd; border-radius: 8px;
      background: #fff; color: #666; font-size: 15px; font-weight: 600;
      cursor: pointer; font-family: inherit;
    }
    .form-success { text-align: center; padding: 40px 20px; }
    .form-success .check { width: 64px; height: 64px; border-radius: 50%; background: #06C755; color: #fff; font-size: 32px; line-height: 64px; margin: 0 auto 16px; }
    .form-success h2 { font-size: 20px; color: #06C755; margin-bottom: 12px; }
    .form-success p { font-size: 14px; color: #666; line-height: 1.6; }
  `;
  document.head.appendChild(style);
}

// ========== Main Render ==========

function render(): void {
  const { formDef, profile } = state;
  if (!formDef) return;

  injectStyles();

  if (state.sections.length > 0) {
    renderSectionedForm();
    return;
  }

  const app = getApp();
  const profileHtml = !profile?.pictureUrl
    ? ''
    : `<div class="form-profile">
        <img src="${profile.pictureUrl}" alt="" />
        <span>${escapeHtml(profile.displayName)} さん</span>
      </div>`;

  // Split fields: survey fields (page 1) vs x_username field (page 2)
  const surveyFields = formDef.fields.filter((f) => f.name !== 'x_username');
  const xUsernameField = formDef.fields.find((f) => f.name === 'x_username');
  const hasTwoPages = !!xUsernameField && !!formDef.onSubmitWebhookUrl;

  const surveyFieldsHtml = surveyFields.map(renderField).join('');
  const xFieldHtml = xUsernameField ? renderField(xUsernameField) : '';

  if (hasTwoPages) {
    // ─── 2-page layout ───
    app.innerHTML = `
      <div class="form-page">
        <div class="form-header">
          <h1>${escapeHtml(formDef.name).replace(/\\n|\n/g, '<br>')}</h1>
          ${formDef.description && !formDef.onSubmitWebhookUrl ? `<p class="form-description">${escapeHtml(formDef.description).replace(/\\n|\n/g, '<br>')}</p>` : ''}
          ${profileHtml}
        </div>
        <!-- Page 1: Survey -->
        <div id="form-page-1">
          <form id="survey-form" class="form-body" novalidate>
            ${surveyFieldsHtml}
            <button type="submit" class="submit-btn" id="nextBtn">次へ →</button>
          </form>
        </div>
        <!-- Page 2: X-Link -->
        <div id="form-page-2" hidden>
          <div class="form-header" style="padding-top:0">
            <h1>X-Link で受け取り</h1>
          </div>
          <form id="liff-form" class="form-body" novalidate>
            ${xFieldHtml}
            <button type="submit" class="submit-btn" id="submitBtn">X Harness を受け取る</button>
          </form>
        </div>
      </div>
    `;

    // Page 1 → Page 2 transition
    document.getElementById('survey-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();

      // Validate survey fields
      for (const field of surveyFields) {
        if (!field.required) continue;
        if (field.type === 'checkbox') {
          const checked = document.querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]:checked`);
          if (checked.length === 0) {
            showFieldError(`${field.label} は必須項目です`);
            return;
          }
        } else if (field.type === 'radio') {
          const checked = document.querySelector<HTMLInputElement>(`input[name="${field.name}"]:checked`);
          if (!checked) {
            showFieldError(`${field.label} は必須項目です`);
            return;
          }
        } else {
          const el = document.querySelector<HTMLInputElement>(`[name="${field.name}"]`);
          if (!el || !el.value.trim()) {
            showFieldError(`${field.label} は必須項目です`);
            return;
          }
        }
      }

      // Save survey data (partial submit)
      const nextBtn = document.getElementById('nextBtn') as HTMLButtonElement;
      nextBtn.disabled = true;
      nextBtn.textContent = '保存中...';

      const surveyData: Record<string, unknown> = {};
      for (const field of surveyFields) {
        if (field.type === 'checkbox') {
          surveyData[field.name] = Array.from(document.querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]:checked`)).map((el) => el.value);
        } else if (field.type === 'radio') {
          surveyData[field.name] = document.querySelector<HTMLInputElement>(`input[name="${field.name}"]:checked`)?.value ?? '';
        } else {
          surveyData[field.name] = (document.querySelector<HTMLInputElement>(`[name="${field.name}"]`)?.value ?? '').trim();
        }
      }

      try {
        // プレビューでは metadata を汚さない (ページ遷移だけさせる)
        if (!IS_PREVIEW_MODE) {
          await apiCall(`/api/forms/${formDef.id}/partial`, {
            method: 'POST',
            body: JSON.stringify({
              lineUserId: state.profile?.userId,
              friendId: state.friendId,
              data: surveyData,
            }),
          });
        }
      } catch { /* non-blocking */ }

      // Transition to page 2
      document.getElementById('form-page-1')!.hidden = true;
      document.getElementById('form-page-2')!.hidden = false;
      window.scrollTo(0, 0);

      // Show loading overlay if replier pool is still loading
      if (!_replierPoolReady) {
        const xInput = document.querySelector<HTMLInputElement>('.x-autocomplete-input');
        if (xInput) xInput.disabled = true;
        const wrap = document.querySelector('.x-autocomplete-wrap');
        if (wrap) {
          const overlay = document.createElement('div');
          overlay.id = 'x-loading-overlay';
          overlay.innerHTML = '<div class="x-loading-spinner"></div><p>X連携データを読み込み中...</p>';
          overlay.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px 0;color:#888;font-size:14px;';
          wrap.parentElement?.insertBefore(overlay, wrap);
        }
      }
    });

    attachFormEvents();
  } else {
    // ─── Single page layout (original) ───
    const fieldsHtml = formDef.fields.map(renderField).join('');
    app.innerHTML = `
      <div class="form-page">
        <div class="form-header">
          <h1>${escapeHtml(formDef.name).replace(/\\n|\n/g, '<br>')}</h1>
          ${formDef.description && !formDef.onSubmitWebhookUrl ? `<p class="form-description">${escapeHtml(formDef.description).replace(/\\n|\n/g, '<br>')}</p>` : ''}
          ${profileHtml}
        </div>
        <form id="liff-form" class="form-body" novalidate>
          ${fieldsHtml}
          <button type="submit" class="submit-btn" id="submitBtn">送信する</button>
        </form>
      </div>
    `;

    attachFormEvents();
  }
}

// ========== Sectioned form (section 区切りの段階表示) ==========

/**
 * section フィールドで fields を画面単位に割る。先頭の section より前に
 * フィールドがある場合は見出しなしの 1 画面目として扱う。
 */
function splitIntoSections(fields: FormField[]): FormSection[] {
  const sections: FormSection[] = [];
  let current: FormSection | null = null;

  for (const field of fields) {
    if (field.type === 'section') {
      current = { header: field, fields: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { header: null, fields: [] };
      sections.push(current);
    }
    current.fields.push(field);
  }

  return sections;
}

function renderSectionedForm(): void {
  const { formDef, profile, sections, sectionIndex } = state;
  if (!formDef) return;

  const section = sections[sectionIndex];
  const isLast = sectionIndex === sections.length - 1;
  const progress = Math.round(((sectionIndex + 1) / sections.length) * 100);
  const profileHtml = !profile?.pictureUrl
    ? ''
    : `<div class="form-profile">
        <img src="${profile.pictureUrl}" alt="" />
        <span>${escapeHtml(profile.displayName)} さん</span>
      </div>`;

  const headerHtml = section.header
    ? `<div class="form-section-head">
        <span class="form-section-step">セクション ${sectionIndex + 1} / ${sections.length}</span>
        <h2>${escapeHtml(section.header.label)}</h2>
        ${renderDescriptionHtml(section.header.description, 'form-section-desc')}
      </div>`
    : '';

  // 再開の案内は開いた直後の 1 画面だけ。進むたびに出すと通知として機能しなくなる
  const resumeHtml = state.resumedFromDraft
    ? `<div class="form-resume-note"><span class="icon">↩</span><span>前回の続きから再開しています</span></div>`
    : '';

  getApp().innerHTML = `
    <div class="form-page">
      <div class="form-header">
        <h1>${nl2br(formDef.name)}</h1>
        ${profileHtml}
      </div>
      ${resumeHtml}
      <div class="form-progress">
        <div class="form-progress-track"><div class="form-progress-fill" style="width:${progress}%"></div></div>
        <div class="form-progress-meta">
          ${
            IS_PREVIEW_MODE
              ? '<p class="form-autosave-note is-preview">プレビュー表示中 — 入力チェック・自動保存・送信は無効です</p>'
              : '<p class="form-autosave-note">入力内容は自動保存されます。途中で閉じても続きから再開できます</p>'
          }
          <p class="form-progress-text">${sectionIndex + 1} / ${sections.length}</p>
        </div>
      </div>
      <form id="section-form" class="form-body" novalidate>
        ${headerHtml}
        ${section.fields.map(renderField).join('')}
        <p class="form-error-msg" id="section-error" hidden></p>
        <div class="form-nav">
          ${sectionIndex > 0 ? '<button type="button" class="back-btn" id="backBtn">戻る</button>' : ''}
          <button type="submit" class="submit-btn" id="${isLast ? 'submitBtn' : 'nextBtn'}"${isLast && IS_PREVIEW_MODE ? ' disabled' : ''}>
            ${isLast ? (IS_PREVIEW_MODE ? '送信する (プレビューでは無効)' : '送信する') : '次へ →'}
          </button>
        </div>
      </form>
    </div>
  `;

  state.resumedFromDraft = false;

  restoreSectionAnswers(section);
  attachMaxSelectGuards(section);

  // 「自動保存されます」の約束はここで担保する。次へを押さずに閉じても、
  // 入力が止まった時点と離脱時に保存される (checkbox / select は change で拾う)
  const sectionForm = document.getElementById('section-form');
  sectionForm?.addEventListener('input', scheduleDraftSave);
  sectionForm?.addEventListener('change', scheduleDraftSave);

  document.getElementById('backBtn')?.addEventListener('click', () => {
    // 入力途中でも失わないよう、検証せずに保持する
    Object.assign(state.answers, collectSectionValues(section));
    goToSection(sectionIndex - 1);
  });

  document.getElementById('section-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const values = collectSectionValues(section);
    // プレビューは全セクションを見て回るのが目的なので、未入力のまま進める
    const error = IS_PREVIEW_MODE ? null : validateSection(section, values);
    if (error) {
      showSectionError(error.message);
      document
        .querySelector(`[name="${error.field}"]`)
        ?.closest('.form-field')
        ?.scrollIntoView({ block: 'center' });
      return;
    }
    Object.assign(state.answers, values);
    if (isLast) {
      // ボタンは disabled だが、Enter 送信などの経路もここで確実に止める
      if (IS_PREVIEW_MODE) return;
      void submitSectionedForm();
    } else {
      void advanceSection(sectionIndex + 1);
    }
  });
}

function showSectionError(message: string): void {
  const el = document.getElementById('section-error');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

function goToSection(index: number): void {
  state.sectionIndex = Math.max(0, Math.min(index, state.sections.length - 1));
  renderSectionedForm();
  window.scrollTo(0, 0);
}

function restoreSectionAnswers(section: FormSection): void {
  for (const field of section.fields) {
    const saved = state.answers[field.name];
    if (saved === undefined) continue;

    if (field.type === 'checkbox') {
      const values = Array.isArray(saved) ? saved.map(String) : [];
      document
        .querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]`)
        .forEach((el) => {
          el.checked = values.includes(el.value);
        });
    } else if (field.type === 'radio') {
      document
        .querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]`)
        .forEach((el) => {
          el.checked = el.value === String(saved);
        });
    } else {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `[name="${field.name}"]`,
      );
      if (el) el.value = String(saved);
    }
  }
}

/** maxSelect 超過はチェック自体をブロックする (超えてから怒られるのを避ける) */
function attachMaxSelectGuards(section: FormSection): void {
  for (const field of section.fields) {
    if (field.type !== 'checkbox' || field.maxSelect === undefined) continue;
    const max = field.maxSelect;
    const boxes = document.querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]`);
    boxes.forEach((box) => {
      box.addEventListener('change', () => {
        const checked = Array.from(boxes).filter((b) => b.checked);
        if (checked.length > max) {
          box.checked = false;
          showSectionError(`${field.label} は最大 ${max} つまで選択できます`);
        }
      });
    });
  }
}

function collectSectionValues(section: FormSection): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of section.fields) {
    if (field.type === 'checkbox') {
      values[field.name] = Array.from(
        document.querySelectorAll<HTMLInputElement>(`input[name="${field.name}"]:checked`),
      ).map((el) => el.value);
    } else if (field.type === 'radio') {
      values[field.name] =
        document.querySelector<HTMLInputElement>(`input[name="${field.name}"]:checked`)?.value ?? '';
    } else {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `[name="${field.name}"]`,
      );
      values[field.name] = (el?.value ?? '').trim();
    }
  }
  return values;
}

/**
 * セクション通過時の検証。サーバー側 (juku-validation.ts) の関数をそのまま
 * 呼ぶので、必須・requireAll・maxSelect・選択肢・email/tel/number の形式・
 * 最大長のすべてが画面とサーバーで同じ規則になる
 */
function validateSection(
  section: FormSection,
  values: Record<string, unknown>,
): { field: string; message: string } | null {
  for (const field of section.fields) {
    const error = validateJukuField(field, values[field.name]);
    if (error) return { field: error.field ?? field.name, message: error.message };
  }
  // 設問をまたぐ条件 (希望クラスの重複・同業申告の内容) は、この画面に出ている
  // 設問だけを対象にする。値は既回答とこの画面の入力を重ねて渡す
  const crossError = validateJukuCrossFields(section.fields, { ...state.answers, ...values });
  if (crossError) {
    return { field: crossError.field ?? section.fields[0]?.name ?? '', message: crossError.message };
  }
  return null;
}

/**
 * 閲覧プレビュー (?preview=1)。運営がフォームの文面と見た目を確認するためのモードで、
 * 必須検証なしで全セクションを行き来できる。送信は無効、ドラフトも読み書きしない
 * (プレビューで実データに痕跡を残さない)。応募者に配るリンクには付けない
 */
const IS_PREVIEW_MODE = new URLSearchParams(window.location.search).get('preview') === '1';

// ── ドラフト (離脱 → 再開) ────────────────────────────────────────────────────

async function loadDraft(): Promise<void> {
  const { formDef } = state;
  if (!formDef || IS_PREVIEW_MODE) return;
  try {
    const res = await apiCall(`/api/forms/${formDef.id}/draft`, { headers: authHeaders() });
    if (!res.ok) return;
    const json = (await res.json()) as {
      data?: { data?: Record<string, unknown>; sectionIndex?: number | null } | null;
    };
    if (!json.data) return;
    // 刻印は回答ではないので取り除く。刻印しか持たないドラフトはここで
    // 空になり、再開の案内も出ない
    const restored = readDraftAnswers(json.data.data);
    if (restored.resumed) state.resumedFromDraft = true;
    state.answers = { ...state.answers, ...restored.answers };
    const index = json.data.sectionIndex;
    if (typeof index === 'number') {
      state.sectionIndex = Math.max(0, Math.min(index, state.sections.length - 1));
    }
  } catch {
    /* 再開できないだけなので握りつぶす */
  }
}

/** LINE 表示名の設問。LIFF ではプロフィールから初期値を入れる (編集可) */
const LINE_DISPLAY_NAME_FIELD = 'line_display_name';

/**
 * LINE 表示名の初期値を入れる。loadDraft の後に呼ぶので、再開時は本人が直した
 * 値が残る (キーが無いときだけ入れる)
 */
function prefillLineDisplayName(): void {
  const displayName = state.profile?.displayName;
  if (!displayName) return;
  if (state.answers[LINE_DISPLAY_NAME_FIELD] !== undefined) return;
  if (!state.formDef?.fields.some((f) => f.name === LINE_DISPLAY_NAME_FIELD)) return;
  state.answers[LINE_DISPLAY_NAME_FIELD] = displayName;
}

/** 入力が止まってから保存するまでの待ち時間 */
const DRAFT_SAVE_DEBOUNCE_MS = 2500;

/**
 * keepalive 付き fetch の本文上限は 64KiB。超えると送信自体が失敗するので、
 * 手前で通常の fetch に落とす (離脱前なら概ね完走する)
 */
const KEEPALIVE_MAX_BYTES = 60000;

/** 未保存の入力があるか。保存成功で下ろし、失敗時は立てたままにして次の機会に再送する */
let draftDirty = false;
let draftDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * clientSavedAt は保存の順序をサーバーが判定するための刻印。debounce 保存と
 * 離脱時の keepalive 保存は到着順が入れ替わり得るので、サーバーはこの値が
 * 巻き戻る PUT を棄却する。回答ではないので loadDraft で取り除く
 */
function draftBody(): string {
  return JSON.stringify({
    data: { ...state.answers, [DRAFT_SAVED_AT_KEY]: Date.now() },
    sectionIndex: state.sectionIndex,
  });
}

/**
 * 送信成立時に、回答を持たないドラフトで上書きする。
 *
 * stopDraftSaving() のガードを通さない唯一の保存なので、既存の保存経路
 * (scheduleDraftSave / saveDraft / flushDraftOnExit) に例外条件を混ぜて緩めず、
 * 専用の直接 fetch にしてある。best-effort — 失敗しても完了画面は妨げない
 * (このクリア自体が失敗した場合や、未紐づけ応募 + 端末時計の巻き戻りで
 * 単調ガードに棄却された場合は古いドラフトが残るが、見えるのは本人の
 * 実データのみで再送信も重複判定が受け止めるため受容している)。
 * keepalive: 完了画面は 3 秒後に liff.closeWindow() するため、ページ破棄を
 * またいで送達させる (本文は数十バイトで keepalive の 64KiB 制限に無縁)
 */
function sendDraftClear(): void {
  const { formDef } = state;
  if (!formDef || state.sections.length === 0) return;
  try {
    void fetch(`/api/forms/${formDef.id}/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(buildDraftClearBody(Date.now())),
      keepalive: true,
    }).catch(() => {
      /* 送信は成立している。ここは掃除なので失敗しても続行する */
    });
  } catch {
    /* 同上 */
  }
}

/** 送信が成立したらドラフトの保存を止める (空ドラフトの再作成を防ぐ) */
function stopDraftSaving(): void {
  state.submitted = true;
  draftDirty = false;
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }
}

async function saveDraft(): Promise<void> {
  const { formDef } = state;
  // IS_PREVIEW_MODE はここが本丸 — debounce (scheduleDraftSave) だけでなく
  // セクション送り (advanceSection → queueDraftSave) もこの関数に合流する
  if (!formDef || state.submitted || IS_PREVIEW_MODE) return;
  const body = draftBody();
  // 送信を始める前に下ろす。応答待ちの間に入った入力が「保存済み」に
  // 巻き込まれて消えないようにするため (その入力は再び dirty を立てる)
  draftDirty = false;
  try {
    const res = await apiCall(`/api/forms/${formDef.id}/draft`, {
      method: 'PUT',
      headers: authHeaders(),
      body,
    });
    // 失敗は握りつぶさない。dirty のままにして次の debounce / 遷移で再送する
    if (!res.ok) draftDirty = true;
  } catch {
    draftDirty = true;
  }
}

/**
 * 保存を直列化する。素の fire-and-forget だと、連続でセクションを進めたときに
 * 先の PUT が後の PUT を追い越して古い回答・古い位置で上書きし得る。
 */
let draftSaveChain: Promise<void> = Promise.resolve();

function queueDraftSave(): Promise<void> {
  draftSaveChain = draftSaveChain.then(saveDraft, saveDraft);
  return draftSaveChain;
}

/** 表示中セクションの入力値を回答に取り込む (検証はしない — draft は復元用) */
function captureCurrentSection(): void {
  const section = state.sections[state.sectionIndex];
  if (!section) return;
  Object.assign(state.answers, collectSectionValues(section));
}

/**
 * 入力のたびに保存すると PUT が溢れるので、静止してから保存する。
 * 検証は通さない — 途中まで書いた長文こそ復元したいものなので、
 * 未完成の値でもそのまま保存する (検証は送信時に行う)
 */
function scheduleDraftSave(): void {
  if (state.submitted || IS_PREVIEW_MODE) return;
  draftDirty = true;
  if (draftDebounceTimer !== null) clearTimeout(draftDebounceTimer);
  draftDebounceTimer = setTimeout(() => {
    draftDebounceTimer = null;
    captureCurrentSection();
    void queueDraftSave();
  }, DRAFT_SAVE_DEBOUNCE_MS);
}

/**
 * 離脱時に未保存分を送りきる。ページが即座に死んでも配送される keepalive を使う。
 * sendBeacon は Authorization ヘッダーを付けられず本人特定ができないため使わない
 */
function flushDraftOnExit(): void {
  const { formDef } = state;
  if (!formDef || state.sections.length === 0 || state.submitted || IS_PREVIEW_MODE) return;
  captureCurrentSection();
  if (!draftDirty) return;
  if (draftDebounceTimer !== null) {
    clearTimeout(draftDebounceTimer);
    draftDebounceTimer = null;
  }

  const body = draftBody();
  // keepalive の本文上限 (64KiB) を超えると送信ごと失敗する。長文回答が
  // 積み上がった終盤ほど起きるので、超える分は通常の fetch に落とす
  const withinKeepalive = new TextEncoder().encode(body).length <= KEEPALIVE_MAX_BYTES;

  // 送る前に下ろし、失敗したら戻す。タブに戻ってきたときに再送できる状態を保つ
  draftDirty = false;
  try {
    void fetch(`/api/forms/${formDef.id}/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body,
      keepalive: withinKeepalive,
    })
      .then((res) => {
        if (!res.ok) draftDirty = true;
      })
      .catch(() => {
        draftDirty = true;
      });
  } catch {
    draftDirty = true;
  }
}

let draftExitHandlersAttached = false;

/** 離脱の検知は 1 度だけ登録する (画面の再描画ごとに増やさない) */
function attachDraftExitHandlers(): void {
  if (draftExitHandlersAttached) return;
  draftExitHandlersAttached = true;
  // pagehide は bfcache 退避・タブ破棄を、visibilitychange は
  // ホーム画面に戻る / アプリ切り替え (iOS で pagehide が来ない経路) を拾う
  window.addEventListener('pagehide', flushDraftOnExit);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushDraftOnExit();
  });
}

/** 画面は即座に進めたうえで、保存の完了 (順序保証つき) を待つ */
async function advanceSection(index: number): Promise<void> {
  goToSection(index);
  await queueDraftSave();
}

// ── 送信 (冪等キー付き) ───────────────────────────────────────────────────────

/**
 * 冪等キーは「送信試行」単位。送信ボタン押下時に採番して sessionStorage に
 * 保持し、2xx でクリアする。応答喪失後の再送は保持中の同じキーを使うため、
 * サーバー側で 1 応募・1 受付確認に丸められる。
 */
function takeIdempotencyKey(formId: string): string {
  const storageKey = `${IDEMPOTENCY_STORAGE_PREFIX}${formId}`;
  try {
    const existing = sessionStorage.getItem(storageKey);
    if (existing) return existing;
    const key = crypto.randomUUID();
    sessionStorage.setItem(storageKey, key);
    return key;
  } catch {
    return crypto.randomUUID();
  }
}

/** 採番せずに保持中のキーだけを読む (復元試行用) */
function peekIdempotencyKey(formId: string): string | null {
  try {
    return sessionStorage.getItem(`${IDEMPOTENCY_STORAGE_PREFIX}${formId}`);
  } catch {
    return null;
  }
}

function clearIdempotencyKey(formId: string): void {
  try {
    sessionStorage.removeItem(`${IDEMPOTENCY_STORAGE_PREFIX}${formId}`);
  } catch {
    /* silent */
  }
}

/** 締切案内。入力前に見せるので、46 項目を埋めさせてから 403 にしない */
function renderClosedNotice(): void {
  const app = getApp();
  app.innerHTML = `
    <div class="form-page">
      <div class="card" style="text-align:center;padding:40px 20px;">
        <h2 style="font-size:18px;color:#333;margin-bottom:12px;">応募の受付は終了しました</h2>
        <p style="font-size:14px;color:#666;line-height:1.8;">
          お問い合わせは公式アカウントのトークからご連絡ください。
        </p>
      </div>
    </div>
  `;
}

/** 先行処理の完了待ち (409 + Retry-After が続いているあいだの表示) */
function renderRecoveryWaiting(): void {
  const app = getApp();
  app.innerHTML = `
    <div class="form-page">
      <div class="card" style="text-align:center;padding:40px 20px;">
        <div class="loading-spinner"></div>
        <p style="margin-top:12px;color:#718096;">処理中です。このまましばらくお待ちください</p>
      </div>
    </div>
  `;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retry-After 秒。数値でなければ既定 3 秒 */
function retryAfterSeconds(res: Response): number {
  const raw = Number(res.headers.get('Retry-After'));
  return Number.isFinite(raw) && raw > 0 ? raw : 3;
}

/**
 * 締切後に保留中の Idempotency-Key があるときの復元試行。
 *
 * サーバーの照合 (②) は is_open を再評価しないので、締切がゲートするのは
 * claim の取得だけで、取得済み claim の完了は締切後も成立する。したがって
 * draft の有無に関わらず必ず同キーで再 POST する — 保存済み応答・申込の復元は
 * 本文に依らないため、送信成功で draft が消えたあと応答だけ失ったケースも
 * 201 で復元される。
 *
 * 終端は再 POST の応答で全数定義する:
 *   201                  → 復元成立 (完了画面・キー破棄)
 *   409 (Retry-After 有) → 先行処理が実行中。待って再試行 (キー保持)
 *   409 (Retry-After 無) → 条件不一致のキー衝突。試行完了 (キー破棄)
 *   400                  → claim のみ + 回答再構成不能。試行完了 (キー破棄)
 *   403                  → claim 自体が無い = 送信が締切前に到達していない
 * 戻り値 true = 復元して完了画面まで描画済み。
 */
async function attemptClosedFormRecovery(): Promise<boolean> {
  const { formDef } = state;
  // プレビューで復元再送を走らせると、保留中の冪等キーで応募が完遂してしまう
  if (!formDef || IS_PREVIEW_MODE) return false;

  const idempotencyKey = peekIdempotencyKey(formDef.id);
  if (!idempotencyKey) return false;

  // 本文は復元できれば draft の回答、できなければ空でよい
  await loadDraft();

  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await apiCall(`/api/forms/${formDef.id}/submit`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ data: state.answers }),
      });
    } catch {
      // 通信断。キーは保持したまま復元を諦め、締切案内に落とす
      return false;
    }

    if (res.ok) {
      // 復元が成立した = 応募は受理済み。以後ドラフトを作り直さない
      stopDraftSaving();
      sendDraftClear();
      clearIdempotencyKey(formDef.id);
      renderSuccess();
      return true;
    }

    if (res.status === 409 && res.headers.get('Retry-After')) {
      // 先行 invocation が生きていれば本処理はサーバー側で完結し、受付確認 push が
      // 本人への完了通知になる。ウィンドウを開いたままなら必ず終端に到達する
      if (attempt >= 5) renderRecoveryWaiting();
      const base = retryAfterSeconds(res);
      const waitSec = attempt < 5 ? base : Math.min(30, base * (attempt - 3));
      await sleep(waitSec * 1000);
      continue;
    }

    // 終端は 400 / 403 / 衝突 409 の 3 つだけ。「検証エラー = 試行完了」の
    // 既存キー規則どおりキーを破棄する
    if (res.status === 400 || res.status === 403 || res.status === 409) {
      clearIdempotencyKey(formDef.id);
      return false;
    }

    // 5xx 等の一時障害はここに来る。キーを捨てると復元の入口ごと失われ、
    // 受付済みの応募を二度と拾えなくなるので保持したまま諦める
    return false;
  }
}

async function submitSectionedForm(): Promise<void> {
  const { formDef } = state;
  if (!formDef || state.submitting) return;

  state.submitting = true;
  const submitBtn = document.getElementById('submitBtn') as HTMLButtonElement | null;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '送信中...';
  }

  const idempotencyKey = takeIdempotencyKey(formDef.id);

  try {
    const res = await apiCall(`/api/forms/${formDef.id}/submit`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ data: state.answers }),
    });

    if (res.ok) {
      // 送信成立後にドラフトを保存すると、空の draft が再作成され次回
      // 「前回の続き」バナー + 空回答で開いてしまう
      stopDraftSaving();
      sendDraftClear();
      clearIdempotencyKey(formDef.id);
      renderSuccess();
      return;
    }

    const errText = await res.text().catch(() => '');
    let errMsg = '送信に失敗しました';
    try {
      errMsg = (JSON.parse(errText) as { error?: string }).error || errMsg;
    } catch {
      errMsg = errText || errMsg;
    }

    // 検証エラー・締切は「試行の完了」= キーをクリアし、修正後は新しいキーで送る。
    // 409 (先行処理中) やネットワーク断はキーを保持して同じキーで再送する
    if (res.status === 400 || res.status === 403) {
      clearIdempotencyKey(formDef.id);
    }
    throw new Error(errMsg);
  } catch (err) {
    state.submitting = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '送信する';
    }
    showSectionError(err instanceof Error ? err.message : '送信に失敗しました');
  }
}

async function showSubmitConditions(conditions: Record<string, boolean | null>, passed: boolean): Promise<void> {
  const existing = document.getElementById('submit-conditions');
  if (existing) existing.remove();

  const labels: Array<[string, string]> = [['reply', 'リプライ'], ['like', 'いいね'], ['repost', 'リポスト'], ['follow', 'フォロー']];

  const container = document.createElement('div');
  container.id = 'submit-conditions';
  container.innerHTML = '<div class="x-conditions-card" id="condition-card"></div>';

  const btn = document.getElementById('submitBtn');
  btn?.parentElement?.insertBefore(container, btn);

  const card = document.getElementById('condition-card')!;

  // Animate each condition one by one
  for (const [key, label] of labels) {
    const val = conditions[key];
    if (val === null || val === undefined) continue; // skip non-required

    // Show "checking" state
    const row = document.createElement('div');
    row.className = 'x-condition-row';
    row.innerHTML = `<div class="x-condition-check checking"><span class="spin">⏳</span></div><span>${label}を確認中...</span>`;
    card.appendChild(row);

    // Wait for dramatic effect
    await new Promise(r => setTimeout(r, 600));

    // Reveal result
    if (val) {
      row.innerHTML = `<div class="x-condition-check pass">✓</div><span>${label}</span>`;
    } else {
      row.innerHTML = `<div class="x-condition-check fail">✗</div><span>${label}</span>`;
    }
  }

  // Final summary after all checks
  await new Promise(r => setTimeout(r, 400));

  const summary = document.createElement('div');
  if (passed) {
    summary.className = 'x-conditions-summary pass';
    summary.textContent = '🎉 条件クリア！';
  } else {
    summary.className = 'x-conditions-summary fail';
    summary.innerHTML = '条件を満たしていません<br><span style="font-size:12px;font-weight:normal">ポストにいいね・リプライ・リポストしてから再度お試しください</span>';
  }
  container.appendChild(summary);
}

function renderWebhookSuccess(message: string): void {
  const app = getApp();
  const lines = message.split('\n').map((l) => `<p>${escapeHtml(l)}</p>`).join('');
  app.innerHTML = `
    <div class="form-page">
      <div class="success-card">
        <div class="success-icon">🎉</div>
        <h2>おめでとうございます！</h2>
        <div class="success-message">${lines}</div>
        <button class="close-btn" id="closeBtn">閉じる</button>
      </div>
    </div>
  `;

  document.getElementById('closeBtn')?.addEventListener('click', () => {
    if (liff.isInClient()) {
      liff.closeWindow();
    } else {
      window.close();
    }
  });
}

function renderSuccess(): void {
  const app = getApp();
  app.innerHTML = `
    <div class="form-page">
      <div class="success-card">
        <div class="success-icon">✓</div>
        <h2>送信完了！</h2>
        <p class="success-message">ご回答ありがとうございました。</p>
        <button class="close-btn" id="closeBtn">閉じる</button>
      </div>
    </div>
  `;

  document.getElementById('closeBtn')?.addEventListener('click', () => {
    if (liff.isInClient()) {
      liff.closeWindow();
    } else {
      window.close();
    }
  });

  // Auto-close after 3s inside LINE
  if (liff.isInClient()) {
    setTimeout(() => {
      try { liff.closeWindow(); } catch { /* ignore */ }
    }, 3000);
  }
}

function renderFormError(message: string): void {
  const app = getApp();
  app.innerHTML = `
    <div class="form-page">
      <div class="card">
        <h2 style="color: #e53e3e;">エラー</h2>
        <p class="error">${escapeHtml(message)}</p>
      </div>
    </div>
  `;
}

function showFieldError(message: string): void {
  const existing = getApp().querySelector('.form-error-msg');
  if (existing) existing.remove();
  const errEl = document.createElement('p');
  errEl.className = 'form-error-msg';
  errEl.style.cssText = 'color:#e53e3e;font-size:14px;margin:8px 0;text-align:center;';
  errEl.textContent = message;
  const btn = document.getElementById('nextBtn') || document.getElementById('submitBtn');
  btn?.parentElement?.insertBefore(errEl, btn);
}

function renderLoading(): void {
  const app = getApp();
  app.innerHTML = `
    <div class="form-page">
      <div class="card" style="text-align:center;padding:40px 20px;">
        <div class="loading-spinner"></div>
        <p style="margin-top:12px;color:#718096;">読み込み中...</p>
      </div>
    </div>
  `;
}

// ========== Form Submission ==========

function collectFormData(): Record<string, unknown> {
  const { formDef } = state;
  if (!formDef) return {};

  const result: Record<string, unknown> = {};

  for (const field of formDef.fields) {
    if (field.type === 'section') continue;
    if (field.type === 'checkbox') {
      const checked = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          `input[name="${field.name}"]:checked`,
        ),
      ).map((el) => el.value);
      result[field.name] = checked;
    } else if (field.type === 'radio') {
      const checked = document.querySelector<HTMLInputElement>(
        `input[name="${field.name}"]:checked`,
      );
      result[field.name] = checked?.value ?? '';
    } else {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `[name="${field.name}"]`,
      );
      result[field.name] = el?.value ?? '';
    }
  }

  return result;
}

function validateForm(): string | null {
  const { formDef } = state;
  if (!formDef) return null;

  for (const field of formDef.fields) {
    if (field.type === 'section') continue;
    if (!field.required) continue;

    if (field.type === 'checkbox') {
      const checked = document.querySelectorAll<HTMLInputElement>(
        `input[name="${field.name}"]:checked`,
      );
      if (checked.length === 0) return `${field.label} は必須項目です`;
    } else if (field.type === 'radio') {
      const checked = document.querySelector<HTMLInputElement>(
        `input[name="${field.name}"]:checked`,
      );
      if (!checked) return `${field.label} は必須項目です`;
    } else {
      const el = document.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        `[name="${field.name}"]`,
      );
      if (!el || !el.value.trim()) return `${field.label} は必須項目です`;
    }
  }

  return null;
}

async function submitForm(): Promise<void> {
  if (state.submitting || !state.formDef) return;
  // 非セクション型にはプレビュー用の UI を用意していないが、実送信だけは確実に止める
  if (IS_PREVIEW_MODE) {
    showFieldError('プレビュー表示中のため送信できません');
    return;
  }

  const validationError = validateForm();
  if (validationError) {
    const existing = getApp().querySelector('.form-error-msg');
    if (existing) existing.remove();
    const errEl = document.createElement('p');
    errEl.className = 'form-error-msg';
    errEl.style.cssText = 'color:#e53e3e;font-size:14px;margin:8px 0;text-align:center;';
    errEl.textContent = validationError;
    const submitBtn = document.getElementById('submitBtn');
    submitBtn?.parentElement?.insertBefore(errEl, submitBtn);
    return;
  }

  state.submitting = true;
  const submitBtn = document.getElementById('submitBtn') as HTMLButtonElement | null;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '送信中...';
  }

  try {
    const data = collectFormData();
    console.log('Form data collected:', JSON.stringify(data));

    // Webhook gate — pre-verified by /repliers endpoint
    if (state.formDef.onSubmitWebhookUrl) {
      // Check that user was selected from pre-verified repliers list
      const xField = ((data.x_username as string) ?? '').trim().replace(/^@/, '');
      if (!xField || xField !== state.verifiedXUsername) {
        state.submitting = false;
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '送信する'; }
        const existing = getApp().querySelector('.form-error-msg');
        if (existing) existing.remove();
        const errEl = document.createElement('p');
        errEl.className = 'form-error-msg';
        errEl.style.cssText = 'color:#e53e3e;font-size:14px;margin:8px 0;text-align:center;';
        errEl.textContent = !xField
          ? 'X IDを入力してください'
          : 'X IDを入力後、入力欄の外をタップして確認してください';
        submitBtn?.parentElement?.insertBefore(errEl, submitBtn);
        return;
      }

      // Show success animation (conditions already verified by repliers endpoint)
      const allPassConditions: Record<string, boolean | null> = {
        reply: true,
        like: true,
        repost: true,
        follow: true,
      };
      if (submitBtn) submitBtn.textContent = '判定中...';
      await showSubmitConditions(allPassConditions, true);
      await new Promise(r => setTimeout(r, 500));

      // Webhook passed — submit data to server, then show success
      // If message is Flex JSON, show generic success (Flex is sent via LINE push)
      const rawMsg = state.formDef.onSubmitMessageContent || '条件をクリアしました！';
      const successMsg = rawMsg.trimStart().startsWith('{') ? '特典をLINEでお送りしました！' : rawMsg;
      // Fall through to submit below, then show webhook success
      const webhookBody: Record<string, unknown> = { data: { ...data }, _skipWebhook: true };
      if (state.profile?.userId) webhookBody.lineUserId = state.profile.userId;
      if (state.refTrackedLinkId) webhookBody.trackedLinkId = state.refTrackedLinkId;

      const webhookSubmitRes = await apiCall(`/api/forms/${state.formDef.id}/submit`, {
        method: 'POST',
        body: JSON.stringify(webhookBody),
      });
      if (!webhookSubmitRes.ok) {
        const errText = await webhookSubmitRes.text().catch(() => '');
        let errMsg = '送信に失敗しました';
        try { const errData = JSON.parse(errText); errMsg = errData.error || errMsg; } catch { errMsg = errText || errMsg; }
        throw new Error(`${webhookSubmitRes.status}: ${errMsg}`);
      }
      // Check server-side webhook recheck result
      const submitResult = await webhookSubmitRes.clone().json().catch(() => null) as { data?: { webhookPassed?: boolean } } | null;
      if (submitResult?.data?.webhookPassed === false) {
        throw new Error(state.formDef.onSubmitWebhookFailMessage || '条件を満たしていません');
      }
      renderWebhookSuccess(successMsg);
      return;
    }

    const body: Record<string, unknown> = { data };
    if (state.profile?.userId) body.lineUserId = state.profile.userId;
    if (state.refTrackedLinkId) body.trackedLinkId = state.refTrackedLinkId;
    // Note: state.friendId is users.id (UUID), not friends.id — don't send as friendId
    console.log('Submitting to:', `/api/forms/${state.formDef.id}/submit`);

    const res = await apiCall(`/api/forms/${state.formDef.id}/submit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    console.log('Response status:', res.status);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let errMsg = '送信に失敗しました';
      try { const errData = JSON.parse(errText); errMsg = errData.error || errMsg; } catch { errMsg = errText || errMsg; }
      throw new Error(`${res.status}: ${errMsg}`);
    }

    renderSuccess();
  } catch (err) {
    state.submitting = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '送信する';
    }
    const existing = getApp().querySelector('.form-error-msg');
    if (existing) existing.remove();
    const errEl = document.createElement('p');
    errEl.className = 'form-error-msg';
    errEl.style.cssText = 'color:#e53e3e;font-size:14px;margin:8px 0;text-align:center;';
    errEl.textContent = err instanceof Error ? err.message : '送信に失敗しました';
    const btn = document.getElementById('submitBtn');
    btn?.parentElement?.insertBefore(errEl, btn);
  }
}

function attachXAutocomplete(): void {
  const input = document.querySelector<HTMLInputElement>('.x-autocomplete-input');
  if (!input) return;

  const suggestList = document.getElementById('x-suggest-list') as HTMLUListElement | null;
  const hint = document.getElementById('x-suggest-hint');
  const conditionsEl = document.getElementById('x-conditions');
  const conditionsResult = document.getElementById('x-conditions-result');
  if (!suggestList) return;

  let verifyTimer: ReturnType<typeof setTimeout> | null = null;
  let focusedIndex = -1;
  let replierPool: XFollowerSuggestion[] = [];

  // Extract gateId from URL param (priority) or onSubmitWebhookUrl
  function getGateId(): string | null {
    const urlParams = new URLSearchParams(window.location.search);
    const gateParam = urlParams.get('gate');
    if (gateParam) return gateParam;
    const url = state.formDef?.onSubmitWebhookUrl ?? '';
    const m = url.match(/engagement-gates\/([^/]+)\/verify/);
    return m ? m[1] : null;
  }

  // Parse webhook headers once for reuse in X Harness API calls
  function getWebhookHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (state.formDef?.onSubmitWebhookHeaders) {
      try {
        Object.assign(headers, JSON.parse(state.formDef.onSubmitWebhookHeaders));
      } catch { /* ignore */ }
    }
    return headers;
  }

  // Prefetch repliers on form load
  const gateIdForPool = getGateId();
  if (state.xHarnessBaseUrl && gateIdForPool) {
    fetch(`${state.xHarnessBaseUrl}/api/engagement-gates/${encodeURIComponent(gateIdForPool)}/repliers`, {
      headers: getWebhookHeaders(),
    })
      .then(r => r.json())
      .then((json: { success: boolean; data?: XFollowerSuggestion[] }) => {
        replierPool = json.data ?? [];
        _replierPoolReady = true;
        // If page 2 is already visible, remove loading overlay
        const overlay = document.getElementById('x-loading-overlay');
        if (overlay) {
          overlay.remove();
          input.disabled = false;
          input.focus();
        }
      })
      .catch(() => {
        _replierPoolReady = true;
        const overlay = document.getElementById('x-loading-overlay');
        if (overlay) {
          overlay.remove();
          input.disabled = false;
        }
      });
  } else {
    _replierPoolReady = true;
  }

  function hideConditions(): void {
    if (conditionsEl) conditionsEl.hidden = true;
    if (conditionsResult) conditionsResult.hidden = true;
  }

  function hideSuggestions(): void {
    suggestList!.hidden = true;
    suggestList!.innerHTML = '';
    focusedIndex = -1;
    if (hint) hint.hidden = true;
  }

  function selectSuggestion(username: string): void {
    input!.value = username;
    state.verifiedXUsername = username;
    hideSuggestions();
    input!.focus();
    void triggerVerify(username);
  }

  function updateFocus(items: NodeListOf<Element>): void {
    items.forEach((el, i) => {
      el.classList.toggle('focused', i === focusedIndex);
    });
    const focused = items[focusedIndex] as HTMLElement | undefined;
    focused?.scrollIntoView({ block: 'nearest' });
  }

  interface VerifyCondition {
    type: string;
    label: string;
    required: boolean;
    passed: boolean;
  }

  interface VerifyResult {
    eligible: boolean;
    userNotFound?: boolean;
    conditions?: VerifyCondition[];
  }

  function renderConditions(result: VerifyResult): void {
    if (!conditionsEl || !conditionsResult) return;

    if (result.userNotFound) {
      conditionsEl.hidden = true;
      conditionsResult.innerHTML = '❌ Xアカウントが見つかりません<br><span style="font-size:11px;font-weight:normal">IDを確認してもう一度お試しください</span>';
      conditionsResult.className = 'x-conditions-summary fail';
      conditionsResult.hidden = false;
      return;
    }

    const conditionDefs = [
      { key: 'reply', label: 'リプライ' },
      { key: 'like', label: 'いいね' },
      { key: 'repost', label: 'リポスト' },
      { key: 'follow', label: 'フォロー' },
    ];

    const conditions = result.conditions ?? [];

    // Build a lookup by type
    const condMap: Record<string, VerifyCondition> = {};
    for (const c of conditions) {
      condMap[c.type] = c;
    }

    let rowsHtml = '';
    for (const def of conditionDefs) {
      const cond = condMap[def.key];
      if (!cond) continue; // not part of this gate, skip
      if (!cond.required) {
        rowsHtml += `
          <div class="x-condition-row">
            <div class="x-condition-check na">—</div>
            <span>${escapeHtml(def.label)}</span>
          </div>`;
      } else if (cond.passed) {
        rowsHtml += `
          <div class="x-condition-row">
            <div class="x-condition-check pass">✓</div>
            <span>${escapeHtml(def.label)}</span>
          </div>`;
      } else {
        rowsHtml += `
          <div class="x-condition-row">
            <div class="x-condition-check fail">✗</div>
            <span>${escapeHtml(def.label)}</span>
          </div>`;
      }
    }

    if (rowsHtml) {
      conditionsEl.innerHTML = `<div class="x-conditions-card">${rowsHtml}</div>`;
      conditionsEl.hidden = false;
    } else {
      conditionsEl.hidden = true;
    }

    if (result.eligible) {
      conditionsResult.textContent = '🎉 条件クリア！特典を受け取れます';
      conditionsResult.className = 'x-conditions-summary pass';
    } else {
      conditionsResult.textContent = '条件を満たしていません';
      conditionsResult.className = 'x-conditions-summary fail';
    }
    conditionsResult.hidden = false;
  }

  async function triggerVerify(username: string): Promise<void> {
    const clean = username.trim().replace(/^@/, '');
    if (!state.xHarnessBaseUrl || !clean) return;
    const gateId = getGateId();
    if (!gateId) return;

    try {
      const url = `${state.xHarnessBaseUrl}/api/engagement-gates/${encodeURIComponent(gateId)}/verify?username=${encodeURIComponent(clean)}`;
      const res = await fetch(url, { headers: getWebhookHeaders() });
      if (!res.ok) throw new Error('verify failed');
      const json = await res.json() as { success: boolean; data?: VerifyResult };
      const verifyData = json.data;
      if (verifyData) {
        renderConditions(verifyData);
        // Mark as verified so submit is allowed even without selecting from suggestions
        // Allow submit for any verified user (server-side webhook does final eligibility check)
        if (!verifyData.userNotFound) {
          state.verifiedXUsername = clean;
          if (input) input.value = clean; // normalize input (strip @)
        }
      }
    } catch {
      // Hide stale gate condition rows before showing the error message
      hideConditions();
      // Show helpful message on verify error (e.g. X API down)
      if (conditionsResult) {
        conditionsResult.innerHTML = '⚠️ 確認中にエラーが発生しました<br><span style="font-size:11px;font-weight:normal">しばらく待ってからもう一度お試しください</span>';
        conditionsResult.className = 'x-conditions-summary fail';
        conditionsResult.hidden = false;
      }
    }
  }

  function showSuggestions(suggestions: XFollowerSuggestion[]): void {
    suggestList!.innerHTML = '';
    focusedIndex = -1;

    if (suggestions.length === 0) {
      suggestList!.hidden = true;
      if (hint) {
        hint.innerHTML = replierPool.length === 0
          ? '<span style="color:#e53e3e">⏳ まだリアクションがありません</span><br><span style="font-size:11px;color:#888">ポストにリポスト＆フォローしてから再度お試しください</span>'
          : '<span style="color:#888">候補に表示されなくても、そのままIDを入力して送信できます</span>';
        hint.hidden = false;
      }
      return;
    }

    if (hint) hint.hidden = true;
    for (const s of suggestions) {
      const li = document.createElement('li');
      li.className = 'x-suggest-item';
      li.dataset.username = s.username;
      const avatarHtml = s.profileImageUrl
        ? `<img class="x-suggest-avatar" src="${escapeHtml(s.profileImageUrl)}" alt="" />`
        : `<div class="x-suggest-avatar-placeholder">@</div>`;
      li.innerHTML = `
        ${avatarHtml}
        <div class="x-suggest-names">
          <span class="x-suggest-display">${escapeHtml(s.displayName)}</span>
          <span class="x-suggest-username">@${escapeHtml(s.username)}</span>
        </div>
      `;
      li.addEventListener('mousedown', (e) => {
        e.preventDefault(); // prevent input blur before click
        selectSuggestion(s.username);
      });
      suggestList!.appendChild(li);
    }
    suggestList!.hidden = false;
  }

  input.addEventListener('input', () => {
    const q = input.value.trim().replace(/^@/, ''); // strip leading @
    if (verifyTimer !== null) clearTimeout(verifyTimer);
    // Clear verified flag when user types manually
    if (q !== state.verifiedXUsername) state.verifiedXUsername = '';

    if (!q) {
      hideSuggestions();
      hideConditions();
      return;
    }

    if (q.length < 3) {
      hideSuggestions();
      hideConditions();
      if (hint) { hint.textContent = '3文字以上入力してください'; hint.hidden = false; }
      return;
    }

    if (hint) hint.hidden = true;
    const qLower = q.toLowerCase();
    const matches = replierPool.filter(r =>
      r.username.toLowerCase().includes(qLower) ||
      r.displayName.toLowerCase().includes(qLower)
    ).slice(0, 5);
    showSuggestions(matches);
  });

  input.addEventListener('keydown', (e) => {
    const items = suggestList!.querySelectorAll('.x-suggest-item');
    if (!items.length) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusedIndex = Math.min(focusedIndex + 1, items.length - 1);
      updateFocus(items);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusedIndex = Math.max(focusedIndex - 1, 0);
      updateFocus(items);
    } else if (e.key === 'Enter' && focusedIndex >= 0) {
      e.preventDefault();
      const focused = items[focusedIndex] as HTMLElement;
      const username = focused.dataset.username;
      if (username) selectSuggestion(username);
    } else if (e.key === 'Escape') {
      hideSuggestions();
    }
  });

  input.addEventListener('blur', () => {
    // Small delay so mousedown on suggestion can fire first
    setTimeout(() => {
      hideSuggestions();
      // Trigger verify on blur if input has a value
      const username = input.value.trim().replace(/^@/, '');
      if (username && getGateId()) {
        if (verifyTimer !== null) clearTimeout(verifyTimer);
        verifyTimer = setTimeout(() => {
          void triggerVerify(username);
        }, 300);
      }
    }, 150);
  });
}

function attachFormEvents(): void {
  const form = document.getElementById('liff-form');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitForm();
  });
  attachXAutocomplete();
}

// ========== Init ==========

export async function initForm(formId: string | null): Promise<void> {
  if (!formId) {
    renderFormError('フォームIDが指定されていません');
    return;
  }

  renderLoading();

  try {
    // Fetch profile and form definition in parallel
    const [profileResult, res] = await Promise.all([
      safeProfile(),
      apiCall(`/api/forms/${formId}`),
    ]);

    const profile = profileResult.profile;
    state.profile = profile;

    // Try to get friendId from local storage (set by main UUID linking flow)
    try {
      state.friendId = localStorage.getItem(UUID_STORAGE_KEY);
    } catch {
      // silent
    }

    // Silent UUID linking (best-effort, so friend metadata saves correctly)。
    // profile が取れないときは送らない — 非セクション型はこの直後に打ち切るので、
    // 従来 (getProfile 失敗 = 即エラー画面) と同じく紐づけを発火させないため。
    // プレビュー (運営の閲覧) では紐づけ・ユーザー作成の副作用を起こさない
    const rawIdToken = safeIdToken();
    if (!IS_PREVIEW_MODE && rawIdToken && profile) {
      apiCall('/api/liff/link', {
        method: 'POST',
        body: JSON.stringify({
          idToken: rawIdToken,
          displayName: profile.displayName,
          existingUuid: state.friendId,
        }),
      }).then(async (linkRes) => {
        if (linkRes.ok) {
          const data = await linkRes.json() as { success: boolean; data?: { userId?: string } };
          if (data?.data?.userId) {
            try {
              localStorage.setItem(UUID_STORAGE_KEY, data.data.userId);
              state.friendId = data.data.userId;
            } catch { /* silent */ }
          }
        }
      }).catch(() => { /* silent */ });
    }

    if (!res.ok) {
      if (res.status === 404) {
        renderFormError('フォームが見つかりません');
      } else {
        renderFormError('フォームの読み込みに失敗しました');
      }
      return;
    }

    const json = await res.json() as { success: boolean; data?: FormDef };
    if (!json.success || !json.data) {
      renderFormError('フォームの読み込みに失敗しました');
      return;
    }

    state.formDef = json.data;

    // section を含むフォーム (juku 応募フォーム) は段階表示 + ドラフト再開に切り替える。
    // section が無ければ従来の 1 ページ / X Harness 2 ページ描画のまま
    state.sections = json.data.fields.some((f) => f.type === 'section')
      ? splitIntoSections(json.data.fields)
      : [];

    // 非セクション型は送信時の本人特定を state.profile だけに頼っているので、
    // プロフィールが取れないまま開くと匿名送信 (タグ・シナリオ等の副作用なし) に
    // なる。従来どおりここで打ち切る。セクション型は ID トークンで本人性を
    // 確定するため profile 無しでも続行してよい
    if (state.sections.length === 0 && profileResult.error) {
      throw profileResult.error;
    }

    // フォーム無効化は入力を止めるゲートだが、受付済み送信の完了はそれとは別。
    // 保留中の Idempotency-Key があるなら、無効化の案内より先に復元を試みる
    // (無効化と応答喪失が重なったとき、復元の入口に到達できなくなるのを防ぐ)
    if (!json.data.isActive) {
      if (await attemptClosedFormRecovery()) return;
      renderFormError('このフォームは現在受付を停止しています');
      return;
    }

    // og-resolver.ts のタイトルラダーと優先順を揃える。空白のみの og_title を
    // 採用するとタブ題名と OG プレビュー題名が食い違うため trim で判定し、
    // どちらも空なら index.html の静的 <title> を残す
    const tabTitle = (json.data.ogTitle ?? '').trim() || json.data.name.trim();
    if (tabTitle) document.title = tabTitle;

    // Extract X Harness base URL: from URL param (priority) or webhook URL
    const urlParams = new URLSearchParams(window.location.search);
    const xhParam = urlParams.get('xh');
    if (xhParam) {
      state.xHarnessBaseUrl = xhParam.replace(/\/$/, '');
    } else if (json.data.onSubmitWebhookUrl) {
      const baseUrlMatch = json.data.onSubmitWebhookUrl.match(/^(https?:\/\/[^/]+)/);
      if (baseUrlMatch) {
        state.xHarnessBaseUrl = baseUrlMatch[1];
      }
    }

    // Capture tracked link ref so submit can attribute reward to this campaign
    const refParam = urlParams.get('ref');
    if (refParam) {
      state.refTrackedLinkId = refParam;
    }

    // 締切 (受付停止) は入力前に知らせる。ただし保留中の Idempotency-Key が
    // あるときは締切案内より先に再送復元を試みる — 受付済み送信の完了は
    // 締切後も成立するため (isOpen は juku 登録フォームにだけ付く)
    if (json.data.isOpen === false) {
      if (await attemptClosedFormRecovery()) return;
      renderClosedNotice();
      return;
    }

    if (state.sections.length > 0) {
      await loadDraft();
      prefillLineDisplayName();
      attachDraftExitHandlers();
    }

    render();

    // Record form open event (fire-and-forget)。プレビュー (運営の閲覧) は
    // 開封集計に混ぜない
    if (!IS_PREVIEW_MODE) {
      apiCall(`/api/forms/${state.formDef!.id}/opened`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          lineUserId: state.profile?.userId,
          friendId: state.friendId,
        }),
      }).catch(() => { /* silent */ });
    }
  } catch (err) {
    renderFormError(err instanceof Error ? err.message : 'エラーが発生しました');
  }
}

