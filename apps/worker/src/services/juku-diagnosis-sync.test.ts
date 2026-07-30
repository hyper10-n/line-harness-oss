import { describe, expect, test, beforeEach, vi } from 'vitest';

// 診断取り込み adapter (M4 / §7 判断 #5) の検証。I/F は合意待ちなので、
// 検証の主眼は「未開通の間、何も触らない」こと:
//   - account_settings に juku_diagnosis_sync_status を作らない
//     (キーが存在すると一覧が「連携停止中」の帯を出す — §2.3)
//   - DB の読み書きを一切行わない

interface DiagnosisRow {
  id: string;
  external_id: string;
  taken_at: string | null;
  application_id: string | null;
  line_user_id: string | null;
  archived: number;
}

const state = {
  upserts: [] as Array<{ externalId: string; payload: string | null }>,
  rows: new Map<string, DiagnosisRow>(),
  autoLinkTargets: new Map<string, { applicationId: string }>(),
  links: [] as Array<Record<string, unknown>>,
  manuallyUnlinked: new Set<string>(),
  settingReads: [] as string[],
  /** account_settings に保存済みの連携状態 (取得窓の起点) */
  storedStatus: null as string | null,
  /** sync が直接書く SQL (連携状態の CAS) */
  writes: [] as Array<{ sql: string; params: unknown[] }>,
  /** CAS を 1 回だけ 0 行にして競合を再現する */
  failNextCas: false,
  ranges: [] as Array<{ from: string; to: string }>,
  /** applicationId → friend_id (機械導出タグの付与先解決に使う) */
  applicationFriends: new Map<string, string | null>(),
};

/** 開通後の経路で使う DB。連携状態の書き込みを記録する */
const recordingDb = {
  prepare: (sql: string) => ({
    bind: (...params: unknown[]) => ({
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => {
        state.writes.push({ sql, params });
        if (state.failNextCas) {
          state.failNextCas = false;
          return { meta: { changes: 0 } };
        }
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
      { form_id: 'form-2', line_account_id: 'acc-1', cohort: '202610', round: 2, is_open: 1 },
    ]),
    getAccountSetting: vi.fn(async (_db: unknown, _accountId: string, key: string) => {
      state.settingReads.push(key);
      return state.storedStatus;
    }),
    upsertJukuDiagnosisResult: vi.fn(
      async (
        _db: unknown,
        input: {
          externalId: string;
          lineUserId: string | null;
          takenAt: string | null;
          payload: string | null;
        },
      ) => {
        state.upserts.push({ externalId: input.externalId, payload: input.payload });
        const row = state.rows.get(input.externalId) ?? {
          id: `diag-${input.externalId}`,
          external_id: input.externalId,
          taken_at: input.takenAt,
          application_id: null,
          line_user_id: input.lineUserId,
          archived: 0,
        };
        return { row, created: !state.rows.has(input.externalId) };
      },
    ),
    findJukuAutoLinkTarget: vi.fn(
      async (_db: unknown, lineUserId: string) => state.autoLinkTargets.get(lineUserId) ?? null,
    ),
    wasJukuDiagnosisManuallyUnlinked: vi.fn(
      async (_db: unknown, input: { diagnosisId: string; applicationId: string }) =>
        state.manuallyUnlinked.has(`${input.diagnosisId}:${input.applicationId}`),
    ),
    linkJukuDiagnosis: vi.fn(async (_db: unknown, input: Record<string, unknown>) => {
      state.links.push(input);
      return { linked: true, supersededCount: 0 };
    }),
    getJukuApplicationById: vi.fn(async (_db: unknown, id: string) => {
      if (!state.applicationFriends.has(id)) return null;
      return { id, friend_id: state.applicationFriends.get(id) ?? null };
    }),
    ensureTagByName: vi.fn(async (_db: unknown, name: string) => `tag:${name}`),
  };
});

// 名前導出は本物を使い、付与だけ差し替える (juku-routes.test.ts と同じ方針)
const attachFunnelTagMock = vi.fn(async (..._args: unknown[]) => ({ added: true }));
vi.mock('./juku-funnel-tags.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./juku-funnel-tags.js')>();
  return {
    ...actual,
    attachFunnelTag: (...args: unknown[]) => attachFunnelTagMock(...args),
  };
});

const { resolveJukuDiagnosisAdapter, syncJukuDiagnosis } = await import('./juku-diagnosis-sync.js');
import type { JukuDiagnosisAdapter, JukuDiagnosisRecord } from './juku-diagnosis-sync.js';

/** DB に触れたら即座に落ちるスタブ (未開通時の no-op の検証に使う) */
const forbiddenDb = {
  prepare: () => {
    throw new Error('未開通の sync が DB に触れた');
  },
  batch: () => {
    throw new Error('未開通の sync が DB に触れた');
  },
} as unknown as D1Database;

function record(overrides: Partial<JukuDiagnosisRecord> = {}): JukuDiagnosisRecord {
  return {
    externalId: 'ext-1',
    lineUserId: 'U1',
    takenAt: '2026-08-14T21:03:00.000+09:00',
    payload: { typeName: '【きつね一家】' },
    ...overrides,
  };
}

function adapterOf(records: JukuDiagnosisRecord[]): JukuDiagnosisAdapter {
  return {
    fetchByUserId: async () => records[0] ?? null,
    listByDateRange: async (range) => {
      state.ranges.push(range);
      return records;
    },
  };
}

beforeEach(() => {
  state.upserts = [];
  state.rows = new Map();
  state.autoLinkTargets = new Map();
  state.links = [];
  state.manuallyUnlinked = new Set();
  state.settingReads = [];
  state.storedStatus = null;
  state.writes = [];
  state.failNextCas = false;
  state.ranges = [];
  state.applicationFriends = new Map();
  attachFunnelTagMock.mockClear();
  attachFunnelTagMock.mockImplementation(async () => ({ added: true }));
});

describe('resolveJukuDiagnosisAdapter', () => {
  test('I/F 合意前は adapter を返さないべき (取り込み経路なし)', () => {
    // Act
    const adapter = resolveJukuDiagnosisAdapter({ DB: forbiddenDb });

    // Assert
    expect(adapter).toBeNull();
  });
});

describe('syncJukuDiagnosis (未開通)', () => {
  test('adapter が無いときは DB も連携状態キーも触らずに skipped を返すべき', async () => {
    // Act
    const result = await syncJukuDiagnosis(forbiddenDb, {});

    // Assert
    expect(result).toEqual({ skipped: true, fetched: 0, created: 0, autoLinked: 0 });
    // キーを作ると 24 時間後に全画面が「連携停止しています」を出す (§2.3)
    expect(state.writes).toHaveLength(0);
    expect(state.settingReads).toHaveLength(0);
  });
});

describe('syncJukuDiagnosis (開通後)', () => {
  test('取り込んだ結果を保存し、連携成功を記録すべき', async () => {
    // Arrange
    const adapter = adapterOf([record()]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(result.skipped).toBe(false);
    expect(result.fetched).toBe(1);
    expect(result.created).toBe(1);
    expect(state.upserts[0].payload).toBe('{"typeName":"【きつね一家】"}');
    const saved = lastStatusWrite();
    expect(saved?.lastSuccessAt).toBeTruthy();
    expect(saved?.lastError).toBeNull();
  });

  test('有効応募が 1 件の友だちの結果だけを自動紐づけすべき', async () => {
    // Arrange
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const adapter = adapterOf([
      record({ externalId: 'ext-1', lineUserId: 'U1' }),
      // 有効応募が複数 / 応募なし = 候補が返らない → 未突合のまま残す
      record({ externalId: 'ext-2', lineUserId: 'U2' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(result.autoLinked).toBe(1);
    expect(state.links).toHaveLength(1);
    expect(state.links[0]).toMatchObject({
      diagnosisId: 'diag-ext-1',
      applicationId: 'app-1',
      linkKind: 'auto',
      // 既に現在診断がある応募を自動で差し替えない CAS
      expectedCurrentDiagnosisId: null,
      actor: { actorStaffId: null, actorName: 'system' },
    });
  });

  describe('機械導出タグの付与 (ファネル実装要件定義書 §5.3)', () => {
    test('自動紐づけ成功 (linked=true) 時に診断_受診済みを付与すべき', async () => {
      // Arrange
      state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
      state.applicationFriends.set('app-1', 'friend-1');
      const adapter = adapterOf([record({ externalId: 'ext-1', lineUserId: 'U1' })]);

      // Act
      const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

      // Assert
      expect(result.autoLinked).toBe(1);
      // 第 4 引数は push context (手動紐づけ経路と挙動を揃えるため常に渡す —
      // env から取り出せなければ undefined になり、attachFunnelTag は push なしで進む)
      expect(attachFunnelTagMock).toHaveBeenCalledWith(
        expect.anything(),
        'friend-1',
        'tag:診断_受診済み',
        expect.anything(),
      );
    });

    test('紐づけが起きなければタグも付与しないべき', async () => {
      // Arrange — findJukuAutoLinkTarget が候補なし (自動紐づけの対象外)
      state.applicationFriends.set('app-1', 'friend-1');
      const adapter = adapterOf([record({ externalId: 'ext-1', lineUserId: 'U1' })]);

      // Act
      await syncJukuDiagnosis(recordingDb, {}, { adapter });

      // Assert
      expect(attachFunnelTagMock).not.toHaveBeenCalled();
    });

    test('タグ付与が失敗しても sync 自体は成功しチェックポイントを更新すべき', async () => {
      // Arrange — タグの完遂は pending 台帳 + 自己修復が保証するので、同期を
      // 巻き戻すと紐づけ済みの結果を毎回取り直すことになる
      state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
      state.applicationFriends.set('app-1', 'friend-1');
      attachFunnelTagMock.mockImplementation(async () => {
        throw new Error('tag attach failed');
      });
      const adapter = adapterOf([record({ externalId: 'ext-1', lineUserId: 'U1' })]);

      // Act
      const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

      // Assert
      expect(result.autoLinked).toBe(1);
      const saved = lastStatusWrite();
      expect(saved?.lastSuccessAt).toBeTruthy();
      expect(saved?.lastError).toBeNull();
    });
  });

  test('同じ人の結果が複数あれば実施日時が最新の 1 件だけを紐づけるべき', async () => {
    // Arrange — 受信順に処理すると古い結果が現在診断になる
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const adapter = adapterOf([
      record({ externalId: 'ext-old', takenAt: '2026-08-01T10:00:00.000+09:00' }),
      record({ externalId: 'ext-new', takenAt: '2026-08-14T21:03:00.000+09:00' }),
      record({ externalId: 'ext-mid', takenAt: '2026-08-07T12:00:00.000+09:00' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert — 取り込みは全件、紐づけは最新のみ
    expect(state.upserts).toHaveLength(3);
    expect(result.autoLinked).toBe(1);
    expect(state.links.map((l) => l.diagnosisId)).toEqual(['diag-ext-new']);
  });

  test('実施日時が読めない結果は最新判定から除外すべき', async () => {
    // Arrange — NaN を比較に混ぜると sort の結果が未規定になり受信順に依存する
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const adapter = adapterOf([
      record({ externalId: 'ext-null', takenAt: null }),
      record({ externalId: 'ext-bad', takenAt: 'not-a-date' }),
      record({ externalId: 'ext-old', takenAt: '2026-08-01T10:00:00.000+09:00' }),
      record({ externalId: 'ext-new', takenAt: '2026-08-14T21:03:00.000+09:00' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert — 取り込みは全件、紐づけは日時が読める中の最新
    expect(state.upserts).toHaveLength(4);
    expect(result.autoLinked).toBe(1);
    expect(state.links.map((l) => l.diagnosisId)).toEqual(['diag-ext-new']);
  });

  test('実施日時が全件読めない人は自動紐づけしないべき', async () => {
    // Arrange — 日時不明の結果を現在診断にしない (未突合のまま手動対応へ)
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const adapter = adapterOf([
      record({ externalId: 'ext-null', takenAt: null }),
      record({ externalId: 'ext-bad', takenAt: 'not-a-date' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(state.upserts).toHaveLength(2);
    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });

  test('同時刻の結果は実行のたびに選び直さない (決定的に割る)', async () => {
    // Arrange
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const sameTime = '2026-08-14T21:03:00.000+09:00';
    const adapter = adapterOf([
      record({ externalId: 'b', takenAt: sameTime }),
      record({ externalId: 'a', takenAt: sameTime }),
    ]);

    // Act
    await syncJukuDiagnosis(recordingDb, {}, { adapter });
    const first = state.links.map((l) => l.diagnosisId);
    state.links = [];
    await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(first).toEqual(['diag-a']);
    expect(state.links.map((l) => l.diagnosisId)).toEqual(['diag-a']);
  });

  test('人が解除した組み合わせは自動で紐づけ直さないべき', async () => {
    // Arrange
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    state.manuallyUnlinked.add('diag-ext-new:app-1');
    const adapter = adapterOf([
      record({ externalId: 'ext-old', takenAt: '2026-08-01T10:00:00.000+09:00' }),
      record({ externalId: 'ext-new', takenAt: '2026-08-14T21:03:00.000+09:00' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert — 次に新しい結果で代替もしない (解除の判断が結局上書きされるため)
    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });

  test('既に紐づけ済み・対象外処分済みの結果には触れないべき', async () => {
    // Arrange
    state.rows.set('ext-linked', {
      id: 'diag-linked',
      external_id: 'ext-linked',
      taken_at: '2026-08-14T21:03:00.000+09:00',
      application_id: 'app-9',
      line_user_id: 'U1',
      archived: 0,
    });
    state.rows.set('ext-archived', {
      id: 'diag-archived',
      external_id: 'ext-archived',
      taken_at: '2026-08-14T21:03:00.000+09:00',
      application_id: null,
      line_user_id: 'U1',
      archived: 1,
    });
    state.autoLinkTargets.set('U1', { applicationId: 'app-1' });
    const adapter = adapterOf([
      record({ externalId: 'ext-linked' }),
      record({ externalId: 'ext-archived' }),
    ]);

    // Act
    const result = await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(result.autoLinked).toBe(0);
    expect(state.links).toHaveLength(0);
  });

  test('取得窓は前回成功を起点にし、初回は全期間を取りに行くべき', async () => {
    // Arrange — 固定 7 日窓だと、それより長い障害の間の結果が無音で欠ける
    const adapter = adapterOf([]);

    // Act — 初回 (成功記録なし)
    await syncJukuDiagnosis(recordingDb, {}, { adapter });
    // 2 回目 (前回成功あり)
    state.storedStatus = JSON.stringify({ lastSuccessAt: '2026-08-14T12:00:00.000+09:00' });
    await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    expect(state.ranges[0].from).toBe('2020-01-01T00:00:00.000+09:00');
    // 前回成功 − 1h の重複マージン
    expect(state.ranges[1].from).toBe('2026-08-14T11:00:00.000+09:00');
  });

  test('連携状態の書き込みが競合したら読み直して 1 回やり直すべき', async () => {
    // Arrange
    state.failNextCas = true;
    const adapter = adapterOf([]);

    // Act
    await syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert — CAS が 0 行だった分を読み直して書き直す
    const statusWrites = state.writes.filter((w) => w.sql.includes('account_settings'));
    expect(statusWrites.length).toBeGreaterThanOrEqual(2);
    expect(statusWrites[0].sql).toContain('account_settings.value = ?');
  });

  test('取得に失敗したら連携エラーを記録して例外を投げるべき', async () => {
    // Arrange
    const adapter: JukuDiagnosisAdapter = {
      fetchByUserId: async () => null,
      listByDateRange: async () => {
        throw new Error('diagnosis API unreachable');
      },
    };

    // Act
    const run = syncJukuDiagnosis(recordingDb, {}, { adapter });

    // Assert
    await expect(run).rejects.toThrow('diagnosis API unreachable');
    const saved = lastStatusWrite();
    expect(saved?.lastError).toBe('diagnosis API unreachable');
    expect(saved?.lastErrorAt).toBeTruthy();
  });

  test('失敗の記録は前回成功を消さないべき (障害中の結果を取りこぼさない)', async () => {
    // Arrange — lastSuccessAt が消えると次回の窓が全期間に戻る/取りこぼす
    state.storedStatus = JSON.stringify({ lastSuccessAt: '2026-08-14T12:00:00.000+09:00' });
    const adapter: JukuDiagnosisAdapter = {
      fetchByUserId: async () => null,
      listByDateRange: async () => {
        throw new Error('diagnosis API unreachable');
      },
    };

    // Act
    await expect(syncJukuDiagnosis(recordingDb, {}, { adapter })).rejects.toThrow();

    // Assert
    const saved = lastStatusWrite();
    expect(saved?.lastSuccessAt).toBe('2026-08-14T12:00:00.000+09:00');
    expect(saved?.lastError).toBe('diagnosis API unreachable');
  });
});
