import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// juku 経路 (M1) のルート検証:
//   - PUT /api/juku/form-settings の requireRole と変更ガード
//   - GET/PUT /api/forms/:id/draft の所有者分離
//   - POST /api/forms/:id/submit の juku 分岐 (締切・検証・冪等)
//   - juku_form_settings 未登録フォームの回帰ゼロ

interface Claim {
  key: string;
  form_id: string;
  line_user_id: string | null;
  form_submission_id: string | null;
  response: string | null;
  created_at: string;
}

const state = {
  settings: null as Record<string, unknown> | null,
  claims: [] as Claim[],
  submissions: [] as Array<{ id: string; form_id: string; idempotency_key: string | null }>,
  drafts: [] as Array<{ form_id: string; line_user_id: string; data: string; section_index: number | null }>,
  submissionCount: 0,
  verifiedUserId: null as string | null,
  formActive: true,
  application: null as Record<string, unknown> | null,
  transitionApplied: true,
  tagPendingClaimed: true,
  lastTransition: null as Record<string, unknown> | null,
  friends: [{ id: 'friend-1', line_user_id: 'U1', line_account_id: 'acc-1', display_name: '高木' }],
  upsertError: null as Error | null,
  // ── 説明会 integrity / 同期設定 (C3) ──
  formSettingsList: [] as Array<Record<string, unknown>>,
  seminarRows: [] as Array<Record<string, unknown>>,
  /** juku_seminar_sync_config を持つ OA (1 取り込み元 = 1 OA の原子性) */
  seminarConfigOwner: null as string | null,
  seminarConfigValue: null as string | null,
  rederived: [] as Array<{ accountId: string; targets: unknown[] }>,
  rederiveError: null as Error | null,
};

const FIELDS = JSON.stringify([
  { type: 'section', name: '_s1', label: '基本情報' },
  { type: 'text', name: 'applicant_name', label: 'お名前', required: true },
  {
    type: 'checkbox',
    name: 'consent',
    label: '同意',
    required: true,
    requireAll: true,
    options: ['同意する'],
  },
]);

const FORM_ROW = {
  id: 'form-1',
  name: '応募フォーム',
  description: null,
  fields: FIELDS,
  on_submit_tag_id: null,
  on_submit_scenario_id: null,
  on_submit_message_type: null,
  on_submit_message_content: null,
  on_submit_webhook_url: null,
  on_submit_webhook_headers: null,
  on_submit_webhook_fail_message: null,
  save_to_metadata: 0,
  is_active: 1,
  submit_count: 0,
  og_title: null,
  og_description: null,
  og_image_url: null,
  disable_reward_resolution: 1,
  created_at: '2026-07-01T00:00:00.000+09:00',
  updated_at: '2026-07-01T00:00:00.000+09:00',
};

// juku 未登録フォームの回帰用。fields は既存フォーム相当 (section なし・単純な必須のみ)
const LEGACY_FORM_ROW = {
  ...FORM_ROW,
  id: 'form-legacy',
  name: '既存アンケート',
  fields: '[{"name":"q1","label":"Q1","type":"text"}]',
  disable_reward_resolution: 0,
};

const runJukuIntakeMock = vi.fn(async (_env: unknown, input: { formSubmissionId: string }) => ({
  application: { id: `app-for-${input.formSubmissionId}` },
  failures: [],
}));
vi.mock('../services/juku-intake.js', () => ({
  runJukuIntake: (...args: unknown[]) => runJukuIntakeMock(...(args as [never, never])),
}));

vi.mock('../services/liff-auth.js', () => ({
  verifyCallerLineUserId: async () => state.verifiedUserId,
}));

// 名前導出は本物を使い、付与だけ差し替える (タグ名の契約もあわせて検証するため)
const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
vi.mock('../services/juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
  };
});

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getFormById: vi.fn(async (_db: unknown, id: string) => {
      if (id === 'form-1') return { ...FORM_ROW, is_active: state.formActive ? 1 : 0 };
      if (id === 'form-legacy') return { ...LEGACY_FORM_ROW, is_active: state.formActive ? 1 : 0 };
      return null;
    }),
    getLineAccountById: vi.fn(async (_db: unknown, id: string) =>
      id === 'acc-1' ? { id: 'acc-1', channel_access_token: 'token' } : null,
    ),
    getJukuFormSettings: vi.fn(async () => state.settings),
    getJukuFormSettingsList: vi.fn(async () => state.formSettingsList),
    getJukuSeminarRegistrationById: vi.fn(
      async (_db: unknown, id: string) => state.seminarRows.find((row) => row.id === id) ?? null,
    ),
    clearJukuSeminarIntegrityError: vi.fn(
      async (_db: unknown, id: string, expectedError: string) => {
        const row = state.seminarRows.find((r) => r.id === id);
        // 表示後に同期が追記していたら 0 行 (未確認イベントを消さない CAS)
        if (!row || row.integrity_error !== expectedError) return { applied: false };
        row.integrity_error = null;
        return { applied: true };
      },
    ),
    rederiveJukuMilestones: vi.fn(
      async (_db: unknown, accountId: string, targets: unknown[]) => {
        if (state.rederiveError) throw state.rederiveError;
        state.rederived.push({ accountId, targets });
        return { deleted: 0, written: 0, unresolved: 0, statements: targets.length };
      },
    ),
    // 条件付き単文の SQL 意味論は packages/db 側 (実 SQLite) が検証する。
    // ここでは「0 行 = 409」の分岐だけを再現する
    saveJukuSeminarSyncConfig: vi.fn(
      async (_db: unknown, input: { lineAccountId: string; value: string }) => {
        if (state.seminarConfigOwner !== null && state.seminarConfigOwner !== input.lineAccountId) {
          return { applied: false };
        }
        state.seminarConfigOwner = input.lineAccountId;
        state.seminarConfigValue = input.value;
        return { applied: true };
      },
    ),
    // 配席の値域検証がクラスマスタを引く
    listJukuClasses: vi.fn(async () => [
      { cohort: '202610', code: 'A1', weekday_time: '月曜12:00', schedule: '10/5', capacity: 4 },
    ]),
    // UPDATE 文の WHERE 条件 (同一性が変わらない OR 応募ゼロ) をそのまま写す
    upsertJukuFormSettings: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      if (state.upsertError) throw state.upsertError;
      const existing = state.settings;
      if (existing) {
        const identityUnchanged =
          existing.line_account_id === input.lineAccountId &&
          existing.cohort === input.cohort &&
          existing.round === input.round;
        if (!identityUnchanged && state.submissionCount > 0) {
          return { ok: false as const, reason: 'identity_locked' as const };
        }
      }
      state.settings = {
        form_id: input.formId,
        line_account_id: input.lineAccountId,
        cohort: input.cohort,
        round: input.round,
        is_open: input.isOpen ? 1 : 0,
      };
      return { ok: true as const, row: state.settings };
    }),
    getJukuFriendByLineUserId: vi.fn(async (_db: unknown, lineUserId: string, accountId: string) =>
      state.friends.find((f) => f.line_user_id === lineUserId && f.line_account_id === accountId) ??
      null,
    ),
    getJukuIdempotencyKey: vi.fn(
      async (_db: unknown, key: string) => state.claims.find((c) => c.key === key) ?? null,
    ),
    claimJukuIdempotencyKey: vi.fn(
      async (_db: unknown, input: { key: string; formId: string; lineUserId: string | null }) => {
        if (state.claims.some((c) => c.key === input.key)) return false;
        state.claims.push({
          key: input.key,
          form_id: input.formId,
          line_user_id: input.lineUserId,
          form_submission_id: null,
          response: null,
          created_at: new Date().toISOString(),
        });
        return true;
      },
    ),
    fillJukuIdempotencyLineUserId: vi.fn(async (_db: unknown, key: string, userId: string) => {
      const claim = state.claims.find((c) => c.key === key);
      if (claim && claim.line_user_id === null) claim.line_user_id = userId;
    }),
    attachSubmissionToJukuIdempotencyKey: vi.fn(
      async (_db: unknown, key: string, submissionId: string) => {
        const claim = state.claims.find((c) => c.key === key);
        if (claim) claim.form_submission_id = submissionId;
      },
    ),
    saveJukuIdempotencyResponse: vi.fn(async (_db: unknown, key: string, response: string) => {
      const claim = state.claims.find((c) => c.key === key);
      if (claim) claim.response = response;
    }),
    getFormSubmissionByIdempotencyKey: vi.fn(async (_db: unknown, formId: string, key: string) =>
      state.submissions.find((s) => s.form_id === formId && s.idempotency_key === key) ?? null,
    ),
    createFormSubmission: vi.fn(
      async (_db: unknown, input: { formId: string; idempotencyKey?: string | null }) => {
        const row = {
          id: `sub-${state.submissions.length + 1}`,
          form_id: input.formId,
          friend_id: null,
          data: '{}',
          created_at: '2026-07-29T00:00:00.000+09:00',
          idempotency_key: input.idempotencyKey ?? null,
        };
        state.submissions.push(row);
        return row;
      },
    ),
    getJukuApplicationWithAnswers: vi.fn(async () => state.application),
    applyJukuTransition: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.lastTransition = input;
      if (state.transitionApplied && state.application) {
        state.application = {
          ...state.application,
          status: input.toStatus,
          rev: 'rev-next',
          class_code: (input.effects as Record<string, boolean>).setClassCode
            ? input.classCode
            : state.application.class_code,
        };
      }
      // pending INSERT の meta.changes 由来。呼び出し側が existedBefore に反転する
      return {
        applied: state.transitionApplied,
        tagPendingClaimed: state.transitionApplied && state.tagPendingClaimed,
      };
    }),
    ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
    getJukuFormDraft: vi.fn(async (_db: unknown, formId: string, lineUserId: string) =>
      state.drafts.find((d) => d.form_id === formId && d.line_user_id === lineUserId) ?? null,
    ),
    upsertJukuFormDraft: vi.fn(
      async (
        _db: unknown,
        input: { formId: string; lineUserId: string; data: string; sectionIndex: number | null },
      ) => {
        const existing = state.drafts.find(
          (d) => d.form_id === input.formId && d.line_user_id === input.lineUserId,
        );
        if (existing) {
          existing.data = input.data;
          existing.section_index = input.sectionIndex;
          return;
        }
        state.drafts.push({
          form_id: input.formId,
          line_user_id: input.lineUserId,
          data: input.data,
          section_index: input.sectionIndex,
        });
      },
    ),
  };
});

const { forms } = await import('./forms.js');
const { juku } = await import('./juku.js');
const db = await import('@line-crm/db');

const env = { DB: {} as D1Database, API_KEY: 'env-key' } as Env['Bindings'];

function app(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: 'Staff', role });
    await next();
  });
  a.route('/', forms);
  a.route('/', juku);
  return a;
}

const JUKU_SETTINGS = {
  form_id: 'form-1',
  line_account_id: 'acc-1',
  cohort: '202610',
  round: 1,
  is_open: 1,
};

const VALID_ANSWERS = { applicant_name: '高木 花子', consent: ['同意する'] };

function submit(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  formId = 'form-1',
) {
  return app().request(
    `/api/forms/${formId}/submit`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    env,
  );
}

beforeEach(() => {
  state.settings = null;
  state.claims = [];
  state.submissions = [];
  state.drafts = [];
  state.submissionCount = 0;
  state.verifiedUserId = 'U1';
  state.formActive = true;
  state.upsertError = null;
  state.application = null;
  state.transitionApplied = true;
  state.tagPendingClaimed = true;
  state.lastTransition = null;
  attachFunnelTagMock.mockClear();
  attachFunnelTagMock.mockImplementation(async () => ({ added: true }));
  runJukuIntakeMock.mockClear();
  vi.mocked(db.createFormSubmission).mockClear();
});

describe('PUT /api/juku/form-settings', () => {
  const bodyOf = (overrides: Record<string, unknown> = {}) => ({
    formId: 'form-1',
    lineAccountId: 'acc-1',
    cohort: '202610',
    round: 1,
    isOpen: true,
    ...overrides,
  });

  function putSettings(body: Record<string, unknown>, role: 'owner' | 'admin' | 'staff' = 'owner') {
    return app(role).request(
      '/api/juku/form-settings',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      env,
    );
  }

  test('staff ロールでは 403 になるべき', async () => {
    const res = await putSettings(bodyOf(), 'staff');
    expect(res.status).toBe(403);
  });

  test('owner は登録でき、締切は is_open で切り替えられるべき', async () => {
    expect((await putSettings(bodyOf())).status).toBe(200);
    expect(state.settings).toMatchObject({ cohort: '202610', round: 1, is_open: 1 });

    const res = await putSettings(bodyOf({ isOpen: false }));
    expect(res.status).toBe(200);
    expect(state.settings).toMatchObject({ is_open: 0 });
  });

  test('必須項目が欠けていれば 400 になるべき', async () => {
    expect((await putSettings(bodyOf({ cohort: '  ' }))).status).toBe(400);
    expect((await putSettings(bodyOf({ round: 0 }))).status).toBe(400);
    expect((await putSettings(bodyOf({ round: 1.5 }))).status).toBe(400);
  });

  test('isOpen は明示の boolean を要求すべき (受付開閉を既定値で決めない)', async () => {
    const { isOpen: _omitted, ...withoutIsOpen } = bodyOf();
    expect((await putSettings(withoutIsOpen)).status).toBe(400);
    expect((await putSettings(bodyOf({ isOpen: 'true' }))).status).toBe(400);
    expect((await putSettings(bodyOf({ isOpen: null }))).status).toBe(400);
  });

  test('存在しないフォーム・アカウントは 404 になるべき', async () => {
    expect((await putSettings(bodyOf({ formId: 'form-x' }))).status).toBe(404);
    expect((await putSettings(bodyOf({ lineAccountId: 'acc-x' }))).status).toBe(404);
  });

  test('応募があるフォームの期・ラウンド変更は 400、受付停止のみ許可すべき', async () => {
    await putSettings(bodyOf());
    state.submissionCount = 3;

    const changed = await putSettings(bodyOf({ round: 2 }));
    expect(changed.status).toBe(400);

    const closed = await putSettings(bodyOf({ isOpen: false }));
    expect(closed.status).toBe(200);
  });

  test('同じ期・ラウンドに別フォームを登録したら 409 になるべき', async () => {
    state.upsertError = new Error('D1_ERROR: UNIQUE constraint failed: juku_form_settings.cohort');
    const res = await putSettings(bodyOf());
    expect(res.status).toBe(409);
  });
});

describe('GET/PUT /api/forms/:id/draft', () => {
  function draftRequest(method: 'GET' | 'PUT', body?: Record<string, unknown>) {
    return app().request(
      '/api/forms/form-1/draft',
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
  }

  test('juku 未登録フォームでは 404 になるべき', async () => {
    const res = await draftRequest('GET');
    expect(res.status).toBe(404);
  });

  test('ID トークンを検証できない呼び出しは 401 になるべき', async () => {
    state.settings = JUKU_SETTINGS;
    state.verifiedUserId = null;
    expect((await draftRequest('GET')).status).toBe(401);
    expect((await draftRequest('PUT', { data: {}, sectionIndex: 0 })).status).toBe(401);
  });

  test('保存したドラフトを本人が再開できるべき', async () => {
    state.settings = JUKU_SETTINGS;
    const put = await draftRequest('PUT', { data: { applicant_name: '高木' }, sectionIndex: 2 });
    expect(put.status).toBe(200);

    const res = await draftRequest('GET');
    const body = (await res.json()) as { data: { data: Record<string, unknown>; sectionIndex: number } };
    expect(body.data.data).toEqual({ applicant_name: '高木' });
    expect(body.data.sectionIndex).toBe(2);
  });

  test('他人の ID トークンでは相手のドラフトを読めないべき', async () => {
    state.settings = JUKU_SETTINGS;
    await draftRequest('PUT', { data: { applicant_name: '高木' }, sectionIndex: 2 });

    state.verifiedUserId = 'U-other';
    const res = await draftRequest('GET');
    const body = (await res.json()) as { data: unknown };
    expect(body.data).toBeNull();
  });
});

describe('POST /api/forms/:id/submit — juku 経路', () => {
  beforeEach(() => {
    state.settings = JUKU_SETTINGS;
  });

  test('受付中なら 201 で応募受付まで進むべき', async () => {
    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(201);
    expect(runJukuIntakeMock).toHaveBeenCalledTimes(1);

    const created = vi.mocked(db.createFormSubmission).mock.calls[0][1];
    expect(created.idempotencyKey).toBe('key-1');
    expect(created.friendId).toBe('friend-1');
  });

  test('締切後 (is_open=0) の送信は 403 で締切文言を返すべき', async () => {
    state.settings = { ...JUKU_SETTINGS, is_open: 0 };
    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('受付は終了');
    expect(runJukuIntakeMock).not.toHaveBeenCalled();
  });

  test('LIFF を迂回した直接 POST でもサーバー側検証が効くべき', async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['requireAll 未達', 'key-require-all', { applicant_name: '高木', consent: [] }],
      ['未知キー', 'key-unknown', { ...VALID_ANSWERS, friendId: 'friend-999' }],
      ['型不正', 'key-type', { ...VALID_ANSWERS, consent: '同意する' }],
      ['選択肢外', 'key-option', { ...VALID_ANSWERS, consent: ['同意しない'] }],
      ['必須未入力', 'key-required', { ...VALID_ANSWERS, applicant_name: '' }],
    ];
    for (const [name, key, data] of cases) {
      state.claims = [];
      const res = await submit({ data }, { 'Idempotency-Key': key });
      expect(res.status, name).toBe(400);
    }
    expect(runJukuIntakeMock).not.toHaveBeenCalled();
  });

  test('同じ冪等キーの再送は保存済みの応答をそのまま返すべき', async () => {
    const first = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    const firstBody = await first.json();

    const second = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(firstBody);
    expect(state.submissions).toHaveLength(1);
    expect(runJukuIntakeMock).toHaveBeenCalledTimes(1);
  });

  test('締切後でも受付済み送信の再送は締切で弾かれないべき', async () => {
    await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    state.settings = { ...JUKU_SETTINGS, is_open: 0 };

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(201);
    expect(state.submissions).toHaveLength(1);
  });

  test('応答喪失後の再送は保存済み submission から intake を再開すべき', async () => {
    await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    // 応答保存の前に落ちた状態を再現
    state.claims[0].response = null;

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(201);
    expect(state.submissions).toHaveLength(1);
    expect(runJukuIntakeMock).toHaveBeenCalledTimes(2);
  });

  test('先行リクエストが実行中の並行送信は 409 + Retry-After を返すべき', async () => {
    // claim だけが存在し submission がまだ無い = 先行が実行中
    state.claims.push({
      key: 'key-1',
      form_id: 'form-1',
      line_user_id: 'U1',
      form_submission_id: null,
      response: null,
      created_at: new Date().toISOString(),
    });

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(409);
    expect(res.headers.get('Retry-After')).toBe('3');
    expect(state.submissions).toHaveLength(0);
  });

  test('別フォームのキーを提示しても他人の回答に到達しないべき', async () => {
    state.claims.push({
      key: 'key-1',
      form_id: 'form-other',
      line_user_id: 'U1',
      form_submission_id: null,
      response: '{"success":true}',
      created_at: new Date().toISOString(),
    });

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(409);
  });

  test('別の利用者が同じキーを提示したら 409 になるべき', async () => {
    state.claims.push({
      key: 'key-1',
      form_id: 'form-1',
      line_user_id: 'U-other',
      form_submission_id: null,
      response: '{"success":true}',
      created_at: new Date().toISOString(),
    });

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(409);
  });

  test('検証不能で受け付けたキーは、検証成功の再送でも 409 にならないべき', async () => {
    state.verifiedUserId = null;
    await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(state.submissions).toHaveLength(1);

    state.verifiedUserId = 'U1';
    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(201);
    expect(state.claims[0].line_user_id).toBe('U1');
  });

  test('ID トークンを検証できない送信は未紐づけ応募として受け付けるべき', async () => {
    state.verifiedUserId = null;
    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(res.status).toBe(201);
    expect(vi.mocked(db.createFormSubmission).mock.calls[0][1].friendId).toBeNull();
  });

  test('クライアントが申告した friendId は紐づけに使われないべき', async () => {
    state.verifiedUserId = null;
    const res = await submit(
      { data: VALID_ANSWERS, friendId: 'friend-1', lineUserId: 'U1' },
      { 'Idempotency-Key': 'key-1' },
    );
    expect(res.status).toBe(201);
    expect(vi.mocked(db.createFormSubmission).mock.calls[0][1].friendId).toBeNull();
  });

  test('Idempotency-Key ヘッダが無くても受付を拒否しないべき', async () => {
    const res = await submit({ data: VALID_ANSWERS });
    expect(res.status).toBe(201);
    expect(state.claims).toHaveLength(1);
  });

  test('同一キーの 2 連送信が並行しても submission は 1 件だけであるべき', async () => {
    const [a, b] = await Promise.all([
      submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' }),
      submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' }),
    ]);

    // claim の INSERT を勝ち取った側だけが本処理に進む。負けた側は先行の応答を
    // 返す (201) か、先行が実行中なら 409。いずれにせよ二重受付は起きない
    expect(state.claims).toHaveLength(1);
    expect(state.submissions).toHaveLength(1);
    expect(runJukuIntakeMock.mock.calls.length).toBeLessThanOrEqual(2);
    for (const res of [a, b]) {
      expect([201, 409]).toContain(res.status);
    }
    expect([a.status, b.status]).toContain(201);
  });

  test('60 秒を超えた claim は引き継いで受付を完了すべき', async () => {
    state.claims.push({
      key: 'key-1',
      form_id: 'form-1',
      line_user_id: 'U1',
      form_submission_id: null,
      response: null,
      created_at: new Date(Date.now() - 61_000).toISOString(),
    });

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });

    expect(res.status).toBe(201);
    expect(state.submissions).toHaveLength(1);
    expect(runJukuIntakeMock).toHaveBeenCalledTimes(1);
  });

  test('stale 引き継ぎでは claim の本人性を新しい回答に流用しないべき', async () => {
    // 復元 (保存済み submission の再開) と違い、ここで保存するのは今回の
    // リクエストの回答。検証できない呼び出しに他人の friend を紐づけない
    state.claims.push({
      key: 'key-1',
      form_id: 'form-1',
      line_user_id: 'U1',
      form_submission_id: null,
      response: null,
      created_at: new Date(Date.now() - 61_000).toISOString(),
    });
    state.verifiedUserId = null;

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });

    expect(res.status).toBe(201);
    expect(vi.mocked(db.createFormSubmission).mock.calls[0][1].friendId).toBeNull();
    const intakeArgs = runJukuIntakeMock.mock.calls.at(-1)![1] as unknown as {
      friendId: string | null;
      lineUserId: string | null;
    };
    expect(intakeArgs.friendId).toBeNull();
    expect(intakeArgs.lineUserId).toBeNull();
  });

  test('stale 引き継ぎでも検証を通らない回答は保存しないべき', async () => {
    state.claims.push({
      key: 'key-1',
      form_id: 'form-1',
      line_user_id: 'U1',
      form_submission_id: null,
      response: null,
      created_at: new Date(Date.now() - 61_000).toISOString(),
    });

    const res = await submit(
      { data: { applicant_name: '', consent: [] } },
      { 'Idempotency-Key': 'key-1' },
    );

    expect(res.status).toBe(400);
    expect(state.submissions).toHaveLength(0);
  });

  test('復元時に再検証できなくても claim の本人性で friend を解決すべき', async () => {
    await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    expect(vi.mocked(db.createFormSubmission).mock.calls[0][1].friendId).toBe('friend-1');
    // 応答保存前に落ちた状態を再現し、再送時は verify API が落ちているとする
    state.claims[0].response = null;
    state.verifiedUserId = null;

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });

    expect(res.status).toBe(201);
    const intakeArgs = runJukuIntakeMock.mock.calls.at(-1)![1] as unknown as {
      friendId: string | null;
      lineUserId: string | null;
    };
    expect(intakeArgs.friendId).toBe('friend-1');
    expect(intakeArgs.lineUserId).toBe('U1');
  });

  test('フォーム無効化後でも受付済み送信の再送は復元できるべき', async () => {
    await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });
    state.formActive = false;

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-1' });

    expect(res.status).toBe(201);
    expect(state.submissions).toHaveLength(1);
  });

  test('フォーム無効化後の新規送信は 400 になるべき', async () => {
    state.formActive = false;

    const res = await submit({ data: VALID_ANSWERS }, { 'Idempotency-Key': 'key-new' });

    expect(res.status).toBe(400);
    expect(state.submissions).toHaveLength(0);
  });
});

describe('POST /api/forms/:id/submit — juku 未登録フォームの回帰', () => {
  test('juku 経路に入らず従来どおり保存されるべき', async () => {
    state.settings = null;
    const res = await submit({ data: { q1: 'なんでも' } }, {}, 'form-legacy');

    expect(res.status).toBe(201);
    expect(runJukuIntakeMock).not.toHaveBeenCalled();
    expect(state.claims).toHaveLength(0);
    // 冪等キーは NULL のまま (部分 UNIQUE の対象外)
    expect(vi.mocked(db.createFormSubmission).mock.calls[0][1].idempotencyKey).toBeUndefined();
  });

  test('必須未入力でも従来の検証規則のまま (juku の厳格検証を適用しない)', async () => {
    state.settings = null;
    // 未登録フォームには従来の必須検証だけが効く。未知キーは従来どおり通す
    const res = await submit({ data: { q1: '回答', unknown_key: 'x' } }, {}, 'form-legacy');
    expect(res.status).toBe(201);
  });

  test('連続送信が 2 件とも保存されるべき', async () => {
    state.settings = null;
    expect((await submit({ data: { q1: '1 回目' } }, {}, 'form-legacy')).status).toBe(201);
    expect((await submit({ data: { q1: '2 回目' } }, {}, 'form-legacy')).status).toBe(201);
    expect(state.submissions).toHaveLength(2);
    expect(state.submissions.every((s) => s.idempotency_key === null)).toBe(true);
  });
});


// ─── 遷移 API (§4.1 / §4.2) ─────────────────────────────────────────────────

function makeApplication(overrides: Record<string, unknown> = {}) {
  return {
    id: 'app-1',
    line_account_id: 'acc-1',
    cohort: '202610',
    round: 1,
    form_submission_id: 'sub-1',
    friend_id: 'friend-1',
    status: 'screening',
    rejection_reason: null,
    class_code: null,
    waitlist_rank: null,
    duplicate_cleared: 0,
    rev: 'rev-1',
    confirmation_status: 'sent',
    answers: JSON.stringify({ waitlist_opt: '希望する' }),
    ...overrides,
  };
}

function transition(
  body: Record<string, unknown>,
  role: 'owner' | 'admin' | 'staff' = 'staff',
) {
  return app(role).request(
    '/api/juku/applications/app-1/transition',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env,
  );
}

describe('GET /api/juku/transitions/:id', () => {
  test('存在しない応募は 404 になるべき', async () => {
    state.application = null;
    const res = await app().request('/api/juku/transitions/app-1', {}, env);
    expect(res.status).toBe(404);
  });

  test('選考中の許可遷移を返すべき', async () => {
    state.application = makeApplication();
    const res = await app().request('/api/juku/transitions/app-1', {}, env);
    const body = (await res.json()) as {
      data: { transitions: Array<{ action: string; to: string; allowed: boolean }> };
    };
    const actions = body.data.transitions.map((t) => t.action).sort();
    expect(actions).toEqual(['accept', 'reject', 'waitlist', 'withdraw']);
  });

  test('当選と落選には必要な入力が示されるべき', async () => {
    state.application = makeApplication();
    const res = await app().request('/api/juku/transitions/app-1', {}, env);
    const body = (await res.json()) as {
      data: { transitions: Array<Record<string, unknown>> };
    };
    const accept = body.data.transitions.find((t) => t.action === 'accept')!;
    const reject = body.data.transitions.find((t) => t.action === 'reject')!;
    expect(accept.requiresClassCode).toBe(true);
    expect(reject.requiresRejectionReason).toBe(true);
  });

  test('補欠を希望しない応募は補欠化を選べないべき', async () => {
    state.application = makeApplication({
      answers: JSON.stringify({ waitlist_opt: '希望しない' }),
    });
    const res = await app().request('/api/juku/transitions/app-1', {}, env);
    const body = (await res.json()) as {
      data: { transitions: Array<Record<string, unknown>> };
    };
    const waitlist = body.data.transitions.find((t) => t.action === 'waitlist')!;
    expect(waitlist.allowed).toBe(false);
    expect(waitlist.blockedReason).toContain('希望しない');
  });

  test('終端状態では選べる遷移が無いべき', async () => {
    state.application = makeApplication({ status: 'withdrawn' });
    const res = await app().request('/api/juku/transitions/app-1', {}, env);
    const body = (await res.json()) as { data: { transitions: unknown[] } };
    expect(body.data.transitions).toEqual([]);
  });
});

describe('POST /api/juku/applications/:id/transition', () => {
  test('expectedRev が無ければ 400 になるべき', async () => {
    state.application = makeApplication();
    const res = await transition({ action: 'screen' });
    expect(res.status).toBe(400);
  });

  test('staff でも通常遷移は実行できるべき', async () => {
    state.application = makeApplication({ status: 'applied' });
    const res = await transition({ action: 'screen', expectedRev: 'rev-1' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string } };
    expect(body.data.status).toBe('screening');
  });

  test('定義外の遷移は 400 で拒否すべき', async () => {
    state.application = makeApplication({ status: 'rejected' });
    const res = await transition({ action: 'accept', expectedRev: 'rev-1', classCode: 'A1' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_transition');
  });

  test('当選は配席が無ければ 400 になるべき', async () => {
    state.application = makeApplication();
    const res = await transition({ action: 'accept', expectedRev: 'rev-1' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('seat_required');
  });

  test('落選は理由区分が無ければ 400 になるべき', async () => {
    state.application = makeApplication();
    const res = await transition({ action: 'reject', expectedRev: 'rev-1' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('rejection_reason_required');
  });

  test('補欠を希望しない応募の補欠化は 400 で拒否すべき', async () => {
    state.application = makeApplication({
      answers: JSON.stringify({ waitlist_opt: '希望しない' }),
    });
    const res = await transition({ action: 'waitlist', expectedRev: 'rev-1' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('waitlist_opt_out');
  });

  test('配席つきの当選は付随処理を伴って適用されるべき', async () => {
    state.application = makeApplication();
    const res = await transition({ action: 'accept', expectedRev: 'rev-1', classCode: 'A1' });
    expect(res.status).toBe(200);
    expect(state.lastTransition).toMatchObject({
      toStatus: 'accepted',
      classCode: 'A1',
      effects: expect.objectContaining({ setClassCode: true }),
    });
  });

  test('楽観競合は 409 で最新状態を返すべき', async () => {
    state.application = makeApplication({ status: 'applied' });
    state.transitionApplied = false;
    const res = await transition({ action: 'screen', expectedRev: 'stale' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; data: { status: string } };
    expect(body.code).toBe('conflict');
    expect(body.data.status).toBe('applied');
  });

  describe('任意遷移 (adminTarget)', () => {
    test('staff は実行できないべき', async () => {
      state.application = makeApplication({ status: 'rejected' });
      const res = await transition(
        { adminTarget: 'screening', reason: '選考やり直し', expectedRev: 'rev-1' },
        'staff',
      );
      expect(res.status).toBe(403);
    });

    test('owner は遷移表をバイパスできるべき', async () => {
      state.application = makeApplication({ status: 'rejected' });
      const res = await transition(
        { adminTarget: 'screening', reason: '選考やり直し', expectedRev: 'rev-1' },
        'owner',
      );
      expect(res.status).toBe(200);
      expect(state.lastTransition).toMatchObject({ toStatus: 'screening', reason: '選考やり直し' });
    });

    test('理由が無ければ 400 になるべき', async () => {
      state.application = makeApplication({ status: 'rejected' });
      const res = await transition(
        { adminTarget: 'screening', expectedRev: 'rev-1' },
        'owner',
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('reason_required');
    });

    test('バイパスしても配席・落選理由のガードは維持すべき', async () => {
      state.application = makeApplication({ status: 'rejected' });
      const noSeat = await transition(
        { adminTarget: 'accepted', reason: 'やり直し', expectedRev: 'rev-1' },
        'owner',
      );
      expect(((await noSeat.json()) as { code: string }).code).toBe('seat_required');

      state.application = makeApplication({ status: 'confirmed' });
      const noReason = await transition(
        { adminTarget: 'rejected', reason: '誤操作の回復', expectedRev: 'rev-1' },
        'owner',
      );
      expect(((await noReason.json()) as { code: string }).code).toBe(
        'rejection_reason_required',
      );
    });
  });

  // 集客ファネルのタグ付与フック (ファネル実装要件定義書 §5.3)
  describe('機械導出タグの付与', () => {
    test('遷移バッチに pending を同梱し、成功後に付与を完遂すべき', async () => {
      state.application = makeApplication({ status: 'screening' });

      const res = await transition({ action: 'waitlist', expectedRev: 'rev-1' });

      expect(res.status).toBe(200);
      expect(state.lastTransition?.tagEffect).toEqual({
        friendId: 'friend-1',
        tagId: 'tag:塾202610_補欠',
      });
      expect(attachFunnelTagMock).toHaveBeenCalledWith(
        expect.anything(),
        'friend-1',
        'tag:塾202610_補欠',
        // バッチが pending を作った = 自分の意図なので existedBefore=false
        expect.objectContaining({ claimed: { existedBefore: false } }),
      );
    });

    test('以前からの pending が残っていた場合は existedBefore=true で渡すべき', async () => {
      state.application = makeApplication({ status: 'screening' });
      state.tagPendingClaimed = false;

      await transition({ action: 'waitlist', expectedRev: 'rev-1' });

      expect(attachFunnelTagMock).toHaveBeenCalledWith(
        expect.anything(),
        'friend-1',
        'tag:塾202610_補欠',
        expect.objectContaining({ claimed: { existedBefore: true } }),
      );
    });

    test('friend 未紐づけの応募では pending を積まないべき', async () => {
      state.application = makeApplication({ status: 'screening', friend_id: null });

      const res = await transition({ action: 'waitlist', expectedRev: 'rev-1' });

      // 経験の記録は同バッチの activity_log が担い、紐づけ時に遡及付与される
      expect(res.status).toBe(200);
      expect(state.lastTransition?.tagEffect).toBeNull();
      expect(attachFunnelTagMock).not.toHaveBeenCalled();
    });

    test('段タグを持たない遷移では pending を積まないべき', async () => {
      state.application = makeApplication({ status: 'applied' });

      await transition({ action: 'screen', expectedRev: 'rev-1' });

      expect(state.lastTransition?.tagEffect).toBeNull();
      expect(attachFunnelTagMock).not.toHaveBeenCalled();
    });

    test('楽観競合ではタグを付けないべき', async () => {
      state.application = makeApplication({ status: 'screening' });
      state.transitionApplied = false;

      const res = await transition({ action: 'waitlist', expectedRev: 'stale' });

      expect(res.status).toBe(409);
      expect(attachFunnelTagMock).not.toHaveBeenCalled();
    });

    test('タグ付与の失敗は 500 にせず warnings で返すべき', async () => {
      state.application = makeApplication({ status: 'screening' });
      attachFunnelTagMock.mockImplementation(async () => {
        throw new Error('tag attach failed');
      });

      const res = await transition({ action: 'waitlist', expectedRev: 'rev-1' });

      // 遷移本体はコミット済み。再試行は競合を招くだけで、完遂は自己修復が保証する
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; warnings: string[] };
      expect(body.success).toBe(true);
      expect(body.warnings).toHaveLength(1);
    });
  });
});

// ─── C3: 説明会 integrity と同期設定 ─────────────────────────────────────────

/**
 * 生 SQL で integrity 一覧を引く経路用の DB。
 * 既存テストの env.DB は `{}` なので、この経路だけ差し替える。
 */
function seminarDb(): D1Database {
  const bound = (sql: string, params: unknown[]) => ({
    async first() {
      return null;
    },
    async all<T>() {
      if (sql.includes('FROM juku_seminar_registrations')) {
        return { results: state.seminarRows.filter((row) => row.integrity_error !== null) as T[] };
      }
      return { results: [] as T[] };
    },
    async run() {
      return { meta: { changes: 1 } };
    },
  });

  return {
    prepare(sql: string) {
      // bind なしの prepare().all() も D1 では成立するので両方受ける
      return { ...bound(sql, []), bind: (...params: unknown[]) => bound(sql, params) };
    },
  } as unknown as D1Database;
}

const seminarEnv = { ...env, DB: seminarDb() } as Env['Bindings'];

const ID_CHANGED_ERROR = JSON.stringify([
  {
    type: 'line_user_id_changed',
    detail: { previousLineUserId: 'U1', lineUserId: 'U2', cohort: '202610', previousCohort: '202610' },
    detectedAt: '2026-08-10T09:00:00.000+09:00',
  },
]);

const REGRESSION_ERROR = JSON.stringify([
  {
    type: 'attended_regression',
    detail: { previousAttendedAt: '2026-09-01T10:30:00.000+09:00', lineUserId: 'U2', cohort: '202610' },
    detectedAt: '2026-08-10T09:00:00.000+09:00',
  },
]);

function seminarRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'reg-1',
    line_account_id: 'acc-1',
    external_id: 'ext-1',
    line_user_id: 'U2',
    friend_id: null,
    cohort: '202610',
    session_id: 'sess-1',
    session_date: '2026-09-01',
    integrity_error: ID_CHANGED_ERROR,
    synced_at: '2026-08-10T09:00:00.000+09:00',
    ...overrides,
  };
}

beforeEach(() => {
  state.formSettingsList = [];
  state.seminarRows = [];
  state.seminarConfigOwner = null;
  state.seminarConfigValue = null;
  state.rederived = [];
  state.rederiveError = null;
});

describe('GET /api/juku/integrity — 説明会セクション (§10)', () => {
  test('応募側の期が無くても説明会 integrity を返すべき', async () => {
    // 説明会の同期設定しか無い期でも整合エラーが見えること
    state.formSettingsList = [];
    state.seminarRows = [seminarRow()];

    const res = await app().request('/api/juku/integrity', {}, seminarEnv);
    const body = (await res.json()) as {
      data: { cohort: string; seminar: Array<Record<string, unknown>> };
    };

    expect(res.status).toBe(200);
    expect(body.data.cohort).toBe('');
    expect(body.data.seminar).toHaveLength(1);
  });

  test('rawError は保存済みの生文字列をそのまま返すべき', async () => {
    state.seminarRows = [seminarRow()];

    const res = await app().request('/api/juku/integrity', {}, seminarEnv);
    const body = (await res.json()) as {
      data: { seminar: Array<{ rawError: string; events: Array<{ type: string }>; externalId: string }> };
    };

    // 解析済み events から組み直すと、キー順・空白の差で解消 API の CAS が必ず 409 になる
    expect(body.data.seminar[0].rawError).toBe(ID_CHANGED_ERROR);
    expect(body.data.seminar[0].events).toEqual([
      expect.objectContaining({ type: 'line_user_id_changed' }),
    ]);
    expect(body.data.seminar[0].externalId).toBe('ext-1');
  });
});

describe('POST /api/juku/integrity/seminar/:id/resolve (§10)', () => {
  function resolve(
    body: Record<string, unknown>,
    role: 'owner' | 'admin' | 'staff' = 'owner',
    id = 'reg-1',
  ) {
    return app(role).request(
      `/api/juku/integrity/seminar/${id}/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      seminarEnv,
    );
  }

  test('staff ロールでは 403 になるべき', async () => {
    state.seminarRows = [seminarRow()];
    expect((await resolve({ expectedError: ID_CHANGED_ERROR }, 'staff')).status).toBe(403);
  });

  test('存在しない行は 404 になるべき', async () => {
    expect((await resolve({ expectedError: ID_CHANGED_ERROR })).status).toBe(404);
  });

  test('帰属訂正イベントでは旧値込みの target で再導出してから消すべき', async () => {
    state.seminarRows = [seminarRow()];

    const res = await resolve({ expectedError: ID_CHANGED_ERROR });

    expect(res.status).toBe(200);
    // 現在行の subject だけだと旧 line_user_id 側の移送元が永久に残る
    expect(state.rederived[0].targets).toEqual(
      expect.arrayContaining([
        { cohort: '202610', stage: 'seminar_registered', subjectKey: 'U1' },
        { cohort: '202610', stage: 'seminar_attended', subjectKey: 'U2' },
      ]),
    );
    expect(state.seminarRows[0].integrity_error).toBeNull();
  });

  test('attended_regression だけの行では再導出しないべき', async () => {
    state.seminarRows = [seminarRow({ integrity_error: REGRESSION_ERROR })];

    const res = await resolve({ expectedError: REGRESSION_ERROR });

    expect(res.status).toBe(200);
    // 状態変化に再導出をかけると、維持すべき参加 milestone を解消操作が消してしまう
    expect(state.rederived).toHaveLength(0);
    expect(state.seminarRows[0].integrity_error).toBeNull();
  });

  test('表示後に追記されていたら 409 で最新を返すべき', async () => {
    state.seminarRows = [seminarRow({ integrity_error: REGRESSION_ERROR })];

    const res = await resolve({ expectedError: ID_CHANGED_ERROR });

    expect(res.status).toBe(409);
    const body = (await res.json()) as { data: { rawError: string } };
    expect(body.data.rawError).toBe(REGRESSION_ERROR);
    expect(state.seminarRows[0].integrity_error).toBe(REGRESSION_ERROR);
  });

  test('再導出に失敗したらマークを残したまま失敗すべき', async () => {
    state.seminarRows = [seminarRow()];
    state.rederiveError = new Error('rederive failed');

    const res = await resolve({ expectedError: ID_CHANGED_ERROR });

    // 消してから直せなくなると、移送元を直す契機が永久に失われる
    expect(res.status).toBe(500);
    expect(state.seminarRows[0].integrity_error).toBe(ID_CHANGED_ERROR);
  });

  test('expectedError が無ければ 400 になるべき', async () => {
    state.seminarRows = [seminarRow()];
    expect((await resolve({})).status).toBe(400);
  });
});

describe('PUT /api/juku/seminar-sync-config (§2.3)', () => {
  const WINDOW = {
    cohort: '202610',
    from: '2026-08-01T00:00:00.000+09:00',
    to: '2026-12-01T00:00:00.000+09:00',
  };

  function putConfig(body: Record<string, unknown>, role: 'owner' | 'admin' | 'staff' = 'owner') {
    return app(role).request(
      '/api/juku/seminar-sync-config',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      seminarEnv,
    );
  }

  test('staff ロールでは 403 になるべき', async () => {
    expect((await putConfig({ lineAccountId: 'acc-1', cohorts: [WINDOW] }, 'staff')).status).toBe(
      403,
    );
  });

  test('期設定を保存でき、値は +09:00 表記に正規化されるべき', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [{ ...WINDOW, from: '2026-07-31T15:00:00.000Z' }],
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { cohorts: Array<{ from: string }> } };
    expect(body.data.cohorts[0].from).toBe('2026-08-01T00:00:00.000+09:00');
    expect(JSON.parse(state.seminarConfigValue!)).toEqual({
      cohorts: [{ cohort: '202610', from: '2026-08-01T00:00:00.000+09:00', to: WINDOW.to }],
    });
  });

  test('cohorts: [] を許容すべき (実質の無効化)', async () => {
    const res = await putConfig({ lineAccountId: 'acc-1', cohorts: [] });

    expect(res.status).toBe(200);
    expect(JSON.parse(state.seminarConfigValue!)).toEqual({ cohorts: [] });
  });

  test('オフセット無しの日時は 400 になるべき', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [{ ...WINDOW, from: '2026-08-01T00:00:00' }],
    });

    expect(res.status).toBe(400);
    expect(state.seminarConfigOwner).toBeNull();
  });

  test('from >= to は 400 になるべき', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [{ cohort: '202610', from: WINDOW.to, to: WINDOW.from }],
    });
    expect(res.status).toBe(400);
  });

  test('期のコード重複は 400 になるべき', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [
        WINDOW,
        { cohort: '202610', from: '2027-01-01T00:00:00.000+09:00', to: '2027-06-01T00:00:00.000+09:00' },
      ],
    });
    expect(res.status).toBe(400);
  });

  test('期間の重複は 400 になるべき (帰属が一意に決まらない)', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [
        WINDOW,
        { cohort: '202704', from: '2026-11-30T00:00:00.000+09:00', to: '2027-06-01T00:00:00.000+09:00' },
      ],
    });
    expect(res.status).toBe(400);
  });

  test('半開区間なので隣接する期は重複ではないべき', async () => {
    const res = await putConfig({
      lineAccountId: 'acc-1',
      cohorts: [WINDOW, { cohort: '202704', from: WINDOW.to, to: '2027-06-01T00:00:00.000+09:00' }],
    });
    expect(res.status).toBe(200);
  });

  test('存在しない OA は 404 になるべき', async () => {
    const res = await putConfig({ lineAccountId: 'acc-x', cohorts: [WINDOW] });
    expect(res.status).toBe(404);
  });

  test('保存が 0 行なら 409 にマップすべき (別 OA が設定を持っている)', async () => {
    state.seminarConfigOwner = 'acc-2';

    const res = await putConfig({ lineAccountId: 'acc-1', cohorts: [WINDOW] });

    // ここで見るのは「0 行 → 409」の写しだけ。原子性そのもの (条件付き単文が
    // 並行 PUT を 1 本に収束させること) は packages/db の実 SQLite テストが担保する
    expect(res.status).toBe(409);
    expect(state.seminarConfigOwner).toBe('acc-2');
  });

  test('同一 OA の更新はガードに掛からず通るべき', async () => {
    state.seminarConfigOwner = 'acc-1';

    const res = await putConfig({ lineAccountId: 'acc-1', cohorts: [WINDOW] });

    expect(res.status).toBe(200);
  });
});
