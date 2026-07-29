import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// 公開 GET /api/forms/:id の絞り込み (2026-07-28 の脆弱性修正) の検証。
// - GAS 型 webhook: URL パス (deploy id) とヘッダを返さない
// - X Harness engagement gate 型: クライアントが gate ID 抽出と直接 fetch に
//   使うため URL とヘッダを維持する
// - 認証済み呼び出しには全フィールド (serializeForm) を返す
const GAS_FORM_ROW = {
  id: 'form-1',
  name: 'テストフォーム',
  description: '説明',
  fields: '[{"name":"q1","label":"Q1","type":"text"}]',
  on_submit_tag_id: 'tag-1',
  on_submit_scenario_id: null,
  on_submit_message_type: 'text',
  on_submit_message_content: 'クリアおめでとうございます',
  on_submit_webhook_url: 'https://script.google.com/macros/s/SECRET_DEPLOY_ID/exec',
  on_submit_webhook_headers: '{"Authorization":"Bearer super-secret"}',
  on_submit_webhook_fail_message: '条件を満たしていません',
  save_to_metadata: 1,
  is_active: 1,
  submit_count: 3,
  og_title: 'OGタイトル',
  og_description: null,
  og_image_url: null,
  created_at: '2026-07-28T00:00:00+09:00',
  updated_at: '2026-07-28T00:00:00+09:00',
};

const GATE_FORM_ROW = {
  ...GAS_FORM_ROW,
  id: 'form-2',
  on_submit_webhook_url: 'https://xh.example.com/api/engagement-gates/gate-123/verify',
  on_submit_webhook_headers: '{"X-Api-Key":"xh-key"}',
};

// gate のパス断片を持つが X_HARNESS_URL と別ホスト → gate 扱いしてはならない
const EVIL_GATE_LOOKALIKE_ROW = {
  ...GAS_FORM_ROW,
  id: 'form-3',
  on_submit_webhook_url: 'https://evil.example.com/api/engagement-gates/x/verify',
  on_submit_webhook_headers: '{"Authorization":"Bearer stolen-key"}',
};

let currentRow: Record<string, unknown> = GAS_FORM_ROW;
// juku_form_settings の登録有無。未登録 (null) が既存フォームの既定
let currentJukuSettings: Record<string, unknown> | null = null;

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getFormById: vi.fn(async () => currentRow),
    getJukuFormSettings: vi.fn(async () => currentJukuSettings),
    updateForm: vi.fn(async () => currentRow),
    createForm: vi.fn(async () => currentRow),
    deleteForm: vi.fn(async () => undefined),
    getStaffByApiKey: vi.fn(async (_db: unknown, token: string) => {
      if (token !== 'staff-key') return null;
      return { id: 'staff-1', name: 'Staff One', role: 'admin' };
    }),
  };
});

const { forms } = await import('./forms.js');
const db = await import('@line-crm/db');

// 変更系は requireRole('owner','admin') を通るので、authMiddleware が本番で
// 設定する staff を差し込む (公開 GET は Authorization ヘッダ由来の
// resolveStaffAuth を見るため、この変数の影響を受けない)
beforeEach(() => {
  currentJukuSettings = null;
});

function app(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: 'Staff', role });
    await next();
  });
  a.route('/', forms);
  return a;
}

const env = {
  DB: {} as D1Database,
  API_KEY: 'env-key',
  X_HARNESS_URL: 'https://xh.example.com',
} as Env['Bindings'];

async function getForm(id: string, headers: Record<string, string> = {}) {
  const res = await app().request(`/api/forms/${id}`, { headers }, env);
  const body = await res.json() as { success: boolean; data: Record<string, unknown> };
  return { res, body };
}

describe('GET /api/forms/:id (public serializer)', () => {
  // client/form.ts が state.formDef から読む全フィールド (378, 748-796, 854-872,
  // 1241 ほか)。ここに列挙されたキーが公開レスポンスから消えると LIFF が壊れる。
  // serializer の想定ではなくクライアントの実使用から逆算した回帰ガード
  const CLIENT_READ_FIELDS = [
    'id',
    'name',
    'description',
    'fields',
    'isActive',
    'ogTitle',
    'onSubmitMessageContent',
    'onSubmitWebhookUrl',
    'onSubmitWebhookFailMessage',
  ];

  test('every field the LIFF client reads is present in the public payload', async () => {
    currentRow = GAS_FORM_ROW;
    currentJukuSettings = null;
    const { res, body } = await getForm('form-1');
    expect(res.status).toBe(200);
    for (const key of CLIENT_READ_FIELDS) {
      expect(Object.keys(body.data)).toContain(key);
    }
  });

  test('gate form payload additionally carries onSubmitWebhookHeaders (client:866-868 reads it)', async () => {
    currentRow = GATE_FORM_ROW;
    const { body } = await getForm('form-2');
    for (const key of [...CLIENT_READ_FIELDS, 'onSubmitWebhookHeaders']) {
      expect(Object.keys(body.data)).toContain(key);
    }
  });

  test('GAS-style webhook: headers are not exposed and URL is reduced to origin', async () => {
    currentRow = GAS_FORM_ROW;
    const { body } = await getForm('form-1');
    expect('onSubmitWebhookHeaders' in body.data).toBe(false);
    expect(body.data.onSubmitWebhookUrl).toBe('https://script.google.com');
    expect(JSON.stringify(body)).not.toContain('super-secret');
    expect(JSON.stringify(body)).not.toContain('SECRET_DEPLOY_ID');
  });

  test('engagement-gate webhook: full URL and headers are preserved for the client', async () => {
    currentRow = GATE_FORM_ROW;
    const { body } = await getForm('form-2');
    expect(body.data.onSubmitWebhookUrl).toBe(
      'https://xh.example.com/api/engagement-gates/gate-123/verify',
    );
    expect(body.data.onSubmitWebhookHeaders).toBe('{"X-Api-Key":"xh-key"}');
  });

  test('gate-lookalike URL on a foreign host is NOT treated as a gate (headers stay hidden)', async () => {
    currentRow = EVIL_GATE_LOOKALIKE_ROW;
    const { body } = await getForm('form-3');
    expect('onSubmitWebhookHeaders' in body.data).toBe(false);
    expect(body.data.onSubmitWebhookUrl).toBe('https://evil.example.com');
    expect(JSON.stringify(body)).not.toContain('stolen-key');
  });

  test('same hostname but different origin (scheme/port) is NOT treated as a gate', async () => {
    for (const url of [
      'http://xh.example.com/api/engagement-gates/gate-123/verify',
      'https://xh.example.com:8443/api/engagement-gates/gate-123/verify',
    ]) {
      currentRow = { ...GATE_FORM_ROW, on_submit_webhook_url: url };
      const { body } = await getForm('form-2');
      expect('onSubmitWebhookHeaders' in body.data).toBe(false);
      expect(body.data.onSubmitWebhookUrl).not.toContain('/engagement-gates/');
    }
  });

  test('gate URL is not exposed when X_HARNESS_URL is unconfigured', async () => {
    currentRow = GATE_FORM_ROW;
    const envWithoutXh = { ...env, X_HARNESS_URL: undefined } as Env['Bindings'];
    const res = await app().request('/api/forms/form-2', {}, envWithoutXh);
    const body = await res.json() as { data: Record<string, unknown> };
    expect('onSubmitWebhookHeaders' in body.data).toBe(false);
    expect(body.data.onSubmitWebhookUrl).toBe('https://xh.example.com');
  });

  test('authenticated caller (SDK/MCP/admin) gets the full serializeForm shape', async () => {
    currentRow = GAS_FORM_ROW;
    const { body } = await getForm('form-1', { Authorization: 'Bearer staff-key' });
    expect(body.data.submitCount).toBe(3);
    expect(body.data.saveToMetadata).toBe(true);
    expect(body.data.onSubmitWebhookHeaders).toBe('{"Authorization":"Bearer super-secret"}');
    expect(body.data.onSubmitWebhookUrl).toBe(
      'https://script.google.com/macros/s/SECRET_DEPLOY_ID/exec',
    );
  });

  describe('isOpen (締切後 UX 追補)', () => {
    test('juku 未登録フォームの応答に isOpen を生やさないべき (後方互換)', async () => {
      currentRow = GAS_FORM_ROW;
      currentJukuSettings = null;
      const { body } = await getForm('form-1');
      expect('isOpen' in body.data).toBe(false);
    });

    test('juku 登録フォームは受付中なら isOpen=true を返すべき', async () => {
      currentRow = GAS_FORM_ROW;
      currentJukuSettings = { form_id: 'form-1', is_open: 1, cohort: '202610', round: 1 };
      const { body } = await getForm('form-1');
      expect(body.data.isOpen).toBe(true);
    });

    test('締切後は isOpen=false を返し、入力前に締切を判定できるべき', async () => {
      currentRow = GAS_FORM_ROW;
      currentJukuSettings = { form_id: 'form-1', is_open: 0, cohort: '202610', round: 1 };
      const { body } = await getForm('form-1');
      expect(body.data.isOpen).toBe(false);
    });

    test('認証済み応答 (serializeForm) の形は変えないべき', async () => {
      currentRow = GAS_FORM_ROW;
      currentJukuSettings = { form_id: 'form-1', is_open: 0, cohort: '202610', round: 1 };
      const { body } = await getForm('form-1', { Authorization: 'Bearer staff-key' });
      expect('isOpen' in body.data).toBe(false);
    });
  });

  test('invalid token falls back to the public shape (no secret leak)', async () => {
    currentRow = GAS_FORM_ROW;
    const { body } = await getForm('form-1', { Authorization: 'Bearer wrong-key' });
    expect('onSubmitWebhookHeaders' in body.data).toBe(false);
    expect(JSON.stringify(body)).not.toContain('super-secret');
  });
});

describe('フォーム定義の変更系は owner / admin 限定 (権限表 §3)', () => {
  const cases: Array<[string, 'POST' | 'PUT' | 'DELETE', string]> = [
    ['作成', 'POST', '/api/forms'],
    ['更新', 'PUT', '/api/forms/form-1'],
    ['削除', 'DELETE', '/api/forms/form-1'],
  ];

  test.each(cases)('staff は %s を実行できないべき', async (_name, method, path) => {
    const res = await app('staff').request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: method === 'DELETE' ? undefined : JSON.stringify({ name: 'フォーム' }),
    }, env);
    expect(res.status).toBe(403);
  });

  test('admin は削除できるべき', async () => {
    currentRow = GAS_FORM_ROW;
    const res = await app('admin').request('/api/forms/form-1', { method: 'DELETE' }, env);
    expect(res.status).toBe(200);
  });
});

describe('POST/PUT /api/forms name validation', () => {
  test('POST rejects whitespace-only name with 400', async () => {
    const res = await app().request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    }, env);
    expect(res.status).toBe(400);
  });

  test('PUT rejects whitespace-only name with 400', async () => {
    const res = await app().request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    }, env);
    expect(res.status).toBe(400);
  });

  test('POST stores the trimmed name', async () => {
    const res = await app().request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  新規フォーム  ' }),
    }, env);
    expect(res.status).toBe(201);
    const createMock = vi.mocked(db.createForm);
    const lastCall = createMock.mock.calls.at(-1);
    expect(lastCall?.[1]).toMatchObject({ name: '新規フォーム' });
  });

  test('PUT stores the trimmed name', async () => {
    const res = await app().request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '  新しい名前  ' }),
    }, env);
    expect(res.status).toBe(200);
    const updateMock = vi.mocked(db.updateForm);
    const lastCall = updateMock.mock.calls.at(-1);
    expect(lastCall?.[2]).toMatchObject({ name: '新しい名前' });
  });
});
