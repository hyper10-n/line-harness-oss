import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  aggregateJukuSeminarTagFacts,
  clearJukuSeminarIntegrityError,
  listJukuSeminarRegistrations,
  resolveJukuSeminarFriends,
  saveJukuSeminarSyncConfig,
  setJukuSeminarIntegrityError,
  updateJukuSeminarCohorts,
  upsertJukuSeminarRegistrations,
  type JukuSeminarUpsertRow,
} from '../src/juku-seminar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(PKG_ROOT, 'migrations');

const BENIGN = /duplicate column name|already exists/i;

function execSafe(db: Database.Database, sql: string): void {
  for (const stmt of sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!BENIGN.test(msg)) throw err;
    }
  }
}

/**
 * batch の直前に割り込める hook 付き。read 値 CAS の競合を再現する。
 * `queries` は opt-in (テストが配列をセットした間だけ記録する) — SELECT の
 * IN チャンク上限や、SELECT〜UPDATE 間の割り込みを検証するのに使う
 */
interface Hooks {
  onBeforeBatch: (() => void) | null;
  queries: Array<{ query: string; params: unknown[] }> | null;
}

function asD1(sqlite: Database.Database, hooks: Hooks): D1Database {
  const bound = (query: string, params: unknown[]) => {
    hooks.queries?.push({ query, params });
    const exec = () => {
      const info = sqlite.prepare(query).run(...params);
      return { results: [], success: true, meta: { changes: info.changes } };
    };
    return {
      exec,
      async run() {
        return exec();
      },
      async first<T>() {
        return (sqlite.prepare(query).get(...params) as T) ?? null;
      },
      async all<T>() {
        return { results: sqlite.prepare(query).all(...params) as T[], success: true, meta: {} };
      },
    };
  };

  return {
    prepare(query: string) {
      return { bind: (...params: unknown[]) => bound(query, params) };
    },
    async batch(statements: Array<{ exec: () => unknown }>) {
      const interfere = hooks.onBeforeBatch;
      if (interfere) {
        hooks.onBeforeBatch = null;
        interfere();
      }
      const tx = sqlite.transaction((list: Array<{ exec: () => unknown }>) =>
        list.map((st) => st.exec()),
      );
      return tx(statements);
    },
  } as unknown as D1Database;
}

let sqlite: Database.Database;
let db: D1Database;
let hooks: Hooks;

const CONFIG_VALUE = JSON.stringify({
  cohorts: [
    { cohort: '202610', from: '2026-08-01T00:00:00.000+09:00', to: '2026-12-01T00:00:00.000+09:00' },
  ],
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  execSafe(sqlite, readFileSync(join(PKG_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    execSafe(sqlite, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-1', 'ch-1', 'OA', 'token', 'secret');
    INSERT INTO line_accounts (id, channel_id, name, channel_access_token, channel_secret)
      VALUES ('acc-2', 'ch-2', 'OA2', 'token', 'secret');
    INSERT INTO friends (id, line_user_id, metadata, line_account_id)
      VALUES ('friend-1', 'U1', '{}', 'acc-1');
    INSERT INTO friends (id, line_user_id, metadata, line_account_id)
      VALUES ('friend-other-oa', 'U9', '{}', 'acc-2');
  `);
  sqlite
    .prepare(
      `INSERT INTO account_settings (id, line_account_id, key, value)
       VALUES ('s1', 'acc-1', 'juku_seminar_sync_config', ?)`,
    )
    .run(CONFIG_VALUE);
  hooks = { onBeforeBatch: null, queries: null };
  db = asD1(sqlite, hooks);
});

function row(overrides: Partial<JukuSeminarUpsertRow> = {}): JukuSeminarUpsertRow {
  return {
    externalId: 'ext-1',
    lineUserId: 'U1',
    cohort: '202610',
    sessionId: 'sess-1',
    sessionDate: '2026-09-01',
    sessionStartAt: '2026-09-01T10:00:00.000+09:00',
    status: 'registered',
    attendedAt: null,
    registeredAt: '2026-08-05T10:00:00.000+09:00',
    deletedAt: null,
    sourceUpdatedAt: '2026-08-05T10:00:00.000+09:00',
    ...overrides,
  };
}

function stored(externalId = 'ext-1') {
  return sqlite
    .prepare(`SELECT * FROM juku_seminar_registrations WHERE external_id = ?`)
    .get(externalId) as {
    status: string;
    attended_at: string | null;
    line_user_id: string;
    friend_id: string | null;
    cohort: string | null;
    source_updated_at: string;
    synced_at: string;
    integrity_error: string | null;
  };
}

const REGRESSION = {
  type: 'attended_regression',
  detail: { previousAttendedAt: '2026-09-01T10:30:00.000+09:00' },
  detectedAt: '2026-08-10T00:00:00.000+09:00',
};
const ID_CHANGED = {
  type: 'line_user_id_changed',
  detail: { previousLineUserId: 'U1', lineUserId: 'U2' },
  detectedAt: '2026-08-10T00:00:00.000+09:00',
};

describe('upsertJukuSeminarRegistrations — 挿入と単調性', () => {
  test('新規行は cohort と synced_at 込みで挿入されるべき', async () => {
    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [row()], {
      syncedAt: '2026-08-06T00:00:00.000+09:00',
    });

    expect(result.created).toBe(1);
    expect(stored().cohort).toBe('202610');
    expect(stored().synced_at).toBe('2026-08-06T00:00:00.000+09:00');
  });

  test('保存済みより古い入力は棄却され内容が変わらないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', status: 'cancelled' }),
    ]);

    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ sourceUpdatedAt: '2026-08-05T00:00:00.000+09:00', status: 'registered' }),
    ]);

    expect(result.rejected).toBe(1);
    expect(result.updated).toBe(0);
    expect(stored().status).toBe('cancelled');
  });

  test('単調性で負けた入力からは integrity を検知しないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({
        sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00',
        attendedAt: '2026-09-01T10:30:00.000+09:00',
        status: 'attended',
      }),
    ]);

    await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-05T00:00:00.000+09:00', attendedAt: null })],
      { deriveEvents: () => [REGRESSION] },
    );

    expect(stored().integrity_error).toBeNull();
    expect(stored().attended_at).toBe('2026-09-01T10:30:00.000+09:00');
  });

  test('内容が同一でも watermark は前進すべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);

    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ sourceUpdatedAt: '2026-08-09T00:00:00.000+09:00' }),
    ]);

    // 古いままにすると、後着した中間時刻の payload が CAS を通って最新を上書きする
    expect(result.watermarkOnly).toBe(1);
    expect(stored().source_updated_at).toBe('2026-08-09T00:00:00.000+09:00');
  });

  test('完全同一 (watermark も同値) の行は書き込まないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);

    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);

    expect(result).toMatchObject({ created: 0, updated: 0, watermarkOnly: 0, rejected: 1 });
  });

  test('50 件を超える入力でも IN チャンクをまたいで全件処理すべき', async () => {
    const rows = Array.from({ length: 120 }, (_, i) =>
      row({ externalId: `ext-${i}`, lineUserId: `U${i}` }),
    );
    const created = await upsertJukuSeminarRegistrations(db, 'acc-1', rows);
    expect(created.created).toBe(120);

    const advanced = await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      rows.map((r) => ({ ...r, sourceUpdatedAt: '2026-08-09T00:00:00.000+09:00' })),
    );

    expect(advanced.watermarkOnly).toBe(120);
    expect(advanced.unresolved).toEqual([]);
  });

  test('既存行の再読込は 50 件区切りの IN で行うべき (D1 の 100 bind 上限)', async () => {
    const rows = Array.from({ length: 120 }, (_, i) =>
      row({ externalId: `ext-${i}`, lineUserId: `U${i}` }),
    );
    await upsertJukuSeminarRegistrations(db, 'acc-1', rows);

    hooks.queries = [];
    await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      rows.map((r) => ({ ...r, sourceUpdatedAt: '2026-08-09T00:00:00.000+09:00' })),
    );

    const selects = hooks.queries.filter((q) => /external_id IN/.test(q.query));
    // 120 件 = 50 + 50 + 20 の 3 チャンク。100 個/IN (101 bind) だと D1 で失敗する
    expect(selects).toHaveLength(3);
    for (const select of selects) {
      // line_account_id 1 個 + external_id ≤50 個 = ≤51 bind
      expect(select.params.length).toBeLessThanOrEqual(51);
    }
  });
});

describe('saveJukuSeminarSyncConfig — 1 取り込み元 = 1 OA の原子性', () => {
  function configOf(accountId: string): string | undefined {
    return (
      sqlite
        .prepare(
          `SELECT value FROM account_settings
            WHERE line_account_id = ? AND key = 'juku_seminar_sync_config'`,
        )
        .get(accountId) as { value: string } | undefined
    )?.value;
  }

  test('同一 OA の更新は常に通り、値が置き換わるべき', async () => {
    const next = JSON.stringify({ cohorts: [] });

    const result = await saveJukuSeminarSyncConfig(db, { lineAccountId: 'acc-1', value: next });

    expect(result.applied).toBe(true);
    expect(configOf('acc-1')).toBe(next);
  });

  test('未設定の OA へ新規保存できるべき', async () => {
    sqlite.prepare(`DELETE FROM account_settings WHERE key = 'juku_seminar_sync_config'`).run();

    const result = await saveJukuSeminarSyncConfig(db, {
      lineAccountId: 'acc-2',
      value: CONFIG_VALUE,
    });

    expect(result.applied).toBe(true);
    expect(configOf('acc-2')).toBe(CONFIG_VALUE);
  });

  test('別 OA が設定を持っていれば 0 行になるべき', async () => {
    // acc-1 が持っている状態 (beforeEach の fixture) で acc-2 に保存を試みる
    const result = await saveJukuSeminarSyncConfig(db, {
      lineAccountId: 'acc-2',
      value: CONFIG_VALUE,
    });

    // SELECT → 保存の 2 手だと並行 PUT が両方成功し得る
    expect(result.applied).toBe(false);
    expect(configOf('acc-2')).toBeUndefined();
    expect(configOf('acc-1')).toBe(CONFIG_VALUE);
  });

  test('他 OA の別キーは保存を妨げないべき', async () => {
    sqlite.prepare(`DELETE FROM account_settings WHERE key = 'juku_seminar_sync_config'`).run();
    sqlite
      .prepare(
        `INSERT INTO account_settings (id, line_account_id, key, value)
         VALUES ('s9', 'acc-2', 'juku_diagnosis_sync_status', '{}')`,
      )
      .run();

    const result = await saveJukuSeminarSyncConfig(db, {
      lineAccountId: 'acc-1',
      value: CONFIG_VALUE,
    });

    expect(result.applied).toBe(true);
  });
});

describe('upsertJukuSeminarRegistrations — config ガード付き INSERT (§14-2 Z-1)', () => {
  const guard = { lineAccountId: 'acc-1', expectedConfigValue: CONFIG_VALUE };

  function bumpWatermark(value: string): void {
    sqlite
      .prepare(`UPDATE juku_seminar_registrations SET source_updated_at = ? WHERE external_id = ?`)
      .run(value, 'ext-1');
  }

  test('config が一致していれば新規行を挿入すべき', async () => {
    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [row()], {
      configGuard: guard,
    });

    expect(result.created).toBe(1);
    expect(stored().cohort).toBe('202610');
  });

  test('config が差し替わっていたら挿入せず次 tick に譲るべき', async () => {
    sqlite
      .prepare(`UPDATE account_settings SET value = ? WHERE key = 'juku_seminar_sync_config'`)
      .run(JSON.stringify({ cohorts: [] }));

    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [row()], {
      configGuard: guard,
    });

    // 旧 config を握った実行が新規行を旧 cohort で挿入しない (要件 C の収束を壊さない)
    expect(result.created).toBe(0);
    expect(result.unresolved).toEqual(['ext-1']);
    // 原因を区別して返す — 呼び出し側は「取りこぼし (同期失敗)」ではなく
    // 「次 tick への繰り延べ」として扱う (§14-2 Z-1)
    expect(result.configChanged).toBe(true);
    expect(stored()).toBeUndefined();
  });

  test('行 CAS の枯渇では configChanged を立てないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    // SELECT のあと毎回 source_updated_at を進めて CAS を落とし続ける
    hooks.onBeforeBatch = () => {
      hooks.onBeforeBatch = () => {
        hooks.onBeforeBatch = () => {
          hooks.onBeforeBatch = () => {
            bumpWatermark('2026-08-20T00:00:00.000+09:00');
          };
          bumpWatermark('2026-08-19T00:00:00.000+09:00');
        };
        bumpWatermark('2026-08-18T00:00:00.000+09:00');
      };
      bumpWatermark('2026-08-17T00:00:00.000+09:00');
    };

    const result = await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-30T00:00:00.000+09:00', status: 'cancelled' })],
      { configGuard: guard },
    );

    // 取りこぼしなので呼び出し側は同期失敗として扱う (checkpoint を進めない)
    expect(result.unresolved).toEqual(['ext-1']);
    expect(result.configChanged).toBe(false);
  });

  test('文数は逐次 (onStatements) で報告されるべき', async () => {
    const reported: number[] = [];

    const result = await upsertJukuSeminarRegistrations(db, 'acc-1', [row()], {
      configGuard: guard,
      onStatements: (statements) => reported.push(statements),
    });

    // 合計を最後に返すだけだと、再試行込みで数千文を予算を見ないまま走り切る
    expect(reported.length).toBeGreaterThan(1);
    expect(reported.reduce((sum, n) => sum + n, 0)).toBe(result.statements);
  });

  test('config の差し替えを検知したら再試行を打ち切るべき', async () => {
    sqlite
      .prepare(`UPDATE account_settings SET value = ? WHERE key = 'juku_seminar_sync_config'`)
      .run(JSON.stringify({ cohorts: [] }));

    hooks.queries = [];
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()], { configGuard: guard });

    // 1 回読み直して差し替えを確認したら打ち切る (3 回の再試行ぶんを焼かない)
    const inserts = hooks.queries.filter((q) => /INSERT OR IGNORE INTO juku_seminar/.test(q.query));
    expect(inserts).toHaveLength(1);
    const configReads = hooks.queries.filter((q) =>
      q.query.trimStart().startsWith('SELECT value FROM account_settings'),
    );
    expect(configReads).toHaveLength(1);
  });
});

describe('upsertJukuSeminarRegistrations — integrity の原子的追記', () => {
  test('複合事象は 1 文で全件 append されるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);

    await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', lineUserId: 'U2' })],
      { deriveEvents: () => [REGRESSION, ID_CHANGED] },
    );

    const events = JSON.parse(stored().integrity_error!) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toEqual(['attended_regression', 'line_user_id_changed']);
  });

  test('2 回目の追記で既存イベントが消えないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', status: 'cancelled' })],
      { deriveEvents: () => [REGRESSION] },
    );

    await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-11T00:00:00.000+09:00', lineUserId: 'U2' })],
      { deriveEvents: () => [ID_CHANGED] },
    );

    const events = JSON.parse(stored().integrity_error!) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toEqual(['attended_regression', 'line_user_id_changed']);
  });

  test('line_user_id が変わった行は friend_id を NULL に戻して再解決させるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    await resolveJukuSeminarFriends(db, 'acc-1');
    expect(stored().friend_id).toBe('friend-1');

    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', lineUserId: 'U2' }),
    ]);

    expect(stored().friend_id).toBeNull();
  });

  test('line_user_id が変わらない更新は並行解決した friend_id を巻き戻さないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    // 読み取りと書き込みの間に手順 7 の遡及紐づけが走った状況
    hooks.onBeforeBatch = () => {
      sqlite
        .prepare(`UPDATE juku_seminar_registrations SET friend_id = 'friend-1'`)
        .run();
    };

    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', status: 'cancelled' }),
    ]);

    expect(stored().friend_id).toBe('friend-1');
    expect(stored().status).toBe('cancelled');
  });

  test('read 値 CAS が競合したら読み直して差分を再計算すべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    // 別実行が t1 を先に書いた後で、こちらの t2 が着く
    hooks.onBeforeBatch = () => {
      sqlite
        .prepare(
          `UPDATE juku_seminar_registrations
              SET status = 'attended', attended_at = '2026-09-01T10:30:00.000+09:00',
                  source_updated_at = '2026-08-09T00:00:00.000+09:00'`,
        )
        .run();
    };
    const seen: Array<string | null> = [];

    const result = await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', attendedAt: null })],
      {
        deriveEvents: (previous) => {
          seen.push(previous.attended_at);
          // 中間状態を読み直せたときだけ参加後退を検知できる
          return previous.attended_at ? [REGRESSION] : [];
        },
      },
    );

    expect(result.updated).toBe(1);
    expect(seen).toEqual([null, '2026-09-01T10:30:00.000+09:00']);
    const events = JSON.parse(stored().integrity_error!) as Array<{ type: string }>;
    expect(events.map((e) => e.type)).toEqual(['attended_regression']);
  });

  test('SELECT 後〜UPDATE 前に別経路が追記したイベントも、自分の追記と両方残るべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);

    // 別経路 (setJukuSeminarIntegrityError 相当) が既存行の SELECT 直後・
    // 自分の UPDATE 直前に割り込む。source_updated_at には触れないので
    // CAS 条件は競合しない (json_insert は UPDATE 実行時点の列値を読むため、
    // TS 側で組んだ配列の代入と違って割り込みを消さない)
    hooks.onBeforeBatch = () => {
      sqlite
        .prepare(
          `UPDATE juku_seminar_registrations
              SET integrity_error = json_insert(COALESCE(integrity_error, '[]'), '$[#]', json(?))
            WHERE external_id = 'ext-1'`,
        )
        .run(JSON.stringify(ID_CHANGED));
    };

    const result = await upsertJukuSeminarRegistrations(
      db,
      'acc-1',
      [row({ sourceUpdatedAt: '2026-08-10T00:00:00.000+09:00', status: 'cancelled' })],
      { deriveEvents: () => [REGRESSION] },
    );

    expect(result.updated).toBe(1);
    const events = JSON.parse(stored().integrity_error!) as Array<{ type: string }>;
    expect(events.map((e) => e.type).sort()).toEqual(
      ['attended_regression', 'line_user_id_changed'].sort(),
    );
  });
});

describe('updateJukuSeminarCohorts', () => {
  test('read 値 CAS と config 一致で cohort を書き換えるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row({ cohort: null })]);

    const result = await updateJukuSeminarCohorts(db, {
      lineAccountId: 'acc-1',
      expectedConfigValue: CONFIG_VALUE,
      updates: [
        {
          externalId: 'ext-1',
          expectedSourceUpdatedAt: '2026-08-05T10:00:00.000+09:00',
          expectedCohort: null,
          cohort: '202610',
          events: [],
        },
      ],
    });

    expect(result.applied).toBe(1);
    expect(stored().cohort).toBe('202610');
  });

  test('config が差し替わっていたら 0 行で次 tick に譲るべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row({ cohort: null })]);
    sqlite
      .prepare(
        `UPDATE account_settings SET value = '{"cohorts":[]}'
          WHERE line_account_id = 'acc-1' AND key = 'juku_seminar_sync_config'`,
      )
      .run();

    const result = await updateJukuSeminarCohorts(db, {
      lineAccountId: 'acc-1',
      expectedConfigValue: CONFIG_VALUE,
      updates: [
        {
          externalId: 'ext-1',
          expectedSourceUpdatedAt: '2026-08-05T10:00:00.000+09:00',
          expectedCohort: null,
          cohort: '202610',
          events: [],
        },
      ],
    });

    expect(result.applied).toBe(0);
    expect(result.conflicted).toEqual(['ext-1']);
    expect(stored().cohort).toBeNull();
  });

  test('読み取り時の cohort が変わっていたら適用しないべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row({ cohort: '202610' })]);

    const result = await updateJukuSeminarCohorts(db, {
      lineAccountId: 'acc-1',
      expectedConfigValue: CONFIG_VALUE,
      updates: [
        {
          externalId: 'ext-1',
          expectedSourceUpdatedAt: '2026-08-05T10:00:00.000+09:00',
          expectedCohort: null,
          cohort: '202704',
          events: [],
        },
      ],
    });

    expect(result.conflicted).toEqual(['ext-1']);
    expect(stored().cohort).toBe('202610');
  });
});

describe('resolveJukuSeminarFriends', () => {
  test('line_user_id と line_account_id の両方が一致する friend にだけ埋めるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ externalId: 'ext-same', lineUserId: 'U1' }),
      // 別 OA の friend と同じ line_user_id (片方一致では紐づけない)
      row({ externalId: 'ext-other', lineUserId: 'U9' }),
    ]);

    const result = await resolveJukuSeminarFriends(db, 'acc-1');

    expect(result.resolved).toBe(1);
    expect(stored('ext-same').friend_id).toBe('friend-1');
    expect(stored('ext-other').friend_id).toBeNull();
  });
});

describe('integrity_error の解消', () => {
  test('expectedError が一致すれば消え、追記後は 0 行になるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [row()]);
    const target = (await listJukuSeminarRegistrations(db, { lineAccountId: 'acc-1' }))[0];
    await setJukuSeminarIntegrityError(db, target.id, [REGRESSION]);
    const raw = stored().integrity_error!;

    // 画面表示後に同期が新しい事象を追記した
    await setJukuSeminarIntegrityError(db, target.id, [ID_CHANGED]);
    const stale = await clearJukuSeminarIntegrityError(db, target.id, raw);
    expect(stale.applied).toBe(false);
    expect(stored().integrity_error).not.toBeNull();

    const fresh = await clearJukuSeminarIntegrityError(db, target.id, stored().integrity_error!);
    expect(fresh.applied).toBe(true);
    expect(stored().integrity_error).toBeNull();
  });
});

describe('aggregateJukuSeminarTagFacts', () => {
  const NOW = '2026-09-10T00:00:00.000+09:00';

  async function seedResolved(rows: JukuSeminarUpsertRow[]): Promise<void> {
    await upsertJukuSeminarRegistrations(db, 'acc-1', rows);
    await resolveJukuSeminarFriends(db, 'acc-1');
  }

  test('申込とキャンセルは併存すべき', async () => {
    await seedResolved([
      row({ externalId: 'ext-cancel', status: 'cancelled' }),
      row({ externalId: 'ext-again' }),
    ]);

    const [facts] = await aggregateJukuSeminarTagFacts(db, NOW);

    expect(facts).toMatchObject({ friend_id: 'friend-1', cancelled: 1, attended: 0 });
  });

  test('開始済みセッションに registered のまま残った行だけを不参加とすべき', async () => {
    await seedResolved([
      row({
        externalId: 'ext-past',
        sessionStartAt: '2026-09-01T10:00:00.000+09:00',
        status: 'registered',
      }),
    ]);

    const [facts] = await aggregateJukuSeminarTagFacts(db, NOW);

    expect(facts.not_attended).toBe(1);
  });

  test('開始前のセッションは不参加にしないべき', async () => {
    await seedResolved([
      row({
        externalId: 'ext-future',
        sessionStartAt: '2026-09-20T10:00:00.000+09:00',
        status: 'registered',
      }),
    ]);

    const [facts] = await aggregateJukuSeminarTagFacts(db, NOW);

    expect(facts.not_attended).toBe(0);
  });

  test('参加判定は attended_at で行い status に依存しないべき', async () => {
    await seedResolved([
      row({
        externalId: 'ext-cancelled-but-attended',
        status: 'cancelled',
        attendedAt: '2026-09-01T10:30:00.000+09:00',
        sessionStartAt: '2026-09-01T10:00:00.000+09:00',
      }),
    ]);

    const [facts] = await aggregateJukuSeminarTagFacts(db, NOW);

    expect(facts).toMatchObject({ attended: 1, not_attended: 0, cancelled: 1 });
  });

  test('tombstone・期未割り当て・friend 未解決の行は対象外であるべき', async () => {
    await seedResolved([
      row({ externalId: 'ext-dead', deletedAt: '2026-09-05T00:00:00.000+09:00' }),
      row({ externalId: 'ext-nocohort', cohort: null }),
      row({ externalId: 'ext-nofriend', lineUserId: 'U-unknown' }),
    ]);

    expect(await aggregateJukuSeminarTagFacts(db, NOW)).toEqual([]);
  });
});

describe('listJukuSeminarRegistrations', () => {
  test('タグ判定の対象 (有効・期あり・friend 解決済み) で絞れるべき', async () => {
    await upsertJukuSeminarRegistrations(db, 'acc-1', [
      row({ externalId: 'ext-live' }),
      row({ externalId: 'ext-dead', deletedAt: '2026-08-10T00:00:00.000+09:00' }),
      row({ externalId: 'ext-nocohort', cohort: null }),
    ]);
    await resolveJukuSeminarFriends(db, 'acc-1');

    const rows = await listJukuSeminarRegistrations(db, {
      lineAccountId: 'acc-1',
      activeOnly: true,
      cohortAssigned: true,
      friendResolved: true,
    });

    expect(rows.map((r) => r.external_id)).toEqual(['ext-live']);
  });
});
