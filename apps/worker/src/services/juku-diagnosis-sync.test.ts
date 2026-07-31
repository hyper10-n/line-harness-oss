import { describe, expect, test, beforeEach, vi } from 'vitest';

// =============================================================================
// 診断取り込みの docs/50 v3 適合 (§11) の検証:
//   - 未開通 (env 未設定) の間は何も触らない — sync_status キーを作らない
//   - 取得窓とチェックポイント: 保存するのは照会した `to`・全ページ完走時のみ
//   - 封筒検証で弾いた受信は行を作らず intake_errors に積む
//   - 突合は jukuApplicationId 完全一致 + 応募の現在 line_user_id 照合
//   - 再受診の最新選択 (takenAt 逆転・tie) と、古い後着の過去受診直接紐づけ
//   - `診断_受診済み` タグの回帰 (新突合経路 + superseded 直接紐づけの両方)
// =============================================================================

interface DiagnosisRow {
  id: string;
  external_id: string;
  taken_at: string | null;
  application_id: string | null;
  line_user_id: string | null;
  archived: number;
  superseded: number;
}

const state = {
  saves: [] as Array<Record<string, unknown>>,
  rows: new Map<string, DiagnosisRow>(),
  /** applicationId → 現在診断 */
  currentByApplication: new Map<string, DiagnosisRow>(),
  applications: new Map<string, { id: string; friend_id: string | null }>(),
  friends: new Map<string, { id: string; line_user_id: string | null }>(),
  manuallyUnlinked: new Set<string>(),
  links: [] as Array<Record<string, unknown>>,
  pastLinks: [] as Array<Record<string, unknown>>,
  intakeErrors: [] as Array<{ reason: string; envelopeSummary?: string | null }>,
  integrityErrors: [] as Array<{ id: string; error: string | null }>,
  storedStatus: null as string | null,
  writes: [] as Array<{ sql: string; params: unknown[] }>,
  settingReads: [] as string[],
  // C6a
  claims: [] as string[],
  claimResult: true,
  resolves: [] as Array<{ id: string; result: string }>,
  pushes: [] as Array<{ to: string; text: string }>,
  pushFails: false,
  urlTargets: [] as Array<Record<string, unknown>>,
};

const recordingDb = {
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

/** 連携状態として書かれた JSON (最後の 1 件) */
function lastStatusWrite(): Record<string, unknown> | null {
  const write = [...state.writes].reverse().find((w) => w.sql.includes('account_settings'));
  return write ? (JSON.parse(String(write.params[3])) as Record<string, unknown>) : null;
}

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getJukuFormSettingsList: vi.fn(async () => [
      { form_id: 'form-1', line_account_id: 'acc-1', cohort: '202610', round: 1, is_open: 1 },
    ]),
    getAccountSetting: vi.fn(async (_db: unknown, _accountId: string, key: string) => {
      state.settingReads.push(key);
      return state.storedStatus;
    }),
    saveJukuDiagnosisSnapshot: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.saves.push(input);
      const externalId = input.externalId as string;
      const existing = state.rows.get(externalId);
      const row: DiagnosisRow = existing ?? {
        id: `diag-${externalId}`,
        external_id: externalId,
        taken_at: (input.takenAt as string | null) ?? null,
        application_id: null,
        line_user_id: (input.lineUserId as string | null) ?? null,
        archived: 0,
        superseded: 0,
      };
      state.rows.set(externalId, row);
      return { row, created: !existing, contentChanged: false };
    }),
    getJukuApplicationById: vi.fn(
      async (_db: unknown, id: string) => state.applications.get(id) ?? null,
    ),
    getFriendById: vi.fn(async (_db: unknown, id: string) => state.friends.get(id) ?? null),
    getCurrentJukuDiagnosisForApplication: vi.fn(
      async (_db: unknown, applicationId: string) =>
        state.currentByApplication.get(applicationId) ?? null,
    ),
    wasJukuDiagnosisManuallyUnlinked: vi.fn(
      async (_db: unknown, input: { diagnosisId: string; applicationId: string }) =>
        state.manuallyUnlinked.has(`${input.diagnosisId}:${input.applicationId}`),
    ),
    linkJukuDiagnosis: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.links.push(input);
      return { linked: true, supersededCount: input.expectedCurrentDiagnosisId ? 1 : 0 };
    }),
    linkJukuDiagnosisAsPast: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.pastLinks.push(input);
      return { linked: true };
    }),
    recordJukuDiagnosisIntakeError: vi.fn(
      async (_db: unknown, input: { reason: string; envelopeSummary?: string | null }) => {
        state.intakeErrors.push(input);
      },
    ),
    setJukuDiagnosisIntegrityError: vi.fn(
      async (_db: unknown, id: string, error: string | null) => {
        state.integrityErrors.push({ id, error });
      },
    ),
    ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
    listJukuDiagnosisResultUrlTargets: vi.fn(async () => state.urlTargets),
    getJukuDiagnosisResultUrlTarget: vi.fn(
      async (_db: unknown, id: string) => state.urlTargets.find((t) => t.id === id) ?? null,
    ),
    claimJukuDiagnosisResultUrlSend: vi.fn(async (_db: unknown, id: string) => {
      state.claims.push(id);
      return state.claimResult;
    }),
    resolveJukuDiagnosisResultUrlSend: vi.fn(
      async (_db: unknown, id: string, result: string) => {
        state.resolves.push({ id, result });
      },
    ),
  };
});

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    async pushMessage(to: string, messages: Array<{ text: string }>) {
      if (state.pushFails) throw new Error('LINE API error');
      state.pushes.push({ to, text: messages[0]!.text });
    }
  },
}));

vi.mock('./step-delivery.js', () => ({
  buildMessage: (_type: string, content: string) => ({ type: 'text', text: content }),
}));

const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
vi.mock('./juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
  };
});

const {
  isNewerSnapshot,
  resolveJukuDiagnosisAdapter,
  runJukuDiagnosisResultUrlSend,
  sendJukuDiagnosisResultUrl,
  syncJukuDiagnosis,
  syncJukuDiagnosisForLineUser,
  validateJukuDiagnosisEnvelope,
} = await import('./juku-diagnosis-sync.js');

const NOW = new Date('2026-08-20T10:00:00.000+09:00');
const EXT_1 = '11111111-1111-4111-8111-111111111111';
const EXT_2 = '22222222-2222-4222-8222-222222222222';

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    externalId: EXT_1,
    lineUserId: 'U1',
    jukuApplicationId: 'app-1',
    cohort: '202610',
    takenAt: '2026-08-14T21:03:00.000+09:00',
    schemaVersion: 2,
    engineVersion: 'engine-1',
    datasetVersion: 'dataset-1',
    respondentDisplayName: '山田 花子',
    childGender: 'girl',
    resultUrl: 'https://diagnosis.example.test/r/abc',
    payload: { typeName: '【きつね一家】' },
    ...overrides,
  };
}

interface RangeInput {
  from: string;
  to: string;
  cursor?: string | null;
  limit?: number;
}

/** 空ページ。mock.calls から引数を読むために引数付きで型を固定する */
const emptyPage = () => ({ items: [] as unknown[], nextCursor: null as string | null });

/** 1 ページで返す adapter */
function singlePageAdapter(items: unknown[]) {
  return {
    listByRange: vi.fn(async (_input: RangeInput) => ({
      items,
      nextCursor: null as string | null,
    })),
    fetchByLineUserId: vi.fn(async (_lineUserId: string) => items),
  };
}

beforeEach(() => {
  state.saves = [];
  state.rows = new Map();
  state.currentByApplication = new Map();
  state.applications = new Map([['app-1', { id: 'app-1', friend_id: 'friend-1' }]]);
  state.friends = new Map([['friend-1', { id: 'friend-1', line_user_id: 'U1' }]]);
  state.manuallyUnlinked = new Set();
  state.links = [];
  state.pastLinks = [];
  state.intakeErrors = [];
  state.integrityErrors = [];
  state.storedStatus = null;
  state.writes = [];
  state.settingReads = [];
  attachFunnelTagMock.mockClear();
  attachFunnelTagMock.mockImplementation(async () => ({ added: true }));
  state.claims = [];
  state.claimResult = true;
  state.resolves = [];
  state.pushes = [];
  state.pushFails = false;
  state.urlTargets = [];
});

// ─── 未開通 ──────────────────────────────────────────────────────────────────

describe('resolveJukuDiagnosisAdapter', () => {
  test('URL / TOKEN が未設定なら null (現行の no-op 縮退を維持)', () => {
    expect(resolveJukuDiagnosisAdapter({})).toBeNull();
    expect(resolveJukuDiagnosisAdapter({ DIAGNOSIS_RESULTS_URL: 'https://x.test' })).toBeNull();
    expect(resolveJukuDiagnosisAdapter({ DIAGNOSIS_RESULTS_TOKEN: 't' })).toBeNull();
  });

  test('両方揃えば adapter を返す', () => {
    const adapter = resolveJukuDiagnosisAdapter({
      DIAGNOSIS_RESULTS_URL: 'https://diagnosis.example.test/api/integrations/juku/results',
      DIAGNOSIS_RESULTS_TOKEN: 'token',
    });
    expect(adapter).not.toBeNull();
  });
});

describe('syncJukuDiagnosis — 未開通', () => {
  test('adapter が無ければ DB も account_settings も触らない', async () => {
    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW });

    expect(result.skipped).toBe(true);
    expect(state.writes).toHaveLength(0);
    expect(state.settingReads).toHaveLength(0);
  });
});

// ─── 封筒検証 (§11-6) ────────────────────────────────────────────────────────

describe('validateJukuDiagnosisEnvelope', () => {
  test('正常な封筒は通す', () => {
    expect(validateJukuDiagnosisEnvelope(envelope()).ok).toBe(true);
  });

  test.each([
    ['externalId が UUID でない', { externalId: 'not-a-uuid' }, 'external_id_not_uuid'],
    ['lineUserId 欠落', { lineUserId: '' }, 'line_user_id_missing'],
    ['jukuApplicationId 欠落', { jukuApplicationId: undefined }, 'juku_application_id_missing'],
    ['cohort 欠落', { cohort: '' }, 'cohort_missing'],
    ['schemaVersion が 3', { schemaVersion: 3 }, 'schema_version_mismatch'],
    ['schemaVersion 欠落', { schemaVersion: undefined }, 'schema_version_mismatch'],
    ['takenAt がパース不能', { takenAt: 'いつか' }, 'taken_at_unparsable'],
    ['engineVersion 欠落', { engineVersion: undefined }, 'engine_version_missing'],
    ['datasetVersion 欠落', { datasetVersion: undefined }, 'dataset_version_missing'],
    [
      'respondentDisplayName 欠落',
      { respondentDisplayName: undefined },
      'respondent_display_name_missing',
    ],
    ['resultUrl が URL でない', { resultUrl: 'javascript:alert(1)' }, 'result_url_invalid'],
    ['childGender が値域外', { childGender: 'other' }, 'child_gender_out_of_range'],
  ])('%s は弾く', (_label, overrides, reason) => {
    const result = validateJukuDiagnosisEnvelope(envelope(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe(reason);
  });

  test('childGender は省略できる (存在ではなく値域の検証)', () => {
    expect(validateJukuDiagnosisEnvelope(envelope({ childGender: undefined })).ok).toBe(true);
  });

  test('要約に payload 本文と受診者名を含めない', () => {
    const result = validateJukuDiagnosisEnvelope(envelope({ schemaVersion: 3 }));
    if (result.ok) throw new Error('expected failure');
    expect(result.summary).not.toContain('きつね');
    expect(result.summary).not.toContain('山田');
  });
});

describe('syncJukuDiagnosis — 封筒不備', () => {
  test('不備の封筒は行を作らず intake_errors に積む', async () => {
    const adapter = singlePageAdapter([envelope({ schemaVersion: 3 })]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.rejected).toBe(1);
    expect(state.saves).toHaveLength(0);
    expect(state.intakeErrors[0]?.reason).toBe('schema_version_mismatch');
  });

  test('不備が混じっても正常な封筒の取り込みは止まらない', async () => {
    const adapter = singlePageAdapter([
      envelope({ externalId: 'bad' }),
      envelope({ externalId: EXT_2 }),
    ]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.rejected).toBe(1);
    expect(result.created).toBe(1);
    expect(result.autoLinked).toBe(1);
  });
});

// ─── 突合 (§11-2) ────────────────────────────────────────────────────────────

describe('syncJukuDiagnosis — 突合', () => {
  test('jukuApplicationId 完全一致 + lineUserId 照合で自動紐づけする', async () => {
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(1);
    expect(state.links[0]).toMatchObject({
      applicationId: 'app-1',
      linkKind: 'auto',
      expectedCurrentDiagnosisId: null,
    });
    // 封筒の原文は突合成立時も保存する
    expect(state.saves[0]).toMatchObject({ envelopeApplicationId: 'app-1' });
  });

  test('応募が存在しなければ紐づけず整合記録に載せる', async () => {
    const adapter = singlePageAdapter([envelope({ jukuApplicationId: 'app-unknown' })]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.unmatched).toBe(1);
    expect(state.links).toHaveLength(0);
    expect(state.integrityErrors[0]).toMatchObject({ error: 'application_not_found' });
    // 行は保存する (発生自体が異常の信号なので消さない)
    expect(state.saves[0]).toMatchObject({ envelopeApplicationId: 'app-unknown' });
  });

  test('応募の現在 line_user_id と食い違えば紐づけない (越境防止)', async () => {
    state.friends.set('friend-1', { id: 'friend-1', line_user_id: 'U-changed' });
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.unmatched).toBe(1);
    expect(state.links).toHaveLength(0);
    expect(state.integrityErrors[0]).toMatchObject({ error: 'line_user_id_mismatch' });
  });

  test('friend 未紐づけの応募には自動紐づけしない', async () => {
    state.applications.set('app-1', { id: 'app-1', friend_id: null });
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.unmatched).toBe(1);
    expect(state.integrityErrors[0]).toMatchObject({ error: 'line_user_id_mismatch' });
  });

  test('人が解除した組み合わせは自動で戻さない', async () => {
    state.manuallyUnlinked.add(`diag-${EXT_1}:app-1`);
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });

  test('既に紐づいている結果には触らない', async () => {
    state.rows.set(EXT_1, {
      id: `diag-${EXT_1}`,
      external_id: EXT_1,
      taken_at: '2026-08-14T21:03:00.000+09:00',
      application_id: 'app-1',
      line_user_id: 'U1',
      archived: 0,
      superseded: 0,
    });
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });

  test('対象外処分済みの結果には触らない', async () => {
    state.rows.set(EXT_1, {
      id: `diag-${EXT_1}`,
      external_id: EXT_1,
      taken_at: '2026-08-14T21:03:00.000+09:00',
      application_id: null,
      line_user_id: 'U1',
      archived: 1,
      superseded: 0,
    });
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });
});

// ─── 再受診の最新選択 (§11-3) ────────────────────────────────────────────────

describe('isNewerSnapshot', () => {
  test('takenAt が新しい方を新しいとする', () => {
    expect(
      isNewerSnapshot(
        { takenAt: '2026-08-14T00:00:00.000+09:00', externalId: 'a' },
        { takenAt: '2026-08-01T00:00:00.000+09:00', externalId: 'z' },
      ),
    ).toBe(true);
  });

  test('古い後着は新しくない', () => {
    expect(
      isNewerSnapshot(
        { takenAt: '2026-08-01T00:00:00.000+09:00', externalId: 'z' },
        { takenAt: '2026-08-14T00:00:00.000+09:00', externalId: 'a' },
      ),
    ).toBe(false);
  });

  test('同時刻は externalId 辞書順の大きい方を新しいとする (実行順に依存させない)', () => {
    const at = '2026-08-14T00:00:00.000+09:00';
    expect(isNewerSnapshot({ takenAt: at, externalId: 'b' }, { takenAt: at, externalId: 'a' })).toBe(
      true,
    );
    expect(isNewerSnapshot({ takenAt: at, externalId: 'a' }, { takenAt: at, externalId: 'b' })).toBe(
      false,
    );
  });

  test('現在結果の日時が読めなければ後着を採る (壊れた行を current に残さない)', () => {
    expect(
      isNewerSnapshot(
        { takenAt: '2026-08-14T00:00:00.000+09:00', externalId: 'a' },
        { takenAt: null, externalId: 'z' },
      ),
    ).toBe(true);
  });
});

describe('syncJukuDiagnosis — 再受診', () => {
  const current: DiagnosisRow = {
    id: 'diag-current',
    external_id: EXT_1,
    taken_at: '2026-08-10T10:00:00.000+09:00',
    application_id: 'app-1',
    line_user_id: 'U1',
    archived: 0,
    superseded: 0,
  };

  test('新しい結果は自動差し替えする (旧は過去受診へ降格)', async () => {
    state.currentByApplication.set('app-1', current);
    const adapter = singlePageAdapter([
      envelope({ externalId: EXT_2, takenAt: '2026-08-18T10:00:00.000+09:00' }),
    ]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(1);
    expect(state.links[0]).toMatchObject({ expectedCurrentDiagnosisId: 'diag-current' });
    expect(state.pastLinks).toHaveLength(0);
  });

  test('current より古い後着は未突合に落とさず過去受診として紐づける', async () => {
    state.currentByApplication.set('app-1', current);
    const adapter = singlePageAdapter([
      envelope({ externalId: EXT_2, takenAt: '2026-08-01T10:00:00.000+09:00' }),
    ]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    // 未突合に落とすと当該 externalId の basis=result が none になり契約違反
    expect(result.autoLinked).toBe(1);
    expect(result.unmatched).toBe(0);
    expect(state.pastLinks[0]).toMatchObject({ applicationId: 'app-1' });
    expect(state.links).toHaveLength(0);
  });
});

// ─── タグの回帰境界 (§17) ────────────────────────────────────────────────────

describe('syncJukuDiagnosis — 診断_受診済みタグ', () => {
  test('新突合経路で付与する', async () => {
    const adapter = singlePageAdapter([envelope()]);

    await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(attachFunnelTagMock).toHaveBeenCalledTimes(1);
    expect(attachFunnelTagMock.mock.calls[0][2]).toBe('tag:診断_受診済み');
  });

  test('過去受診の直接紐づけでも付与する (タグは受診単位に依らない)', async () => {
    state.currentByApplication.set('app-1', {
      id: 'diag-current',
      external_id: EXT_1,
      taken_at: '2026-08-10T10:00:00.000+09:00',
      application_id: 'app-1',
      line_user_id: 'U1',
      archived: 0,
      superseded: 0,
    });
    const adapter = singlePageAdapter([
      envelope({ externalId: EXT_2, takenAt: '2026-08-01T10:00:00.000+09:00' }),
    ]);

    await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(attachFunnelTagMock).toHaveBeenCalledTimes(1);
  });

  test('タグ付与の失敗で同期を巻き戻さない', async () => {
    attachFunnelTagMock.mockRejectedValueOnce(new Error('tag failed'));
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosis(recordingDb, {}, { now: NOW, adapter });

    expect(result.autoLinked).toBe(1);
    expect(lastStatusWrite()).toMatchObject({ lastError: null });
  });
});

// ─── 取得窓とチェックポイント (§11-5) ────────────────────────────────────────

describe('syncJukuDiagnosis — 窓とチェックポイント', () => {
  test('to は now − 60 秒・保存するのは照会した to', async () => {
    const listByRange = vi.fn(async (_input: RangeInput) => emptyPage());

    await syncJukuDiagnosis(
      recordingDb,
      {},
      { now: NOW, adapter: { listByRange, fetchByLineUserId: vi.fn(async (_id: string) => [] as unknown[]) } },
    );

    const queriedTo = listByRange.mock.calls[0]![0].to;
    expect(queriedTo).toBe('2026-08-20T09:59:00.000+09:00');
    // now を保存すると重なり窓が契約より 1 分短くなる
    expect(lastStatusWrite()).toMatchObject({ lastQueriedTo: queriedTo });
  });

  test('from は前回の to から 5 分戻す', async () => {
    state.storedStatus = JSON.stringify({ lastQueriedTo: '2026-08-20T09:00:00.000+09:00' });
    const listByRange = vi.fn(async (_input: RangeInput) => emptyPage());

    await syncJukuDiagnosis(
      recordingDb,
      {},
      { now: NOW, adapter: { listByRange, fetchByLineUserId: vi.fn(async (_id: string) => [] as unknown[]) } },
    );

    expect(listByRange.mock.calls[0]![0].from).toBe('2026-08-20T08:55:00.000+09:00');
  });

  test('nextCursor を辿り切るまで取得する', async () => {
    const listByRange = vi
      .fn()
      .mockResolvedValueOnce({ items: [envelope()], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [envelope({ externalId: EXT_2 })], nextCursor: null });

    const result = await syncJukuDiagnosis(
      recordingDb,
      {},
      { now: NOW, adapter: { listByRange, fetchByLineUserId: vi.fn(async (_id: string) => [] as unknown[]) } },
    );

    expect(result.fetched).toBe(2);
    expect(listByRange.mock.calls[1]![0].cursor).toBe('c1');
  });

  test('ページング途中の失敗ではチェックポイントを進めない', async () => {
    const listByRange = vi
      .fn()
      .mockResolvedValueOnce({ items: [envelope()], nextCursor: 'c1' })
      .mockRejectedValueOnce(new Error('boom'));

    await expect(
      syncJukuDiagnosis(
        recordingDb,
        {},
        { now: NOW, adapter: { listByRange, fetchByLineUserId: vi.fn(async (_id: string) => [] as unknown[]) } },
      ),
    ).rejects.toThrow('boom');

    // 保存すると未取得ページが恒久的に飛ぶ
    const status = lastStatusWrite();
    expect(status).not.toHaveProperty('lastQueriedTo');
    expect(status).toMatchObject({ lastError: 'boom' });
  });
});

// ─── オンデマンド照会 (§11-5) ────────────────────────────────────────────────

describe('syncJukuDiagnosisForLineUser', () => {
  test('窓の制約なしで取り込み、チェックポイントに触らない', async () => {
    const adapter = singlePageAdapter([envelope()]);

    const result = await syncJukuDiagnosisForLineUser(recordingDb, {}, 'U1', { adapter });

    expect(result.autoLinked).toBe(1);
    expect(lastStatusWrite()).toBeNull();
  });

  test('adapter 未開通なら何もしない', async () => {
    const result = await syncJukuDiagnosisForLineUser(recordingDb, {}, 'U1');

    expect(result.skipped).toBe(true);
    expect(state.writes).toHaveLength(0);
  });
});

// ─── C6a: 突合成立時の結果 URL 送信 (§11-6) ──────────────────────────────────

describe('sendJukuDiagnosisResultUrl', () => {
  const pushDeps = { accessTokenFor: async () => 'token' };

  function target(overrides: Record<string, unknown> = {}) {
    return {
      id: 'diag-1',
      application_id: 'app-1',
      result_url: 'https://diagnosis.example.test/r/abc',
      line_user_id: 'U1',
      line_account_id: 'acc-1',
      application_line_user_id: 'U1',
      friend_id: 'friend-1',
      ...overrides,
    };
  }

  test('本人へ結果 URL を push して sent にする', async () => {
    const outcome = await sendJukuDiagnosisResultUrl(recordingDb, target(), pushDeps);

    expect(outcome).toBe('sent');
    expect(state.pushes[0]!.to).toBe('U1');
    expect(state.pushes[0]!.text).toContain('https://diagnosis.example.test/r/abc');
    expect(state.resolves).toEqual([{ id: 'diag-1', result: 'sent' }]);
  });

  test('送信直前に本人が一致しなければ送らず整合記録に残す', async () => {
    const outcome = await sendJukuDiagnosisResultUrl(
      recordingDb,
      // 紐づけ訂正後: 応募の現在アカウントが結果側と食い違う
      target({ application_line_user_id: 'U-changed' }),
      pushDeps,
    );

    expect(outcome).toBe('skipped');
    expect(state.pushes).toHaveLength(0);
    // 恒久条件なので claim せず attempts も消費しない
    expect(state.claims).toHaveLength(0);
    expect(state.integrityErrors[0]).toMatchObject({
      error: 'result_url_send_line_user_id_mismatch',
    });
  });

  test('応募が友だち未紐づけなら送らない', async () => {
    const outcome = await sendJukuDiagnosisResultUrl(
      recordingDb,
      target({ application_line_user_id: null }),
      pushDeps,
    );

    expect(outcome).toBe('skipped');
    expect(state.pushes).toHaveLength(0);
  });

  test('claim に負けたら送らない (1 回性)', async () => {
    state.claimResult = false;

    const outcome = await sendJukuDiagnosisResultUrl(recordingDb, target(), pushDeps);

    expect(outcome).toBe('skipped');
    expect(state.pushes).toHaveLength(0);
    expect(state.resolves).toHaveLength(0);
  });

  test('push 失敗は failed で確定して再試行に回す', async () => {
    state.pushFails = true;

    const outcome = await sendJukuDiagnosisResultUrl(recordingDb, target(), pushDeps);

    expect(outcome).toBe('failed');
    expect(state.resolves).toEqual([{ id: 'diag-1', result: 'failed' }]);
  });
});

describe('runJukuDiagnosisResultUrlSend', () => {
  const pushDeps = { accessTokenFor: async () => 'token' };

  test('候補をまとめて送る', async () => {
    state.urlTargets = [
      {
        id: 'diag-1',
        application_id: 'app-1',
        result_url: 'https://x.test/1',
        line_user_id: 'U1',
        line_account_id: 'acc-1',
        application_line_user_id: 'U1',
        friend_id: 'friend-1',
      },
      {
        id: 'diag-2',
        application_id: 'app-2',
        result_url: 'https://x.test/2',
        line_user_id: 'U2',
        line_account_id: 'acc-1',
        application_line_user_id: 'U2',
        friend_id: 'friend-2',
      },
    ];

    const result = await runJukuDiagnosisResultUrlSend(recordingDb, pushDeps, { limit: 5 });

    expect(result).toMatchObject({ sent: 2, failed: 0, skipped: 0, budgetDeferred: 0 });
    expect(state.pushes).toHaveLength(2);
  });

  test('予算が尽きたら次 tick へ持ち越す', async () => {
    state.urlTargets = [
      {
        id: 'diag-1',
        application_id: 'app-1',
        result_url: 'https://x.test/1',
        line_user_id: 'U1',
        line_account_id: 'acc-1',
        application_line_user_id: 'U1',
        friend_id: 'friend-1',
      },
    ];
    const budget = { remaining: 0, consume: () => {} };

    const result = await runJukuDiagnosisResultUrlSend(recordingDb, pushDeps, { budget });

    expect(result.budgetDeferred).toBe(1);
    expect(state.pushes).toHaveLength(0);
  });
});
