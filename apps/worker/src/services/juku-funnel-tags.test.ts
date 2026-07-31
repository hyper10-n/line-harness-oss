import { describe, expect, test, beforeEach, vi } from 'vitest';
import type { JukuApplicationWithSubmission } from '@line-crm/db';

// 集客ファネルのタグ基盤 (実装要件定義書 §5)。
// SQL 自体の意味は packages/db 側 (実 SQLite) で検証しているので、ここでは
// 「どのタグを導出するか」「pending 台帳の分岐」「予算の効き方」を見る。

interface PendingRow {
  friend_id: string;
  tag_id: string;
  tag_preexisted: number;
  created_at: string;
}

interface SeminarFacts {
  line_account_id: string;
  friend_id: string;
  cohort: string;
  attended: number;
  not_attended: number;
  cancelled: number;
}

interface MilestoneRow {
  line_account_id: string;
  cohort: string;
  stage: string;
  subject_key: string;
  reached_at: string;
  reached_on: string;
}

const state = {
  pending: [] as PendingRow[],
  seminarFacts: [] as SeminarFacts[],
  applications: [] as JukuApplicationWithSubmission[],
  /** application_id → activity_log(kind='status') の detail.to */
  history: new Map<string, string[]>(),
  diagnosisFriends: [] as Array<{ line_account_id: string; friend_id: string }>,
  /** 入金済み導出 (決済 §8-3)。held は SQL 側で除外されるのでここには載せない */
  paidFriends: [] as Array<{ line_account_id: string; friend_id: string; cohort: string }>,
  appliedMilestones: [] as MilestoneRow[],
  /** `${friendId} ${tagId}` */
  friendTags: new Set<string>(),
  scenarios: [] as string[],
  enrollments: [] as Array<{ friendId: string; scenarioId: string }>,
  observed: [] as Array<{ entries: unknown[]; mode: string }>,
  rederived: [] as Array<{ accountId: string; targets: unknown[] }>,
  deletedPending: [] as string[],
};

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

const reconcileMock = vi.fn(async () => undefined);
// classifyJukuDuplicates は本物を使う (自己修復と intake が同じ規則であることが要件)
vi.mock('./juku-intake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./juku-intake.js')>();
  return {
    ...actual,
    reconcileDuplicates: (...args: unknown[]) => reconcileMock(...(args as [])),
  };
});

vi.mock('@line-crm/db', () => ({
  jstNow: () => '2026-08-10T12:00:00.000+09:00',
  toJstString: (date: Date) =>
    new Date(date.getTime() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00'),
  JUKU_SETTLED_STATUSES: [
    'accepted',
    'confirmed',
    'waitlisted',
    'rejected',
    'promoted',
    'withdrawn',
  ],
  ensureTagByName: async (_db: unknown, name: string) => `tag:${name}`,
  enrollFriendInScenario: async (_db: unknown, friendId: string, scenarioId: string) => {
    state.enrollments.push({ friendId, scenarioId });
    return null;
  },
  aggregateJukuSeminarTagFacts: async () => state.seminarFacts,
  listJukuApplicationsWithSubmissions: async () => state.applications,
  listJukuMilestones: async (_db: unknown, filter: { stage?: string }) =>
    filter.stage === 'applied' ? state.appliedMilestones : [],
  observeJukuMilestones: async (
    _db: unknown,
    _accountId: string,
    entries: unknown[],
    mode = 'earlier-only',
  ) => {
    state.observed.push({ entries, mode });
    return { statements: entries.length };
  },
  rederiveJukuMilestones: async (_db: unknown, accountId: string, targets: unknown[]) => {
    state.rederived.push({ accountId, targets });
    return { deleted: targets.length, written: 0, statements: targets.length * 2 };
  },
}));

const {
  attachFunnelTag,
  createJukuFunnelBudget,
  jukuTagName,
  reachedStageTagNames,
  runJukuFunnelTagSelfHeal,
  seminarTagNames,
} = await import('./juku-funnel-tags.js');

function makeDb(): D1Database {
  return {
    prepare(sql: string) {
      // bind なしの prepare().all() も D1 では成立するので両方受ける
      const withValues = (values: unknown[]) => ({
          first: async () => {
            if (sql.includes('SELECT 1 AS ok FROM friend_tags')) {
              return state.friendTags.has(`${values[0]} ${values[1]}`) ? { ok: 1 } : null;
            }
            if (sql.includes('FROM friend_scenarios')) {
              return (
                state.enrollments.find(
                  (e) => e.friendId === values[0] && e.scenarioId === values[1],
                ) ?? null
              );
            }
            return null;
          },
          run: async () => {
            if (sql.includes('INSERT OR IGNORE INTO juku_tag_effect_pending')) {
              const [friendId, tagId] = values as [string, string];
              const exists = state.pending.some(
                (p) => p.friend_id === friendId && p.tag_id === tagId,
              );
              if (exists) return { meta: { changes: 0 } };
              state.pending.push({
                friend_id: friendId,
                tag_id: tagId,
                // claim の EXISTS(friend_tags) を同文内で確定する挙動を写す
                tag_preexisted: state.friendTags.has(`${friendId} ${tagId}`) ? 1 : 0,
                created_at: values[4] as string,
              });
              return { meta: { changes: 1 } };
            }
            if (sql.includes('DELETE FROM juku_tag_effect_pending')) {
              state.deletedPending.push(`${values[0]} ${values[1]}`);
              state.pending = state.pending.filter(
                (p) => !(p.friend_id === values[0] && p.tag_id === values[1]),
              );
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 1 } };
          },
          all: async () => {
            if (sql.includes('FROM juku_tag_effect_pending')) {
              const cutoff = values[0] as string;
              return { results: state.pending.filter((p) => p.created_at <= cutoff) };
            }
            if (sql.includes('FROM juku_activity_log')) {
              const list = state.history.get(values[0] as string) ?? [];
              return { results: list.map((to) => ({ detail: JSON.stringify({ to }) })) };
            }
            if (sql.includes('FROM juku_diagnosis_results')) {
              return { results: state.diagnosisFriends };
            }
            if (sql.includes('FROM payments')) {
              return { results: state.paidFriends };
            }
            if (sql.includes('FROM friend_tags')) {
              const ids = new Set(values as string[]);
              const results: Array<{ friend_id: string; tag_id: string }> = [];
              for (const pair of state.friendTags) {
                const [friend_id, tag_id] = pair.split(' ');
                if (ids.has(tag_id)) results.push({ friend_id, tag_id });
              }
              return { results };
            }
            if (sql.includes('FROM scenarios')) {
              return { results: state.scenarios.map((id) => ({ id })) };
            }
            return { results: [] };
          },
        });

      return {
        bind: (...values: unknown[]) => withValues(values),
        ...withValues([]),
      } as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

function makeApp(
  overrides: Partial<JukuApplicationWithSubmission> = {},
): JukuApplicationWithSubmission {
  return {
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
    confirmation_status: 'pending',
    entitlement_revoked_at: null,
    entitlement_revoked_reason: null,
    created_at: '2026-08-01T00:00:00.000+09:00',
    updated_at: '2026-08-01T00:00:00.000+09:00',
    submission_created_at: '2026-08-01T09:00:00.000+09:00',
    ...overrides,
  };
}

/** 実際に attachTagAndFireSideEffects に渡された (friend, tag) の集合 */
function attachedTags(): string[] {
  return attachTagMock.mock.calls.map((call) => String(call[2]));
}

beforeEach(() => {
  state.pending = [];
  state.seminarFacts = [];
  state.applications = [];
  state.history = new Map();
  state.diagnosisFriends = [];
  state.paidFriends = [];
  state.appliedMilestones = [];
  state.friendTags = new Set();
  state.scenarios = [];
  state.enrollments = [];
  state.observed = [];
  state.rederived = [];
  state.deletedPending = [];
  attachTagMock.mockClear();
  attachTagMock.mockImplementation(async (...args: unknown[]) => {
    state.friendTags.add(`${args[1]} ${args[2]}`);
    return { added: true };
  });
  fireEventMock.mockClear();
  reconcileMock.mockClear();
});

describe('名前導出', () => {
  test('説明会・塾の 4 種 / 段タグを期コードから機械的に導くべき', () => {
    expect(seminarTagNames('202610')).toEqual({
      applied: '説明会202610_申込',
      attended: '説明会202610_参加',
      notAttended: '説明会202610_不参加',
      cancelled: '説明会202610_キャンセル',
    });
    expect(jukuTagName('202610', 'accepted')).toBe('塾202610_当選');
    expect(jukuTagName('202610', 'paid')).toBe('塾202610_入金済み');
  });

  test('到達集合に accepted が無い confirmed 直行では当選を導出しないべき', () => {
    expect(reachedStageTagNames('202610', ['confirmed'])).toEqual([
      '塾202610_応募',
      '塾202610_受講確定',
    ]);
    expect(reachedStageTagNames('202610', ['accepted', 'withdrawn'])).toEqual([
      '塾202610_応募',
      '塾202610_当選',
      '塾202610_辞退',
    ]);
  });
});

describe('attachFunnelTag — 完了保証 (契約 2)', () => {
  test('新規付与では pending を残さないべき', async () => {
    const db = makeDb();

    const result = await attachFunnelTag(db, 'friend-1', 'tag-1');

    expect(result.added).toBe(true);
    expect(state.pending).toEqual([]);
  });

  test('既存タグへの再付与は pending を静かに消すべき (契約 1)', async () => {
    const db = makeDb();
    state.friendTags.add('friend-1 tag-1');
    attachTagMock.mockImplementation(async () => ({ added: false }));

    await attachFunnelTag(db, 'friend-1', 'tag-1');

    // 残すと自己修復が refire して同一状態で tag_change が再発火する
    expect(state.pending).toEqual([]);
    expect(state.deletedPending).toContain('friend-1 tag-1');
  });

  test('以前からの pending が残っていれば消さずに自己修復へ委ねるべき', async () => {
    const db = makeDb();
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 0,
      created_at: '2026-08-01T00:00:00.000+09:00',
    });
    state.friendTags.add('friend-1 tag-1');
    attachTagMock.mockImplementation(async () => ({ added: false }));

    await attachFunnelTag(db, 'friend-1', 'tag-1');

    expect(state.pending).toHaveLength(1);
  });

  test('事前 claim モードでも batch 由来の existedBefore で同じ結果になるべき', async () => {
    const db = makeDb();
    state.friendTags.add('friend-1 tag-1');
    // 遷移バッチが pending を作った (changes=1 → existedBefore=false)
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 1,
      created_at: '2026-08-10T11:59:00.000+09:00',
    });
    attachTagMock.mockImplementation(async () => ({ added: false }));

    await attachFunnelTag(db, 'friend-1', 'tag-1', { claimed: { existedBefore: false } });

    expect(state.pending).toEqual([]);
  });
});

describe('runJukuFunnelTagSelfHeal — stale pending の回収', () => {
  const STALE = '2026-08-10T11:00:00.000+09:00';
  const FRESH = '2026-08-10T11:59:00.000+09:00';

  test('タグ INSERT 前に落ちた意図は付与まで完遂すべき', async () => {
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 0,
      created_at: STALE,
    });

    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      now: new Date('2026-08-10T12:00:00.000+09:00'),
    });

    expect(result.pendingCompleted).toBe(1);
    expect(fireEventMock).not.toHaveBeenCalled();
    expect(state.pending).toEqual([]);
  });

  test('tag_preexisted=0 でタグが既にあるなら副作用だけ補償すべき', async () => {
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 0,
      created_at: STALE,
    });
    state.friendTags.add('friend-1 tag-1');
    state.scenarios = ['scenario-1'];
    attachTagMock.mockImplementation(async () => ({ added: false }));

    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      now: new Date('2026-08-10T12:00:00.000+09:00'),
    });

    expect(result.pendingRefired).toBe(1);
    expect(fireEventMock).toHaveBeenCalledTimes(1);
    // シナリオ登録前クラッシュもここで回収する
    expect(state.enrollments).toEqual([{ friendId: 'friend-1', scenarioId: 'scenario-1' }]);
    expect(state.pending).toEqual([]);
  });

  test('tag_preexisted=1 の残骸は refire せず消すべき (契約 1)', async () => {
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 1,
      created_at: STALE,
    });
    state.friendTags.add('friend-1 tag-1');
    attachTagMock.mockImplementation(async () => ({ added: false }));

    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      now: new Date('2026-08-10T12:00:00.000+09:00'),
    });

    expect(result.pendingDiscarded).toBe(1);
    expect(fireEventMock).not.toHaveBeenCalled();
    expect(state.pending).toEqual([]);
  });

  test('処理中かもしれない新しい pending には触らないべき', async () => {
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-1',
      tag_preexisted: 0,
      created_at: FRESH,
    });

    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      now: new Date('2026-08-10T12:00:00.000+09:00'),
    });

    expect(result.pendingCompleted).toBe(0);
    expect(state.pending).toHaveLength(1);
  });
});

describe('runJukuFunnelTagSelfHeal — タグの再導出', () => {
  test('説明会の申込・参加・不参加・キャンセルを人 × 期で付けるべき', async () => {
    state.seminarFacts = [
      {
        line_account_id: 'acc-1',
        friend_id: 'friend-1',
        cohort: '202610',
        attended: 1,
        not_attended: 1,
        cancelled: 1,
      },
    ];

    await runJukuFunnelTagSelfHeal(makeDb());

    // 参加と不参加・キャンセルの併存は経験の記録として正常 (Phase 1 §5-2 規則 3)
    expect(attachedTags()).toEqual([
      'tag:説明会202610_申込',
      'tag:説明会202610_参加',
      'tag:説明会202610_不参加',
      'tag:説明会202610_キャンセル',
    ]);
  });

  test('activity log の履歴から当選 → 辞退済み応募の `_当選` を復元すべき', async () => {
    state.applications = [makeApp({ status: 'withdrawn' })];
    state.history.set('app-1', ['accepted', 'withdrawn']);

    await runJukuFunnelTagSelfHeal(makeDb());

    // 付与順は契約ではないので集合として見る
    expect(attachedTags().sort()).toEqual(
      ['tag:塾202610_応募', 'tag:塾202610_当選', 'tag:塾202610_辞退'].sort(),
    );
  });

  test('confirmed 直行では `_当選` を導出しないべき', async () => {
    state.applications = [makeApp({ status: 'confirmed' })];
    state.history.set('app-1', ['confirmed']);

    await runJukuFunnelTagSelfHeal(makeDb());

    expect(attachedTags()).not.toContain('tag:塾202610_当選');
    expect(attachedTags()).toContain('tag:塾202610_受講確定');
  });

  test('activity log に履歴が無い応募 (手 SQL 相当) の過去段は復元されないべき', async () => {
    // v1 実装以前に手 SQL で遷移した応募など、activity log に経験が無い場合は
    // 復元不能な限界として許容する (Phase 1 §5-2)。history を設定しないことで再現する
    state.applications = [makeApp({ status: 'withdrawn' })];

    await runJukuFunnelTagSelfHeal(makeDb());

    expect(attachedTags()).not.toContain('tag:塾202610_当選');
    expect(attachedTags().sort()).toEqual(
      ['tag:塾202610_応募', 'tag:塾202610_辞退'].sort(),
    );
  });

  test('入金済みの応募には 塾<期>_入金済み を付けるべき (決済 §8-3 手順 4.5)', async () => {
    state.paidFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1', cohort: '202610' }];

    await runJukuFunnelTagSelfHeal(makeDb());

    expect(attachedTags()).toEqual(['tag:塾202610_入金済み']);
  });

  test('入金済み導出は共有予算を消費すべき', async () => {
    state.paidFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1', cohort: '202610' }];

    const withPaid = await runJukuFunnelTagSelfHeal(makeDb());
    state.paidFriends = [];
    state.friendTags = new Set();
    const withoutPaid = await runJukuFunnelTagSelfHeal(makeDb());

    expect(withPaid.attached).toBe(1);
    expect(withoutPaid.attached).toBe(0);
  });

  test('紐づけ済み診断結果には 診断_受診済み を付けるべき', async () => {
    state.diagnosisFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1' }];

    await runJukuFunnelTagSelfHeal(makeDb());

    expect(attachedTags()).toEqual(['tag:診断_受診済み']);
  });

  test('手動削除後の再付与: 機械導出タグを消しても次回で復元されるべき (剥奪しない設計 — Phase 1 §5-2)', async () => {
    state.diagnosisFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1' }];

    const first = await runJukuFunnelTagSelfHeal(makeDb());
    expect(first.attached).toBe(1);
    expect(state.friendTags.has('friend-1 tag:診断_受診済み')).toBe(true);

    // 手動削除 (画面や直接 DB 操作で friend_tags から消された想定)。導出元
    // (juku_diagnosis_results) は変わっていないので、次回は不足分として再導出される
    state.friendTags.delete('friend-1 tag:診断_受診済み');

    const second = await runJukuFunnelTagSelfHeal(makeDb());

    expect(second.attached).toBe(1);
    expect(state.friendTags.has('friend-1 tag:診断_受診済み')).toBe(true);
  });

  test('既にタグが付いていれば付与は 0 件であるべき (冪等)', async () => {
    state.diagnosisFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1' }];
    state.friendTags.add('friend-1 tag:診断_受診済み');

    const result = await runJukuFunnelTagSelfHeal(makeDb());

    expect(result.attached).toBe(0);
    expect(attachTagMock).not.toHaveBeenCalled();
  });

  test('説明会が未設定でも応募・診断の修復と pending 回収は動くべき', async () => {
    state.seminarFacts = [];
    state.applications = [makeApp()];
    state.diagnosisFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1' }];
    state.pending.push({
      friend_id: 'friend-1',
      tag_id: 'tag-x',
      tag_preexisted: 0,
      created_at: '2026-08-10T11:00:00.000+09:00',
    });

    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      now: new Date('2026-08-10T12:00:00.000+09:00'),
    });

    expect(result.pendingCompleted).toBe(1);
    expect(attachedTags()).toContain('tag:塾202610_応募');
    expect(attachedTags()).toContain('tag:診断_受診済み');
  });
});

describe('runJukuFunnelTagSelfHeal — 未分類応募の扱い', () => {
  test('計算分類で重複になる応募にはタグを付けず保存値を修復すべき', async () => {
    // reconcile 前にクラッシュした 2 件目 (保存値は未分類 = NULL)
    state.applications = [
      makeApp({
        id: 'app-old',
        form_submission_id: 'sub-old',
        status: 'confirmed',
        submission_created_at: '2026-08-01T09:00:00.000+09:00',
      }),
      makeApp({
        id: 'app-new',
        form_submission_id: 'sub-new',
        submission_created_at: '2026-08-05T09:00:00.000+09:00',
      }),
    ];
    state.history.set('app-old', ['confirmed']);

    const result = await runJukuFunnelTagSelfHeal(makeDb());

    // 正本は確定系の app-old。app-new は「重複(新)」なので段タグを付けない
    expect(attachedTags()).toEqual([
      'tag:塾202610_応募',
      'tag:塾202610_受講確定',
    ]);
    // 保存値も直す (KPI・選考ボード・通知が恒久的に誤有効扱いしないため)
    expect(result.reconciled).toBe(1);
    expect(reconcileMock).toHaveBeenCalledTimes(1);
  });

  test('保存値と計算分類が一致していれば reconcile を起動しないべき', async () => {
    state.applications = [
      makeApp({
        id: 'app-old',
        form_submission_id: 'sub-old',
        status: 'confirmed',
        submission_created_at: '2026-08-01T09:00:00.000+09:00',
      }),
      makeApp({
        id: 'app-new',
        form_submission_id: 'sub-new',
        submission_created_at: '2026-08-05T09:00:00.000+09:00',
        duplicate_kind: 'new',
        duplicate_of: 'app-old',
      }),
    ];

    const result = await runJukuFunnelTagSelfHeal(makeDb());

    expect(result.reconciled).toBe(0);
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test('手動解除済みの応募は有効として扱うべき', async () => {
    state.applications = [
      makeApp({
        id: 'app-old',
        form_submission_id: 'sub-old',
        status: 'confirmed',
        submission_created_at: '2026-08-01T09:00:00.000+09:00',
      }),
      makeApp({
        id: 'app-cleared',
        form_submission_id: 'sub-new',
        submission_created_at: '2026-08-05T09:00:00.000+09:00',
        duplicate_cleared: 1,
      }),
    ];

    const result = await runJukuFunnelTagSelfHeal(makeDb());

    expect(result.reconciled).toBe(0);
    expect(attachedTags()).toContain('tag:塾202610_応募');
  });
});

describe('runJukuFunnelTagSelfHeal — applied milestone の全量調整', () => {
  test('有効応募の最早提出日時を INSERT 専用で観測すべき', async () => {
    state.applications = [
      makeApp({
        id: 'app-r2',
        form_submission_id: 'sub-r2',
        round: 2,
        submission_created_at: '2026-08-05T09:00:00.000+09:00',
      }),
      makeApp({
        id: 'app-r1',
        form_submission_id: 'sub-r1',
        round: 1,
        submission_created_at: '2026-08-01T09:00:00.000+09:00',
      }),
    ];

    await runJukuFunnelTagSelfHeal(makeDb());

    // 応募単位で逐次 observe すると、後日の応募が先に来たときに初到達日を誤る
    expect(state.observed).toEqual([
      {
        mode: 'insert-only',
        entries: [
          {
            cohort: '202610',
            stage: 'applied',
            subjectKey: 'friend-1',
            reachedAt: '2026-08-01T09:00:00.000+09:00',
          },
        ],
      },
    ]);
  });

  test('提出日時集合に無い reached_at は再導出対象にすべき', async () => {
    state.applications = [makeApp()];
    state.appliedMilestones = [
      {
        line_account_id: 'acc-1',
        cohort: '202610',
        stage: 'applied',
        subject_key: 'friend-1',
        // 解除済み応募由来 (現在紐づく応募の提出日時に無い)
        reached_at: '2026-07-20T09:00:00.000+09:00',
        reached_on: '2026-07-20',
      },
    ];

    await runJukuFunnelTagSelfHeal(makeDb());

    expect(state.rederived).toEqual([
      {
        accountId: 'acc-1',
        targets: [{ cohort: '202610', stage: 'applied', subjectKey: 'friend-1' }],
      },
    ]);
  });

  test('現在の応募に帰属する reached_at は動かさないべき', async () => {
    state.applications = [
      makeApp({ duplicate_kind: 'new', duplicate_of: 'app-other' }),
    ];
    state.appliedMilestones = [
      {
        line_account_id: 'acc-1',
        cohort: '202610',
        stage: 'applied',
        subject_key: 'friend-1',
        reached_at: '2026-08-01T09:00:00.000+09:00',
        reached_on: '2026-08-01',
      },
    ];

    await runJukuFunnelTagSelfHeal(makeDb());

    // 正本再選定 (重複マークの付け替え) では初到達日は動かない
    expect(state.rederived).toEqual([]);
  });

  test('紐づけが完全に外れた milestone は再導出で削除対象になるべき', async () => {
    state.applications = [];
    state.appliedMilestones = [
      {
        line_account_id: 'acc-1',
        cohort: '202610',
        stage: 'applied',
        subject_key: 'friend-gone',
        reached_at: '2026-08-01T09:00:00.000+09:00',
        reached_on: '2026-08-01',
      },
    ];

    const result = await runJukuFunnelTagSelfHeal(makeDb());

    expect(result.milestonesRederived).toBe(1);
  });
});

describe('runJukuFunnelTagSelfHeal — 共有予算', () => {
  test('残余が小さいと付与を打ち切って次回へ持ち越すべき', async () => {
    state.seminarFacts = Array.from({ length: 6 }, (_, i) => ({
      line_account_id: 'acc-1',
      friend_id: `friend-${i}`,
      cohort: '202610',
      attended: 0,
      not_attended: 0,
      cancelled: 0,
    }));
    // 6 人分を付け切れない幅。打ち切りは silent cap にせず件数で返す
    const budget = createJukuFunnelBudget(20);

    const result = await runJukuFunnelTagSelfHeal(makeDb(), { budget });

    expect(result.attached).toBeGreaterThan(0);
    expect(result.attached).toBeLessThan(6);
    expect(result.attached + result.deferred).toBe(6);
    // 1 件分 (ATTACH_STATEMENT_COST=7 文) を切ったところで止まる
    expect(budget.remaining).toBeLessThan(7);
  });

  test('予算切れで見送った走査は件数で返すべき (silent cap にしない)', async () => {
    state.applications = Array.from({ length: 4 }, (_, i) =>
      makeApp({
        id: `app-${i}`,
        form_submission_id: `sub-${i}`,
        friend_id: `friend-${i}`,
        submission_created_at: `2026-08-0${i + 1}T09:00:00.000+09:00`,
      }),
    );
    // pending 走査 + 説明会 + 応募スキャンでほぼ使い切る幅
    const result = await runJukuFunnelTagSelfHeal(makeDb(), {
      budget: createJukuFunnelBudget(7),
    });

    expect(result.deferredScans).toBeGreaterThan(0);
    expect(result.attached).toBe(0);
  });

  test('予算は invocation ごとに独立であるべき', async () => {
    state.diagnosisFriends = [{ line_account_id: 'acc-1', friend_id: 'friend-1' }];

    const first = await runJukuFunnelTagSelfHeal(makeDb(), {
      budget: createJukuFunnelBudget(50),
    });
    state.friendTags.clear();
    const second = await runJukuFunnelTagSelfHeal(makeDb(), {
      budget: createJukuFunnelBudget(50),
    });

    expect(first.attached).toBe(1);
    expect(second.attached).toBe(1);
  });
});
