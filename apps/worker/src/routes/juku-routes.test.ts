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
  lastTransition: null as Record<string, unknown> | null,
  friends: [{ id: 'friend-1', line_user_id: 'U1', line_account_id: 'acc-1', display_name: '高木' }],
  upsertError: null as Error | null,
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
      return { applied: state.transitionApplied };
    }),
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
  state.lastTransition = null;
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
});
