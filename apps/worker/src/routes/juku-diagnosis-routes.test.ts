import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// 診断 (M4 / §4.4) のルート検証:
//   - ★ エンドポイントの requireRole (staff トークンで 403)
//   - 紐づけ・解除・対象外の 0 行 (競合) が 409 になること
//   - 紐づけ・解除が履歴 (kind='link') に残ること

interface DiagnosisRow {
  id: string;
  external_id: string;
  line_user_id: string | null;
  application_id: string | null;
  taken_at: string | null;
  payload: string | null;
  received_at: string;
  link_kind: string | null;
  superseded: number;
  archived: number;
  created_at: string;
}

function diagnosis(overrides: Partial<DiagnosisRow> & { id: string }): DiagnosisRow {
  return {
    external_id: `ext-${overrides.id}`,
    line_user_id: 'U1',
    application_id: null,
    taken_at: '2026-08-14T21:03:00.000+09:00',
    payload: '{"typeName":"【きつね一家】"}',
    received_at: '2026-08-14T22:00:00.000+09:00',
    link_kind: null,
    superseded: 0,
    archived: 0,
    created_at: '2026-08-14T22:00:00.000+09:00',
    ...overrides,
  };
}

const state = {
  rows: [] as DiagnosisRow[],
  unmatchedCalls: [] as Array<{ archived?: boolean }>,
  linkResult: { linked: true, supersededCount: 0 },
  unlinkResult: { unlinked: true },
  /** DB 層に渡った引数 (履歴・CAS の値はここで検証する) */
  linkCalls: [] as Array<Record<string, unknown>>,
  unlinkCalls: [] as Array<Record<string, unknown>>,
  archiveResult: { applied: true },
  unarchiveResult: { applied: true },
  application: { id: 'app-1', line_account_id: 'acc-1', friend_id: 'friend-1' } as Record<
    string,
    unknown
  > | null,
  /** 詳細で返す未突合候補と、その友だちの有効応募 (1 件のときだけ直接紐づけ可) */
  candidates: [] as DiagnosisRow[],
  /** 応募に紐づいている診断 (最新 + 過去受診) */
  currentDiagnosis: [] as DiagnosisRow[],
  autoLinkTarget: null as { applicationId: string } | null,
  /** ルートが直接書く SQL (履歴 INSERT) の記録 */
  writes: [] as Array<{ sql: string; params: unknown[] }>,
};

const DETAIL_ROW = {
  id: 'app-1',
  line_account_id: 'acc-1',
  cohort: '202610',
  round: 1,
  form_submission_id: 'sub-1',
  friend_id: 'friend-1',
  status: 'applied',
  rejection_reason: null,
  class_code: null,
  waitlist_rank: null,
  note: null,
  duplicate_of: null,
  duplicate_kind: null,
  duplicate_cleared: 0,
  promotion_deadline: null,
  integrity_error: null,
  rev: 'rev-1',
  confirmation_status: 'sent',
  created_at: '2026-08-12T21:34:00.000+09:00',
  updated_at: '2026-08-12T21:34:00.000+09:00',
  answers: '{}',
  submitted_at: '2026-08-12T21:34:00.000+09:00',
  friend_display_name: '山田 花子',
  friend_line_user_id: 'U1',
  friend_is_following: 1,
  flag_kinds: null,
  notifications_json: '[]',
  diagnosis_id: null,
  diagnosis_taken_at: null,
  diagnosis_payload: null,
  diagnosis_link_kind: null,
  diagnosis_total: 0,
};

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getJukuFormSettingsList: vi.fn(async () => [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
    ]),
    getAccountSetting: vi.fn(async () => null),
    listJukuClasses: vi.fn(async () => []),
    listJukuApplications: vi.fn(async () => [DETAIL_ROW]),
    getJukuApplicationById: vi.fn(async () => state.application),
    getJukuApplicationWithAnswers: vi.fn(async () => DETAIL_ROW),
    listJukuActivityLog: vi.fn(async () => []),
    listJukuNotificationsForApplication: vi.fn(async () => []),
    listJukuDiagnosisForApplication: vi.fn(async () => state.currentDiagnosis),
    listFriendSelectionFlags: vi.fn(async () => []),
    countUnmatchedJukuDiagnosisByLineUser: vi.fn(async () => []),
    listJukuDiagnosisCandidatesForLineUser: vi.fn(async () => state.candidates),
    findJukuAutoLinkTarget: vi.fn(async () => state.autoLinkTarget),
    getJukuDiagnosisById: vi.fn(
      async (_db: unknown, id: string) => state.rows.find((r) => r.id === id) ?? null,
    ),
    listUnmatchedJukuDiagnosis: vi.fn(async (_db: unknown, input: { archived?: boolean } = {}) => {
      state.unmatchedCalls.push(input);
      return state.rows
        .filter((r) => r.archived === (input.archived ? 1 : 0))
        .map((r) => ({ ...r, friend_id: 'friend-1', friend_display_name: '山田 花子' }));
    }),
    linkJukuDiagnosis: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.linkCalls.push(input);
      return state.linkResult;
    }),
    unlinkJukuDiagnosis: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.unlinkCalls.push(input);
      return state.unlinkResult;
    }),
    archiveJukuDiagnosis: vi.fn(async () => state.archiveResult),
    unarchiveJukuDiagnosis: vi.fn(async () => state.unarchiveResult),
    ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
  };
});

// 名前導出は本物を使い、付与だけ差し替える (juku-routes.test.ts と同じ方針)
const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
vi.mock('../services/juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
  };
});

const { juku } = await import('./juku.js');

const dbStub = {
  prepare: (sql: string) => ({
    bind: (...params: unknown[]) => ({
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => {
        state.writes.push({ sql, params });
        return { meta: { changes: 1 } };
      },
    }),
  }),
} as unknown as D1Database;

const env = { DB: dbStub, API_KEY: 'env-key' } as Env['Bindings'];

function app(role: 'owner' | 'admin' | 'staff' = 'owner') {
  const a = new Hono<Env>();
  a.use('*', async (c, next) => {
    c.set('staff', { id: 'staff-1', name: '横山', role });
    await next();
  });
  a.route('/', juku);
  return a;
}

const post = (path: string, body: unknown, role: 'owner' | 'admin' | 'staff' = 'owner') =>
  app(role).request(
    path,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
    env,
  );

beforeEach(() => {
  state.rows = [diagnosis({ id: 'diag-1' })];
  state.unmatchedCalls = [];
  state.linkResult = { linked: true, supersededCount: 0 };
  state.unlinkResult = { unlinked: true };
  state.archiveResult = { applied: true };
  state.unarchiveResult = { applied: true };
  state.application = { id: 'app-1', line_account_id: 'acc-1', friend_id: 'friend-1' };
  state.candidates = [];
  state.currentDiagnosis = [];
  state.linkCalls = [];
  state.unlinkCalls = [];
  state.autoLinkTarget = null;
  state.writes = [];
  attachFunnelTagMock.mockClear();
  attachFunnelTagMock.mockImplementation(async () => ({ added: true }));
});

describe('GET /api/juku/applications/:id — 未突合の候補 (screens §2-3)', () => {
  test('候補 1 件 かつ この友だちの有効応募が 1 件なら直接紐づけを許すべき', async () => {
    // Arrange
    state.candidates = [diagnosis({ id: 'diag-1' })];
    state.autoLinkTarget = { applicationId: 'app-1' };

    // Act
    const res = await app().request('/api/juku/applications/app-1', {}, env);
    const body = (await res.json()) as {
      data: { diagnosisCandidates: Array<{ id: string }>; canLinkCandidateDirectly: boolean };
    };

    // Assert
    expect(body.data.diagnosisCandidates.map((c) => c.id)).toEqual(['diag-1']);
    expect(body.data.canLinkCandidateDirectly).toBe(true);
  });

  test('候補が複数なら直接紐づけを許さないべき (紐づけ画面で判別する)', async () => {
    // Arrange
    state.candidates = [diagnosis({ id: 'diag-1' }), diagnosis({ id: 'diag-2' })];
    state.autoLinkTarget = { applicationId: 'app-1' };

    // Act
    const res = await app().request('/api/juku/applications/app-1', {}, env);
    const body = (await res.json()) as { data: { canLinkCandidateDirectly: boolean } };

    // Assert
    expect(body.data.canLinkCandidateDirectly).toBe(false);
  });

  test('既に現在診断がある応募では直接紐づけを許さないべき', async () => {
    // Arrange — パネルから差し替えると §5-2 の 2 段確認を迂回してしまう
    state.candidates = [diagnosis({ id: 'diag-1' })];
    state.autoLinkTarget = { applicationId: 'app-1' };
    state.currentDiagnosis = [diagnosis({ id: 'diag-current', application_id: 'app-1' })];

    // Act
    const res = await app().request('/api/juku/applications/app-1', {}, env);
    const body = (await res.json()) as { data: { canLinkCandidateDirectly: boolean } };

    // Assert
    expect(body.data.canLinkCandidateDirectly).toBe(false);
  });

  test('この友だちの有効応募が複数 (別児童等) なら直接紐づけを許さないべき', async () => {
    // Arrange — 有効応募が 1 件でないので候補は返らない (spec §7.3.1)
    state.candidates = [diagnosis({ id: 'diag-1' })];
    state.autoLinkTarget = null;

    // Act
    const res = await app().request('/api/juku/applications/app-1', {}, env);
    const body = (await res.json()) as { data: { canLinkCandidateDirectly: boolean } };

    // Assert
    expect(body.data.canLinkCandidateDirectly).toBe(false);
  });
});

describe('診断 API の権限 (§4.4 の ★)', () => {
  test('staff ロールでは 5 つの ★ エンドポイントがすべて 403 になるべき', async () => {
    // Act
    const responses = await Promise.all([
      app('staff').request('/api/juku/diagnosis/unmatched', {}, env),
      post('/api/juku/diagnosis/diag-1/link', { applicationId: 'app-1', expectedCurrentDiagnosisId: null }, 'staff'),
      post('/api/juku/diagnosis/diag-1/unlink', {}, 'staff'),
      post('/api/juku/diagnosis/diag-1/archive', {}, 'staff'),
      post('/api/juku/diagnosis/diag-1/unarchive', {}, 'staff'),
    ]);

    // Assert
    expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
  });

  test('admin ロールでは未突合一覧を取得できるべき', async () => {
    // Act
    const res = await app('admin').request('/api/juku/diagnosis/unmatched', {}, env);

    // Assert
    expect(res.status).toBe(200);
  });
});

describe('GET /api/juku/diagnosis/unmatched', () => {
  test('既定は未処分の結果を友だち情報つきで返すべき', async () => {
    // Act
    const res = await app().request('/api/juku/diagnosis/unmatched', {}, env);
    const body = (await res.json()) as {
      data: {
        archived: boolean;
        results: Array<{ id: string; friendDisplayName: string; payload: Record<string, unknown> }>;
      };
    };

    // Assert
    expect(state.unmatchedCalls).toEqual([{ archived: false }]);
    expect(body.data.archived).toBe(false);
    expect(body.data.results).toHaveLength(1);
    expect(body.data.results[0].friendDisplayName).toBe('山田 花子');
    expect(body.data.results[0].payload.typeName).toBe('【きつね一家】');
  });

  test('?archived=1 で対象外処分済みの一覧を返すべき', async () => {
    // Arrange
    state.rows = [diagnosis({ id: 'diag-2', archived: 1 })];

    // Act
    const res = await app().request('/api/juku/diagnosis/unmatched?archived=1', {}, env);
    const body = (await res.json()) as { data: { archived: boolean; results: Array<{ id: string }> } };

    // Assert
    expect(state.unmatchedCalls).toEqual([{ archived: true }]);
    expect(body.data.archived).toBe(true);
    expect(body.data.results.map((r) => r.id)).toEqual(['diag-2']);
  });
});

describe('POST /api/juku/diagnosis/:id/link', () => {
  test('紐づけ成功で操作者と差し替え期待値を DB 層へ渡すべき', async () => {
    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
    });
    const body = (await res.json()) as { success: boolean; data: { replaced: boolean } };

    // Assert — 履歴は同一バッチで DB 層が書く (juku-diagnosis.test.ts が担保)
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.replaced).toBe(false);
    expect(state.linkCalls[0]).toMatchObject({
      diagnosisId: 'diag-1',
      applicationId: 'app-1',
      linkKind: 'manual',
      expectedCurrentDiagnosisId: null,
      actor: { actorStaffId: 'staff-1', actorName: '横山' },
    });
  });

  describe('機械導出タグの付与 (ファネル実装要件定義書 §5.3)', () => {
    test('紐づけ成功で診断_受診済みを付与すべき', async () => {
      // Act
      const res = await post('/api/juku/diagnosis/diag-1/link', {
        applicationId: 'app-1',
        expectedCurrentDiagnosisId: null,
      });

      // Assert
      expect(res.status).toBe(200);
      expect(attachFunnelTagMock).toHaveBeenCalledWith(
        expect.anything(),
        'friend-1',
        'tag:診断_受診済み',
        expect.anything(),
      );
    });

    test('CAS 競合で紐づけが失敗したときはタグを付与しないべき', async () => {
      // Arrange — 読み取り後の割り込みでバッチが 0 行になった
      state.linkResult = { linked: false, supersededCount: 0 };

      // Act
      const res = await post('/api/juku/diagnosis/diag-1/link', {
        applicationId: 'app-1',
        expectedCurrentDiagnosisId: null,
      });

      // Assert
      expect(res.status).toBe(409);
      expect(attachFunnelTagMock).not.toHaveBeenCalled();
    });

    test('タグ付与が失敗しても 200 + warnings で返すべき', async () => {
      // Arrange — 遷移本体 (紐づけ) はコミット済みなので 500 にはしない
      attachFunnelTagMock.mockImplementation(async () => {
        throw new Error('tag attach failed');
      });

      // Act
      const res = await post('/api/juku/diagnosis/diag-1/link', {
        applicationId: 'app-1',
        expectedCurrentDiagnosisId: null,
      });
      const body = (await res.json()) as { success: boolean; warnings: string[] };

      // Assert
      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.warnings).toHaveLength(1);
    });
  });

  test('現在診断と期待値が食い違えば DB を呼ばずに 409 を返すべき', async () => {
    // Arrange — 画面が差し替え警告を出した後に現在診断が動いた
    state.currentDiagnosis = [diagnosis({ id: 'diag-current', application_id: 'app-1' })];

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
    });
    const body = (await res.json()) as {
      code: string;
      data: { currentDiagnosis: { id: string } | null };
    };

    // Assert
    expect(res.status).toBe(409);
    expect(body.code).toBe('conflict');
    expect(body.data.currentDiagnosis?.id).toBe('diag-current');
    expect(state.linkCalls).toHaveLength(0);
  });

  test('expectedCurrentDiagnosisId が無い body は 400 になるべき', async () => {
    // Act — 「現在なしと認識」は null の明示が要る (省略は許さない)
    const res = await post('/api/juku/diagnosis/diag-1/link', { applicationId: 'app-1' });

    // Assert
    expect(res.status).toBe(400);
    expect(state.linkCalls).toHaveLength(0);
  });

  test('applicationId が文字列でなければ 400 になるべき', async () => {
    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 42,
      expectedCurrentDiagnosisId: null,
    });

    // Assert
    expect(res.status).toBe(400);
  });

  test('既存の最新診断を差し替えたときは replaced=true を返すべき', async () => {
    // Arrange
    state.linkResult = { linked: true, supersededCount: 1 };
    state.currentDiagnosis = [diagnosis({ id: 'diag-current', application_id: 'app-1' })];

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: 'diag-current',
    });
    const body = (await res.json()) as { data: { replaced: boolean } };

    // Assert
    expect(body.data.replaced).toBe(true);
    expect(state.linkCalls[0]).toMatchObject({ expectedCurrentDiagnosisId: 'diag-current' });
  });

  test('バッチが 0 行なら 409 を返すべき (読み取り後の割り込み)', async () => {
    // Arrange
    state.linkResult = { linked: false, supersededCount: 0 };

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
    });
    const body = (await res.json()) as { code: string };

    // Assert
    expect(res.status).toBe(409);
    expect(body.code).toBe('conflict');
  });

  test('既に紐づけ済みの結果は DB を呼ばずに 409 を返すべき', async () => {
    // Arrange
    state.rows = [diagnosis({ id: 'diag-1', application_id: 'app-9' })];

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
    });

    // Assert
    expect(res.status).toBe(409);
    expect(state.linkCalls).toHaveLength(0);
  });

  test('applicationId が無ければ 400 になるべき', async () => {
    // Act
    const res = await post('/api/juku/diagnosis/diag-1/link', {});

    // Assert
    expect(res.status).toBe(400);
  });

  test('JSON でない body は 500 ではなく 400 で返すべき', async () => {
    // Act
    const res = await app().request(
      '/api/juku/diagnosis/diag-1/link',
      {
        method: 'POST',
        body: 'not-json',
        headers: { 'Content-Type': 'application/json' },
      },
      env,
    );

    // Assert
    expect(res.status).toBe(400);
  });

  test('存在しない診断・応募は 404 になるべき', async () => {
    // Act
    const missingDiagnosis = await post('/api/juku/diagnosis/none/link', {
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
    });
    state.application = null;
    const missingApplication = await post('/api/juku/diagnosis/diag-1/link', {
      applicationId: 'app-none',
      expectedCurrentDiagnosisId: null,
    });

    // Assert
    expect(missingDiagnosis.status).toBe(404);
    expect(missingApplication.status).toBe(404);
  });
});

describe('POST /api/juku/diagnosis/:id/unlink', () => {
  test('解除は読み取り時点の応募を CAS の期待値として渡すべき', async () => {
    // Arrange
    state.rows = [diagnosis({ id: 'diag-1', application_id: 'app-1', link_kind: 'auto' })];

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/unlink', {});

    // Assert — 履歴の帰属先が割り込みでずれない (DB 層が同一バッチで書く)
    expect(res.status).toBe(200);
    expect(state.unlinkCalls[0]).toMatchObject({
      diagnosisId: 'diag-1',
      expectedApplicationId: 'app-1',
      actor: { actorStaffId: 'staff-1', actorName: '横山' },
    });
  });

  test('未突合の結果の解除は DB を呼ばずに 409 を返すべき', async () => {
    // Arrange
    state.rows = [diagnosis({ id: 'diag-1', application_id: null })];

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/unlink', {});

    // Assert
    expect(res.status).toBe(409);
    expect(state.unlinkCalls).toHaveLength(0);
  });

  test('0 行 (未紐づけ・過去受診) は 409 になるべき', async () => {
    // Arrange
    state.unlinkResult = { unlinked: false };

    // Act
    const res = await post('/api/juku/diagnosis/diag-1/unlink', {});

    // Assert
    expect(res.status).toBe(409);
  });
});

describe('POST /api/juku/diagnosis/:id/archive・unarchive', () => {
  test('対象外・取り消しが成功すると archived の値を返すべき', async () => {
    // Act
    const archived = await post('/api/juku/diagnosis/diag-1/archive', {});
    const unarchived = await post('/api/juku/diagnosis/diag-1/unarchive', {});

    // Assert
    expect(((await archived.json()) as { data: { archived: boolean } }).data.archived).toBe(true);
    expect(((await unarchived.json()) as { data: { archived: boolean } }).data.archived).toBe(false);
  });

  test('0 行 (紐づけ済み・状態が既に同じ) は 409 になるべき', async () => {
    // Arrange
    state.archiveResult = { applied: false };
    state.unarchiveResult = { applied: false };

    // Act
    const archived = await post('/api/juku/diagnosis/diag-1/archive', {});
    const unarchived = await post('/api/juku/diagnosis/diag-1/unarchive', {});

    // Assert
    expect(archived.status).toBe(409);
    expect(unarchived.status).toBe(409);
  });
});
