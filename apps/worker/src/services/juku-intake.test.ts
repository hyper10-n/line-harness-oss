import { describe, expect, test, beforeEach, vi } from 'vitest';
import type { Form as DbForm, JukuApplicationRow, JukuFormSettingsRow } from '@line-crm/db';

// ── in-memory な応募ストア ────────────────────────────────────────────────────
// SQL の意味 (friend × cohort × round のスコープ・duplicate_cleared の除外・
// form_submission の created_at 昇順・confirmation_status の楽観 claim・
// form_submission_id UNIQUE による INSERT OR IGNORE) をそのまま写した fake

interface AppRow extends JukuApplicationRow {
  submission_created_at: string;
}

interface Store {
  applications: AppRow[];
  drafts: Array<{ formId: string; lineUserId: string }>;
  messagesLog: Array<Record<string, unknown>>;
  /** tag_added シナリオの id */
  scenarios: string[];
  enrollments: Array<{ friendId: string; scenarioId: string }>;
  /** friend_tags にタグ行があるか */
  tagAttached: boolean;
  /** ensureTagByName で解決した機械導出タグ名 */
  ensuredTags: string[];
  milestones: Array<{
    lineAccountId: string;
    cohort: string;
    stage: string;
    subjectKey: string;
    reachedAt: string;
    mode: string;
  }>;
  /** 重複マーク適用の直前に割り込む (並行再構成の再現) */
  onBeforeApplyMarks: (() => void) | null;
}

const store: Store = {
  applications: [],
  drafts: [],
  messagesLog: [],
  scenarios: [],
  enrollments: [],
  tagAttached: false,
  ensuredTags: [],
  milestones: [],
  onBeforeApplyMarks: null,
};

let revCounter = 0;
function nextRev(): string {
  revCounter += 1;
  return `rev-${revCounter}`;
}

/** submission ごとの作成時刻。応募の新旧はこの値で決まる */
const submissionTimes = new Map<string, string>();

/** フォーム設定タグと機械導出タグを取り違えないための呼び出し数 */
function attachTagCalls(tagId: string): number {
  return attachTagMock.mock.calls.filter((call) => (call[2] as string) === tagId).length;
}

/** 応募 intake が付ける機械導出タグ (ensureTagByName のモック値) */
const FUNNEL_APPLIED_TAG = 'tag:塾202610_応募';

function makeApplication(overrides: Partial<AppRow> = {}): AppRow {
  return {
    id: overrides.id ?? `app-${store.applications.length + 1}`,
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
    // rev は必ず採番器から取る。固定値だと「割り込みで rev が変わった」の
    // 再現が同じ値に落ちて、競合テストが素通りする
    rev: nextRev(),
    confirmation_status: 'pending',
    entitlement_revoked_at: null,
    entitlement_revoked_reason: null,
    created_at: '2026-07-29T00:00:00.000+09:00',
    updated_at: '2026-07-29T00:00:00.000+09:00',
    submission_created_at: '2026-07-29T00:00:00.000+09:00',
    ...overrides,
  };
}

// 引数を受ける形にしておく: フォーム設定タグと機械導出タグ (2 本立て) で
// 挙動を撃ち分けるテストが tagId を見る必要がある
const attachTagMock = vi.fn(
  async (..._args: unknown[]): Promise<{ added: boolean }> => ({ added: true }),
);
vi.mock('./friend-tag-attach.js', () => ({
  attachTagAndFireSideEffects: (...args: unknown[]) => attachTagMock(...args),
}));

const fireEventMock = vi.fn(async () => undefined);
vi.mock('./event-bus.js', () => ({
  fireEvent: (...args: unknown[]) => fireEventMock(...(args as [])),
}));

const pushMessageMock = vi.fn(async () => undefined);
vi.mock('@line-crm/line-sdk', () => ({
  LineClient: class {
    pushMessage = pushMessageMock;
  },
}));

vi.mock('./step-delivery.js', () => ({
  buildMessage: (messageType: string, content: string) => ({ type: messageType, text: content }),
  expandVariables: (content: string) => content,
  messageToLogPayload: (m: { type: string; text: string }) => ({
    messageType: m.type,
    content: m.text,
  }),
  resolveMetadata: async () => ({}),
}));

vi.mock('./auto-track.js', () => ({
  appendFriendToTrackedLinks: async (_db: unknown, content: string) => content,
}));

vi.mock('@line-crm/db', () => ({
  JUKU_SETTLED_STATUSES: [
    'accepted',
    'confirmed',
    'waitlisted',
    'rejected',
    'promoted',
    'withdrawn',
  ],
  jstNow: () => '2026-07-29T12:00:00.000+09:00',
  getLineAccountById: async () => ({ id: 'acc-1', channel_access_token: 'oa-token' }),
  getJukuApplicationByFormSubmissionId: async (_db: unknown, submissionId: string) =>
    store.applications.find((a) => a.form_submission_id === submissionId) ?? null,
  // INSERT OR IGNORE + 再取得。form_submission_id が既にあれば既存行を返す
  createJukuApplication: async (
    _db: unknown,
    input: {
      lineAccountId: string;
      cohort: string;
      round: number;
      formSubmissionId: string;
      friendId: string | null;
    },
  ) => {
    const existing = store.applications.find(
      (a) => a.form_submission_id === input.formSubmissionId,
    );
    if (existing) {
      // 未紐づけ行に、今回確定した友だちを補完する (逆方向は維持)
      if (existing.friend_id === null && input.friendId !== null) {
        existing.friend_id = input.friendId;
        existing.rev = nextRev();
      }
      return existing;
    }
    const row = makeApplication({
      line_account_id: input.lineAccountId,
      cohort: input.cohort,
      round: input.round,
      form_submission_id: input.formSubmissionId,
      friend_id: input.friendId,
      submission_created_at:
        submissionTimes.get(input.formSubmissionId) ?? '2026-07-29T00:00:00.000+09:00',
    });
    store.applications.push(row);
    return row;
  },
  getJukuApplicationsForFriendInRound: async (
    _db: unknown,
    input: { friendId: string; cohort: string; round: number },
  ) =>
    store.applications
      .filter(
        (a) =>
          a.friend_id === input.friendId &&
          a.cohort === input.cohort &&
          a.round === input.round &&
          a.duplicate_cleared === 0,
      )
      .sort(
        (a, b) =>
          a.submission_created_at.localeCompare(b.submission_created_at) ||
          a.id.localeCompare(b.id),
      ),
  // 単一バッチ + 行ごとの rev 楽観条件をそのまま写す
  applyJukuDuplicateMarks: async (
    _db: unknown,
    marks: Array<{
      id: string;
      expectedRev: string;
      duplicateOf: string | null;
      duplicateKind: 'old' | 'new' | null;
    }>,
  ) => {
    if (marks.length === 0) return { applied: 0, expected: 0 };
    store.onBeforeApplyMarks?.();
    let applied = 0;
    for (const mark of marks) {
      const row = store.applications.find((a) => a.id === mark.id);
      if (!row || row.rev !== mark.expectedRev) continue;
      row.duplicate_of = mark.duplicateOf;
      row.duplicate_kind = mark.duplicateKind;
      row.rev = nextRev();
      applied += 1;
    }
    return { applied, expected: marks.length };
  },
  claimJukuConfirmationSending: async (_db: unknown, id: string) => {
    const row = store.applications.find((a) => a.id === id);
    if (!row) return false;
    if (row.confirmation_status !== 'pending' && row.confirmation_status !== 'failed') return false;
    row.confirmation_status = 'sending';
    return true;
  },
  resolveJukuConfirmation: async (_db: unknown, id: string, result: 'sent' | 'failed') => {
    const row = store.applications.find((a) => a.id === id);
    if (row && row.confirmation_status === 'sending') row.confirmation_status = result;
  },
  setJukuApplicationIntegrityError: async (_db: unknown, id: string, value: string | null) => {
    const row = store.applications.find((a) => a.id === id);
    if (row) row.integrity_error = value;
  },
  deleteJukuFormDraft: async (_db: unknown, formId: string, lineUserId: string) => {
    store.drafts = store.drafts.filter(
      (d) => !(d.formId === formId && d.lineUserId === lineUserId),
    );
  },
  enrollFriendInScenario: async (_db: unknown, friendId: string, scenarioId: string) => {
    store.enrollments.push({ friendId, scenarioId });
    return null;
  },
  // 集客ファネルの機械導出タグ / 日次 milestone (juku-funnel-tags.js 経由で使われる)
  ensureTagByName: async (_db: unknown, name: string) => {
    store.ensuredTags.push(name);
    return `tag:${name}`;
  },
  observeJukuMilestones: async (
    _db: unknown,
    lineAccountId: string,
    entries: Array<{ cohort: string; stage: string; subjectKey: string; reachedAt: string }>,
    mode = 'earlier-only',
  ) => {
    for (const entry of entries) store.milestones.push({ ...entry, lineAccountId, mode });
    return { statements: entries.length };
  },
  rederiveJukuMilestones: async () => ({ deleted: 0, written: 0, statements: 0 }),
  toJstString: (date: Date) =>
    new Date(date.getTime() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00'),
}));

const { runJukuIntake } = await import('./juku-intake.js');

// friends / scenarios / friend_scenarios の SELECT と messages_log の INSERT を
// 受ける最小の D1 スタブ
function makeDb(
  friend: Record<string, unknown> | null,
  opts: { failMessagesLog?: boolean; failTagLookup?: boolean } = {},
): D1Database {
  return {
    prepare(sql: string) {
      const stmt = {
        bind: (...values: unknown[]) => ({
          first: async () => {
            if (sql.includes('FROM friend_tags')) {
              // 実在確認そのものが失敗する状況 (判定不能) の再現
              if (opts.failTagLookup) throw new Error('friend_tags lookup failed');
              return store.tagAttached ? { ok: 1 } : null;
            }
            if (sql.includes('FROM friend_scenarios')) {
              return (
                store.enrollments.find(
                  (e) => e.friendId === values[0] && e.scenarioId === values[1],
                ) ?? null
              );
            }
            if (sql.includes('FROM form_submissions')) {
              const created =
                submissionTimes.get(values[0] as string) ?? '2026-07-29T00:00:00.000+09:00';
              return { created_at: created };
            }
            if (sql.includes('FROM friends')) return friend;
            return null;
          },
          run: async () => {
            if (sql.includes('INSERT INTO messages_log')) {
              if (opts.failMessagesLog) throw new Error('messages_log write failed');
              store.messagesLog.push({ sql, values });
            }
            return { meta: { changes: 1 } };
          },
          all: async () => {
            if (sql.includes('FROM scenarios')) {
              return { results: store.scenarios.map((id) => ({ id })) };
            }
            return { results: [] };
          },
        }),
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

const FRIEND = {
  id: 'friend-1',
  line_user_id: 'U1',
  display_name: '高木',
  user_id: null,
  ref_code: null,
  metadata: '{}',
};

const SETTINGS: JukuFormSettingsRow = {
  form_id: 'form-1',
  line_account_id: 'acc-1',
  cohort: '202610',
  round: 1,
  is_open: 1,
  created_at: '2026-07-01T00:00:00.000+09:00',
  updated_at: '2026-07-01T00:00:00.000+09:00',
};

function makeForm(overrides: Partial<DbForm> = {}): DbForm {
  return {
    id: 'form-1',
    name: '応募フォーム',
    description: null,
    fields: '[]',
    on_submit_tag_id: 'tag-juku',
    on_submit_scenario_id: null,
    on_submit_message_type: 'text',
    on_submit_message_content: 'ご応募ありがとうございます',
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
    ...overrides,
  };
}

function intake(
  db: D1Database,
  overrides: Partial<{
    form: DbForm;
    formSubmissionId: string;
    friendId: string | null;
    lineUserId: string | null;
  }> = {},
): ReturnType<typeof runJukuIntake> {
  return runJukuIntake(
    { DB: db, LINE_CHANNEL_ACCESS_TOKEN: 'default-token', WORKER_URL: 'https://worker.example.com' },
    {
      form: overrides.form ?? makeForm(),
      settings: SETTINGS,
      formSubmissionId: overrides.formSubmissionId ?? 'sub-1',
      friendId: overrides.friendId === undefined ? 'friend-1' : overrides.friendId,
      lineUserId: overrides.lineUserId === undefined ? 'U1' : overrides.lineUserId,
      apiOrigin: 'https://worker.example.com',
    },
  );
}

beforeEach(() => {
  store.applications = [];
  store.drafts = [{ formId: 'form-1', lineUserId: 'U1' }];
  store.messagesLog = [];
  store.scenarios = [];
  store.enrollments = [];
  store.tagAttached = false;
  store.ensuredTags = [];
  store.milestones = [];
  store.onBeforeApplyMarks = null;
  revCounter = 0;
  submissionTimes.clear();
  attachTagMock.mockClear();
  attachTagMock.mockImplementation(async () => {
    store.tagAttached = true;
    return { added: true };
  });
  fireEventMock.mockClear();
  fireEventMock.mockImplementation(async () => undefined);
  pushMessageMock.mockClear();
  pushMessageMock.mockImplementation(async () => undefined);
});

describe('runJukuIntake — 正常系', () => {
  test('応募作成・タグ付与・受付確認・draft 削除がそろうべき', async () => {
    const { application, failures } = await intake(makeDb(FRIEND));

    expect(failures).toEqual([]);
    expect(application.status).toBe('applied');
    expect(application.cohort).toBe('202610');
    expect(application.round).toBe(1);
    expect(application.line_account_id).toBe('acc-1');
    expect(attachTagMock).toHaveBeenCalledWith(
      expect.anything(),
      'friend-1',
      'tag-juku',
      expect.anything(),
    );
    expect(pushMessageMock).toHaveBeenCalledTimes(1);
    expect(application.confirmation_status).toBe('sent');
    expect(store.messagesLog).toHaveLength(1);
    expect(store.drafts).toHaveLength(0);
    expect(application.integrity_error).toBeNull();
  });

  test('未紐づけ応募ではタグ付与も受付確認も行わないべき', async () => {
    const { application, failures } = await intake(makeDb(null), {
      friendId: null,
      lineUserId: null,
    });

    expect(failures).toEqual([]);
    expect(application.friend_id).toBeNull();
    expect(attachTagMock).not.toHaveBeenCalled();
    expect(pushMessageMock).not.toHaveBeenCalled();
    expect(application.confirmation_status).toBe('pending');
  });

  test('on_submit_message_* 未設定でも既定文面で受付確認を送るべき', async () => {
    const form = makeForm({ on_submit_message_type: null, on_submit_message_content: null });
    await intake(makeDb(FRIEND), { form });

    expect(pushMessageMock).toHaveBeenCalledTimes(1);
    const [, messages] = pushMessageMock.mock.calls[0] as unknown as [string, Array<{ text: string }>];
    expect(messages[0].text).toContain('ご応募ありがとうございます');
  });

  test('同じ submission への同時 intake で応募が二重に作られないべき', async () => {
    await Promise.all([intake(makeDb(FRIEND)), intake(makeDb(FRIEND))]);

    expect(store.applications).toHaveLength(1);
  });

  test('未紐づけで作られた応募は、後から確定した友だちで補完されるべき', async () => {
    // 初回は ID トークンを検証できず未紐づけで受け付けた
    const first = await intake(makeDb(null), { friendId: null, lineUserId: null });
    expect(first.application.friend_id).toBeNull();
    expect(first.application.confirmation_status).toBe('pending');

    // 復旧の再送では検証できた
    const second = await intake(makeDb(FRIEND));

    expect(second.application.friend_id).toBe('friend-1');
    // 補完後はタグ・受付確認まで通常どおり進む。フォーム設定タグは 1 回だけ
    // (もう 1 回は機械導出タグ `塾<期>_応募` — 2 本立て)
    expect(attachTagCalls('tag-juku')).toBe(1);
    expect(pushMessageMock).toHaveBeenCalledTimes(1);
    expect(second.application.confirmation_status).toBe('sent');
    expect(store.applications).toHaveLength(1);
  });

  test('紐づけ済みの応募は、検証できない再実行で friend_id を失わないべき', async () => {
    await intake(makeDb(FRIEND));

    const second = await intake(makeDb(null), { friendId: null, lineUserId: null });

    expect(second.application.friend_id).toBe('friend-1');
  });
});

describe('runJukuIntake — 重複判定', () => {
  /** submission の作成時刻を明示して応募を仕込む */
  function seed(id: string, submissionId: string, at: string, overrides: Partial<AppRow> = {}) {
    submissionTimes.set(submissionId, at);
    store.applications.push(
      makeApplication({
        id,
        form_submission_id: submissionId,
        submission_created_at: at,
        ...overrides,
      }),
    );
  }

  test('既存応募が選考前なら既存を「重複(旧)」にすべき', async () => {
    seed('app-old', 'sub-old', '2026-07-01T00:00:00.000+09:00', { status: 'screening' });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');

    const { application } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-new' });

    const old = store.applications.find((a) => a.id === 'app-old')!;
    expect(old.duplicate_kind).toBe('old');
    expect(old.duplicate_of).toBe(application.id);
    expect(application.duplicate_kind).toBeNull();
    expect(application.duplicate_of).toBeNull();
  });

  test('既存応募が確定系なら今回を「重複(新)」にすべき', async () => {
    seed('app-old', 'sub-old', '2026-07-01T00:00:00.000+09:00', { status: 'confirmed' });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');

    const { application } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-new' });

    expect(application.duplicate_kind).toBe('new');
    expect(application.duplicate_of).toBe('app-old');
    expect(store.applications.find((a) => a.id === 'app-old')!.duplicate_kind).toBeNull();
  });

  test('別ラウンドの応募は重複扱いしないべき', async () => {
    seed('app-r2', 'sub-old', '2026-07-01T00:00:00.000+09:00', { round: 2 });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');

    const { application } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-new' });

    expect(application.duplicate_kind).toBeNull();
    expect(store.applications.find((a) => a.id === 'app-r2')!.duplicate_kind).toBeNull();
  });

  test('手動解除済みの応募は重複判定の対象外であるべき', async () => {
    seed('app-cleared', 'sub-old', '2026-07-01T00:00:00.000+09:00', {
      status: 'confirmed',
      duplicate_cleared: 1,
    });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');

    const { application } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-new' });

    expect(application.duplicate_kind).toBeNull();
    expect(application.duplicate_of).toBeNull();
  });

  test('古い応募の再実行でも正本が入れ替わらないべき', async () => {
    // retry や orphan 復旧では intake の実行順が応募の新旧と一致しない
    seed('app-old', 'sub-old', '2026-07-01T00:00:00.000+09:00', {
      status: 'screening',
      duplicate_kind: 'old',
      duplicate_of: 'app-new',
    });
    seed('app-new', 'sub-new', '2026-07-10T00:00:00.000+09:00');

    await intake(makeDb(FRIEND), { formSubmissionId: 'sub-old' });

    const old = store.applications.find((a) => a.id === 'app-old')!;
    const latest = store.applications.find((a) => a.id === 'app-new')!;
    expect(old.duplicate_kind).toBe('old');
    expect(old.duplicate_of).toBe('app-new');
    expect(latest.duplicate_kind).toBeNull();
    expect(latest.duplicate_of).toBeNull();
  });

  test('相互参照になっていた状態も再実行で正本 1 件に整うべき', async () => {
    seed('app-a', 'sub-a', '2026-07-01T00:00:00.000+09:00', {
      duplicate_kind: 'old',
      duplicate_of: 'app-b',
    });
    seed('app-b', 'sub-b', '2026-07-10T00:00:00.000+09:00', {
      duplicate_kind: 'old',
      duplicate_of: 'app-a',
    });

    await intake(makeDb(FRIEND), { formSubmissionId: 'sub-b' });

    const primaries = store.applications.filter((a) => a.duplicate_of === null);
    expect(primaries.map((a) => a.id)).toEqual(['app-b']);
    expect(store.applications.find((a) => a.id === 'app-a')!.duplicate_kind).toBe('old');
  });

  test('並行 2 応募の再構成でも正本が 1 件に収束すべき', async () => {
    submissionTimes.set('sub-a', '2026-07-01T00:00:00.000+09:00');
    submissionTimes.set('sub-b', '2026-07-10T00:00:00.000+09:00');

    await Promise.all([
      intake(makeDb(FRIEND), { formSubmissionId: 'sub-a' }),
      intake(makeDb(FRIEND), { formSubmissionId: 'sub-b' }),
    ]);

    const rows = store.applications;
    expect(rows).toHaveLength(2);
    const primaries = rows.filter((a) => a.duplicate_of === null);
    expect(primaries).toHaveLength(1);
    // 正本は submission が新しいほう (sub-b)、もう一方は「重複(旧)」
    expect(primaries[0].form_submission_id).toBe('sub-b');
    const other = rows.find((a) => a.form_submission_id === 'sub-a')!;
    expect(other.duplicate_kind).toBe('old');
    expect(other.duplicate_of).toBe(primaries[0].id);
  });

  test('適用直前の割り込みは 1 回のやり直しで収束すべき', async () => {
    seed('app-old', 'sub-old', '2026-07-01T00:00:00.000+09:00', { status: 'screening' });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');
    // 最初の適用の直前だけ、別の再構成が rev を進めたことにする
    let interfered = false;
    store.onBeforeApplyMarks = () => {
      if (interfered) return;
      interfered = true;
      store.applications.find((a) => a.id === 'app-old')!.rev = nextRev();
    };

    const { application, failures } = await intake(makeDb(FRIEND), {
      formSubmissionId: 'sub-new',
    });

    expect(failures.map((f) => f.step)).not.toContain('duplicate');
    const old = store.applications.find((a) => a.id === 'app-old')!;
    expect(old.duplicate_kind).toBe('old');
    expect(old.duplicate_of).toBe(application.id);
  });

  test('割り込みが続く場合は整合エラーに記録して終了すべき (無限再試行しない)', async () => {
    seed('app-old', 'sub-old', '2026-07-01T00:00:00.000+09:00', { status: 'screening' });
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');
    let interferences = 0;
    store.onBeforeApplyMarks = () => {
      interferences += 1;
      store.applications.find((a) => a.id === 'app-old')!.rev = nextRev();
    };

    const { application, failures } = await intake(makeDb(FRIEND), {
      formSubmissionId: 'sub-new',
    });

    expect(failures.map((f) => f.step)).toContain('duplicate');
    expect(application.integrity_error).toContain('duplicate');
    // 読み直しは初回 + やり直し 1 回の計 2 回まで
    expect(interferences).toBe(2);
    // 受付そのものは続行している
    expect(application.confirmation_status).toBe('sent');
  });

  test('単独になった応募は重複マークが外れるべき', async () => {
    seed('app-only', 'sub-only', '2026-07-01T00:00:00.000+09:00', {
      duplicate_kind: 'old',
      duplicate_of: 'app-gone',
    });

    await intake(makeDb(FRIEND), { formSubmissionId: 'sub-only' });

    const row = store.applications.find((a) => a.id === 'app-only')!;
    expect(row.duplicate_kind).toBeNull();
    expect(row.duplicate_of).toBeNull();
  });
});

describe('runJukuIntake — 部分失敗と再実行', () => {
  test('タグ付与の失敗を integrity_error に記録し受付は続行すべき', async () => {
    attachTagMock.mockImplementation(async () => {
      throw new Error('tag failed');
    });

    const { application, failures } = await intake(makeDb(FRIEND));

    expect(failures.map((f) => f.step)).toContain('tag_insert');
    expect(application.integrity_error).toContain('tag_insert');
    expect(application.confirmation_status).toBe('sent');
  });

  test('タグ付与後にシナリオ登録が落ちても復旧し、二重登録しないべき', async () => {
    store.scenarios = ['scenario-1'];
    // タグ行は入ったが helper 内のシナリオ登録で落ちた状態。以降 attachTag は
    // added=false を返すので、シナリオ登録は intake 側で保証する必要がある
    attachTagMock.mockImplementation(async () => {
      throw new Error('scenario enroll failed inside helper');
    });
    const first = await intake(makeDb(FRIEND));
    expect(first.failures.map((f) => f.step)).toContain('tag_insert');
    expect(store.enrollments).toHaveLength(1);

    attachTagMock.mockImplementation(async () => ({ added: false }));
    await intake(makeDb(FRIEND));

    expect(store.enrollments).toEqual([{ friendId: 'friend-1', scenarioId: 'scenario-1' }]);
  });

  test('受付確認の push 失敗を failed として記録すべき', async () => {
    pushMessageMock.mockImplementation(async () => {
      throw new Error('push failed');
    });

    const { application, failures } = await intake(makeDb(FRIEND));

    expect(failures[0]).toMatchObject({ step: 'confirmation' });
    expect(application.confirmation_status).toBe('failed');
    expect(store.messagesLog).toHaveLength(0);
  });

  test('push 成功後の失敗は sending のまま残し、retry で二重送信しないべき', async () => {
    // LINE 送信は取り消せないので、送達済みを failed にすると retry が 2 通目を送る
    const { application, failures } = await intake(makeDb(FRIEND, { failMessagesLog: true }));

    expect(failures[0]).toMatchObject({ step: 'confirmation' });
    expect(application.confirmation_status).toBe('sending');
    expect(pushMessageMock).toHaveBeenCalledTimes(1);

    await intake(makeDb(FRIEND));

    expect(pushMessageMock).toHaveBeenCalledTimes(1);
  });

  test('failed からの retry で再送し integrity_error が解消されるべき', async () => {
    pushMessageMock.mockImplementation(async () => {
      throw new Error('push failed');
    });
    await intake(makeDb(FRIEND));
    pushMessageMock.mockImplementation(async () => undefined);

    const { application, failures } = await intake(makeDb(FRIEND));

    expect(failures).toEqual([]);
    expect(application.confirmation_status).toBe('sent');
    expect(application.integrity_error).toBeNull();
    expect(store.applications).toHaveLength(1);
  });

  test('送信済みの応募を再実行しても受付確認を二重送信しないべき', async () => {
    await intake(makeDb(FRIEND));
    expect(pushMessageMock).toHaveBeenCalledTimes(1);

    await intake(makeDb(FRIEND));

    expect(pushMessageMock).toHaveBeenCalledTimes(1);
    expect(store.applications).toHaveLength(1);
  });

  test('初回の正常系では tag_change を intake から二重発火しないべき', async () => {
    await intake(makeDb(FRIEND));

    // helper が added=true で発火済みなので intake からは呼ばない
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('タグ保存後に落ちても同じ実行で発火し、retry では再発火しないべき', async () => {
    // helper がタグ行を入れた後に落ちた状態 (tag_change は未発火)。
    // 落とすのはフォーム設定タグの経路だけ — 機械導出タグは別項目なので巻き込まない
    attachTagMock.mockImplementation(async (...args: unknown[]) => {
      if ((args[2] as string) !== 'tag-juku') return { added: true };
      store.tagAttached = true;
      throw new Error('failed after tag insert');
    });

    const first = await intake(makeDb(FRIEND));

    // 同じ実行の中で取りこぼしを補って発火する
    expect(fireEventMock).toHaveBeenCalledTimes(1);
    expect(fireEventMock).toHaveBeenCalledWith(expect.anything(), 'tag_change', {
      friendId: 'friend-1',
      eventData: { tagId: 'tag-juku', action: 'add' },
    });
    // タグ行は実在するので tag_insert を失敗として残さない。残すと次の retry が
    // 確実にもう一度発火してしまう (クラッシュ不要の二重発火)
    expect(first.failures.map((f) => f.step)).not.toContain('tag_insert');
    expect(first.application.integrity_error).toBeNull();

    // retry: タグは既付与 (added=false)。記録が無いので再発火しない
    fireEventMock.mockClear();
    attachTagMock.mockImplementation(async () => ({ added: false }));
    await intake(makeDb(FRIEND));

    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('タグ挿入前に落ちた場合は retry でちょうど 1 回だけ発火すべき', async () => {
    // タグ行が入る前に落ちた状態
    attachTagMock.mockImplementation(async () => {
      throw new Error('failed before tag insert');
    });

    const first = await intake(makeDb(FRIEND));

    // 行が無いので失敗として記録し、付いていないタグのイベントは流さない
    expect(first.failures.map((f) => f.step)).toContain('tag_insert');
    expect(fireEventMock).not.toHaveBeenCalled();

    // retry: 今度は付与に成功する。helper が 1 回発火し、intake からは撃たない
    attachTagMock.mockImplementation(async () => {
      store.tagAttached = true;
      return { added: true };
    });
    const second = await intake(makeDb(FRIEND));

    expect(fireEventMock).not.toHaveBeenCalled();
    expect(second.failures).toEqual([]);
    expect(second.application.integrity_error).toBeNull();

    // さらに再実行しても発火しない
    attachTagMock.mockImplementation(async () => ({ added: false }));
    await intake(makeDb(FRIEND));
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('イベントを発火しない経路でタグが付いた場合、retry で 1 回発火すべき', async () => {
    // tag_insert 前に落ちる → 失敗を記録し、この実行では発火しない
    attachTagMock.mockImplementation(async () => {
      throw new Error('failed before tag insert');
    });
    const first = await intake(makeDb(FRIEND));
    expect(first.failures.map((f) => f.step)).toContain('tag_insert');
    expect(fireEventMock).not.toHaveBeenCalled();

    // 実行の合間に、tag_change を発火しない経路でタグ行が付いた状態にする
    // (packages/db の addTagToFriend / duplicate-detect / stripe の auto-tag は
    //  いずれも friend_tags へ INSERT するだけで tag_change を流さない)
    store.tagAttached = true;
    attachTagMock.mockImplementation(async () => ({ added: false }));

    const second = await intake(makeDb(FRIEND));

    // pending の tag_insert が「イベント未発火」の手がかりとして効き、1 回だけ補う
    expect(fireEventMock).toHaveBeenCalledTimes(1);
    expect(second.failures).toEqual([]);

    // 記録が解消された後は再発火しない
    fireEventMock.mockClear();
    await intake(makeDb(FRIEND));
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('実在確認が判定不能のときはこの実行では発火せず、retry で 1 回発火すべき', async () => {
    // タグ行は入ったが helper が落ち、さらに実在確認の SELECT も失敗する状態。
    // 記録と発火の判断が同じ 1 回の確認に依存するので、判定不能なら発火しない
    attachTagMock.mockImplementation(async () => {
      store.tagAttached = true;
      throw new Error('failed after tag insert');
    });

    const first = await intake(makeDb(FRIEND, { failTagLookup: true }));

    expect(first.failures.map((f) => f.step)).toContain('tag_insert');
    expect(fireEventMock).not.toHaveBeenCalled();

    // retry: 行は実在するので added=false + pending の tag_insert で 1 回だけ補う
    attachTagMock.mockImplementation(async () => ({ added: false }));
    const second = await intake(makeDb(FRIEND));

    expect(fireEventMock).toHaveBeenCalledTimes(1);
    expect(second.failures).toEqual([]);

    // 記録が解消された後は再発火しない
    fireEventMock.mockClear();
    await intake(makeDb(FRIEND));
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('再発火そのものが失敗したら tag_event を記録し retry で復旧すべき', async () => {
    attachTagMock.mockImplementation(async () => {
      store.tagAttached = true;
      throw new Error('failed after tag insert');
    });
    fireEventMock.mockImplementation(async () => {
      throw new Error('event bus down');
    });

    const first = await intake(makeDb(FRIEND));

    expect(first.failures.map((f) => f.step)).toContain('tag_event');
    expect(first.application.integrity_error).toContain('tag_event');

    // retry: 記録が残っているので再発火する
    fireEventMock.mockClear();
    fireEventMock.mockImplementation(async () => undefined);
    attachTagMock.mockImplementation(async () => ({ added: false }));
    const second = await intake(makeDb(FRIEND));

    expect(fireEventMock).toHaveBeenCalledTimes(1);
    expect(second.failures).toEqual([]);
  });

  test('タグ以外の失敗記録だけでは tag_change を再発火しないべき', async () => {
    // 受付確認だけが失敗して残っている応募。タグ側は完了済みなので、
    // retry のたびにイベントを撃ち直してはいけない
    submissionTimes.set('sub-1', '2026-07-01T00:00:00.000+09:00');
    store.applications.push(
      makeApplication({
        id: 'app-existing',
        form_submission_id: 'sub-1',
        integrity_error: JSON.stringify({
          at: '2026-07-29T00:00:00.000+09:00',
          failures: [{ step: 'confirmation', error: 'push failed' }],
        }),
        confirmation_status: 'failed',
      }),
    );
    store.tagAttached = true;
    attachTagMock.mockImplementation(async () => ({ added: false }));

    const { failures } = await intake(makeDb(FRIEND));

    expect(failures).toEqual([]);
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('タグ行が無いときは tag_change を発火しないべき', async () => {
    attachTagMock.mockImplementation(async () => {
      throw new Error('insert failed');
    });

    await intake(makeDb(FRIEND));

    expect(store.tagAttached).toBe(false);
    expect(fireEventMock).not.toHaveBeenCalled();
  });

  test('orphan submission の再実行では応募が作られるべき', async () => {
    // 応募作成に失敗して submission だけが残った状態 = ストアが空
    expect(store.applications).toHaveLength(0);

    const { application } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-orphan' });

    expect(application.form_submission_id).toBe('sub-orphan');
    expect(store.applications).toHaveLength(1);
  });
});

// 集客ファネルの機械導出タグ / 日次 milestone (ファネル実装要件定義書 §5.3 / §6)
describe('runJukuIntake — ファネルのタグと milestone', () => {
  test('有効応募には `塾<期>_応募` と applied milestone が付くべき', async () => {
    const { failures } = await intake(makeDb(FRIEND));

    expect(failures).toEqual([]);
    expect(store.ensuredTags).toContain('塾202610_応募');
    expect(attachTagCalls(FUNNEL_APPLIED_TAG)).toBe(1);
    expect(store.milestones).toEqual([
      {
        lineAccountId: 'acc-1',
        cohort: '202610',
        stage: 'applied',
        subjectKey: 'friend-1',
        // 提出日時に遡って記録する
        reachedAt: '2026-07-29T00:00:00.000+09:00',
        mode: 'earlier-only',
      },
    ]);
  });

  test('重複判定が失敗したら failures に記録して retry で解消させるべき', async () => {
    store.applications.push(
      makeApplication({
        id: 'app-old',
        form_submission_id: 'sub-old',
        status: 'screening',
        submission_created_at: '2026-07-01T00:00:00.000+09:00',
      }),
    );
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');
    // 割り込みが続いて再構成が確定しない状態
    store.onBeforeApplyMarks = () => {
      store.applications.find((a) => a.id === 'app-old')!.rev = nextRev();
    };

    const { failures } = await intake(makeDb(FRIEND), { formSubmissionId: 'sub-new' });

    expect(failures.map((f) => f.step)).toEqual(
      expect.arrayContaining(['duplicate', 'funnel_tag', 'milestone']),
    );
    // 判定前の応募にタグ・初到達日を付けない
    expect(attachTagCalls(FUNNEL_APPLIED_TAG)).toBe(0);
    expect(store.milestones).toEqual([]);
  });

  test('正常な重複応募は failures に記録せず対象外として扱うべき', async () => {
    store.applications.push(
      makeApplication({
        id: 'app-old',
        form_submission_id: 'sub-old',
        status: 'confirmed',
        submission_created_at: '2026-07-01T00:00:00.000+09:00',
      }),
    );
    submissionTimes.set('sub-new', '2026-07-10T00:00:00.000+09:00');

    const { application, failures } = await intake(makeDb(FRIEND), {
      formSubmissionId: 'sub-new',
    });

    expect(application.duplicate_kind).toBe('new');
    // 記録すると正常な重複応募が解消不能な整合エラーとして恒久的に残る
    expect(failures).toEqual([]);
    expect(application.integrity_error).toBeNull();
    expect(attachTagCalls(FUNNEL_APPLIED_TAG)).toBe(0);
    expect(store.milestones).toEqual([]);
  });

  test('未紐づけ応募では付与も記録もしないべき', async () => {
    const { failures } = await intake(makeDb(null), { friendId: null, lineUserId: null });

    expect(failures.map((f) => f.step)).not.toContain('funnel_tag');
    expect(attachTagCalls(FUNNEL_APPLIED_TAG)).toBe(0);
    expect(store.milestones).toEqual([]);
  });
});
