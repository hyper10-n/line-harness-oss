import { describe, expect, test, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

// 友だち一覧の複合タグ絞り込み (実装要件定義書 §9)。
// ダッシュボードの段クリック導線が `?tagIdsAll=` / `?tagIdsNone=` で開く。
//
// 見るのは条件の組み立て: EXISTS / NOT EXISTS が id ごとに AND で足され、
// **件数クエリと一覧クエリの両方に同じ条件が乗る** (片方だけだと total と
// ページングだけが嘘になる) こと。既存の単一 `tagId` は不変。

const state = {
  queries: [] as Array<{ sql: string; binds: unknown[] }>,
  total: 3,
};

vi.mock('@line-crm/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@line-crm/db')>();
  return {
    ...actual,
    getFriendTags: vi.fn(async () => []),
  };
});

const { friends } = await import('./friends.js');

const dbStub = {
  prepare: (sql: string) => {
    // 記録は実行時に行う (prepare 時に積むと bind 前の空バインドまで混ざる)
    const bound = (binds: unknown[]) => {
      const record = () => state.queries.push({ sql, binds });
      return {
        first: async () => {
          record();
          return { count: state.total };
        },
        all: async () => {
          record();
          return { results: [] };
        },
        run: async () => {
          record();
          return { meta: { changes: 1 } };
        },
      };
    };
    // 絞り込みが無いとき、ルートは bind を挟まず first()/all() を呼ぶ (実 D1 と同じ)
    return { ...bound([]), bind: (...binds: unknown[]) => bound(binds) };
  },
} as unknown as D1Database;

const env = { DB: dbStub, API_KEY: 'env-key' } as Env['Bindings'];

async function get(query: string): Promise<Response> {
  const app = new Hono<Env>();
  app.route('/', friends);
  return app.request(`/api/friends${query}`, {}, env);
}

/** 件数クエリ (COUNT) と一覧クエリ (SELECT ... LIMIT) の 2 本を取り出す */
function issued(): { count: { sql: string; binds: unknown[] }; list: { sql: string; binds: unknown[] } } {
  const count = state.queries.find((q) => q.sql.includes('COUNT(*)'))!;
  const list = state.queries.find((q) => q.sql.includes('LIMIT'))!;
  return { count, list };
}

const occurrences = (sql: string, pattern: RegExp): number => sql.match(pattern)?.length ?? 0;

beforeEach(() => {
  state.queries = [];
  state.total = 3;
});

describe('tagIdsAll / tagIdsNone', () => {
  test('含むタグは EXISTS の AND、含まないタグは NOT EXISTS で足されるべき', async () => {
    const res = await get('?tagIdsAll=tag-a,tag-b&tagIdsNone=tag-c');
    const { count, list } = issued();

    expect(res.status).toBe(200);
    // NOT EXISTS も EXISTS を含む文字列なので、否定側を除いて数える
    expect(occurrences(count.sql, /(?<!NOT )EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(2);
    expect(occurrences(count.sql, /NOT EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(1);
    expect(count.binds).toEqual(['tag-a', 'tag-b', 'tag-c']);
    // 一覧クエリにも同じ条件が乗る (total とページングが一覧と食い違わない)
    expect(occurrences(list.sql, /(?<!NOT )EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(2);
    expect(occurrences(list.sql, /NOT EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(1);
    expect(list.binds.slice(0, 3)).toEqual(['tag-a', 'tag-b', 'tag-c']);
  });

  test('検索と併用しても条件とバインドの順序が崩れないべき', async () => {
    await get('?search=%E5%B1%B1%E7%94%B0&tagIdsAll=tag-a&tagIdsNone=tag-c');
    const { list } = issued();

    // 検索モードの一覧クエリは match_score の 4 バインドが先頭に来る
    expect(list.binds.slice(0, 4)).toEqual(['山田', '山田%', '% 山田%', '%　山田%']);
    expect(list.binds.slice(4, 7)).toEqual(['tag-a', 'tag-c', '%山田%']);
  });

  test('lineAccountId との併用でも両方の条件が効くべき', async () => {
    await get('?lineAccountId=acc-1&tagIdsAll=tag-a');
    const { count } = issued();

    expect(count.sql).toContain('f.line_account_id = ?');
    expect(count.binds).toEqual(['tag-a', 'acc-1']);
  });

  test('metadata フィルタと併用してもバインド順が崩れないべき', async () => {
    await get('?tagIdsAll=tag-a&tagIdsNone=tag-c&metadata.plan=pro');
    const { count } = issued();

    expect(count.sql).toContain("json_extract(f.metadata, '$.' || ?) = ?");
    // conditions の組み立て順 = tagId → tagIdsAll → tagIdsNone → account → search → metadata
    expect(count.binds).toEqual(['tag-a', 'tag-c', 'plan', 'pro']);
  });

  test('未対応フィルタと併用しても両方の条件が効くべき', async () => {
    await get('?handled=unhandled&tagIdsAll=tag-a');
    const { count } = issued();

    expect(count.sql).toContain("= 'unread'");
    expect(count.sql).toContain('EXISTS (SELECT 1 FROM friend_tags');
    expect(count.binds).toEqual(['tag-a']);
  });

  test('metadata フィルタが 21 件以上なら 400 でクエリを発行しないべき', async () => {
    // bind 予算 (D1 は 1 クエリ 100 まで) を超える前に弾く。metadata は 1 件 2 bind
    const query = Array.from({ length: 21 }, (_, i) => `metadata.k${i}=v`).join('&');

    const res = await get(`?${query}`);

    expect(res.status).toBe(400);
    expect(state.queries).toHaveLength(0);
  });

  test('metadata フィルタ 20 件は通るべき', async () => {
    const query = Array.from({ length: 20 }, (_, i) => `metadata.k${i}=v`).join('&');

    expect((await get(`?${query}`)).status).toBe(200);
  });

  test('空要素と重複は落として数えるべき', async () => {
    await get('?tagIdsAll=tag-a,,tag-a,tag-b&tagIdsNone=');
    const { count } = issued();

    expect(count.binds).toEqual(['tag-a', 'tag-b']);
    expect(occurrences(count.sql, /NOT EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(0);
  });

  test('11 件以上の指定は 400 で、クエリを発行しないべき', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `tag-${i}`).join(',');

    const res = await get(`?tagIdsAll=${ids}`);

    expect(res.status).toBe(400);
    expect(state.queries).toHaveLength(0);
  });

  test('含まない側も 11 件以上で 400 になるべき', async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `tag-${i}`).join(',');

    expect((await get(`?tagIdsNone=${ids}`)).status).toBe(400);
  });

  test('境界の 10 件は通るべき', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `tag-${i}`).join(',');

    expect((await get(`?tagIdsAll=${ids}`)).status).toBe(200);
  });
});

describe('既存の絞り込みの回帰', () => {
  test('単一 tagId は従来どおり EXISTS 1 本で絞るべき', async () => {
    await get('?tagId=tag-x');
    const { count } = issued();

    expect(occurrences(count.sql, /(?<!NOT )EXISTS \(SELECT 1 FROM friend_tags/g)).toBe(1);
    expect(count.binds).toEqual(['tag-x']);
  });

  test('tagId と複合条件は併用できるべき', async () => {
    await get('?tagId=tag-x&tagIdsAll=tag-a&tagIdsNone=tag-c');
    const { count } = issued();

    expect(count.binds).toEqual(['tag-x', 'tag-a', 'tag-c']);
  });

  test('絞り込み無しでは WHERE を付けないべき', async () => {
    await get('');
    const { count } = issued();

    expect(count.sql).not.toContain('WHERE');
    expect(count.binds).toEqual([]);
  });
});
