import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  archiveJukuDiagnosis,
  findJukuAutoLinkTarget,
  flagJukuDiagnosisLineUserMismatch,
  getCurrentJukuDiagnosisForApplication,
  claimJukuDiagnosisResultUrlSend,
  getJukuDiagnosisById,
  getJukuDiagnosisResultUrlTarget,
  listJukuDiagnosisResultUrlTargets,
  resolveJukuDiagnosisResultUrlSend,
  linkJukuDiagnosis,
  linkJukuDiagnosisAsPast,
  listJukuDiagnosisCandidatesForLineUser,
  listUnmatchedJukuDiagnosis,
  recordJukuDiagnosisIntakeError,
  saveJukuDiagnosisSnapshot,
  setJukuDiagnosisIntegrityError,
  unarchiveJukuDiagnosis,
  unlinkJukuDiagnosis,
  wasJukuDiagnosisManuallyUnlinked,
  type JukuDiagnosisSnapshotInput,
} from '../src/juku-diagnosis.js';
import { listJukuDiagnosisForApplication } from '../src/juku-applications.js';
import { deleteJukuDraftsForClosedForms, upsertJukuFormDraft } from '../src/juku-drafts.js';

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

/** better-sqlite3 を D1Database に見せる。batch() は同期トランザクションで再現する */
function asD1(sqlite: Database.Database): D1Database {
  const bound = (query: string, params: unknown[]) => {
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
    // bind を挟まない prepare().run() も D1 の正規の使い方なので両方生やす
    prepare(query: string) {
      return { ...bound(query, []), bind: (...params: unknown[]) => bound(query, params) };
    },
    async batch(statements: Array<{ exec: () => unknown }>) {
      const tx = sqlite.transaction((list: Array<{ exec: () => unknown }>) =>
        list.map((st) => st.exec()),
      );
      return tx(statements);
    },
  } as unknown as D1Database;
}

let sqlite: Database.Database;
let db: D1Database;

function seedApplication(input: {
  id: string;
  submissionId: string;
  friendId?: string | null;
  duplicateKind?: 'old' | 'new' | null;
  round?: number;
}): void {
  sqlite
    .prepare(
      `INSERT INTO form_submissions (id, form_id, friend_id, data, created_at)
       VALUES (?, 'form-1', ?, '{}', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(input.submissionId, input.friendId ?? null);
  sqlite
    .prepare(
      `INSERT INTO juku_applications
         (id, line_account_id, cohort, round, form_submission_id, friend_id, status,
          duplicate_kind, duplicate_cleared, rev, confirmation_status, created_at, updated_at)
       VALUES (?, 'acc-1', '202610', ?, ?, ?, 'applied', ?, 0, ?, 'sent',
               '2026-07-01T00:00:00.000+09:00', '2026-07-01T00:00:00.000+09:00')`,
    )
    .run(
      input.id,
      input.round ?? 1,
      input.submissionId,
      input.friendId ?? null,
      input.duplicateKind ?? null,
      `rev-${input.id}`,
    );
}

/** 封筒 7 項目は既定で埋める (検証は sync 層の責務なので db テストでは固定値) */
function snapshot(overrides: Partial<JukuDiagnosisSnapshotInput> = {}): JukuDiagnosisSnapshotInput {
  return {
    externalId: 'ext-1',
    lineUserId: 'U1',
    takenAt: '2026-08-14T21:03:00.000+09:00',
    payload: JSON.stringify({ typeName: '【きつね一家】' }),
    cohort: '202610',
    schemaVersion: 2,
    engineVersion: 'engine-1',
    datasetVersion: 'dataset-1',
    respondentDisplayName: '山田 花子',
    childGender: 'female',
    resultUrl: 'https://diagnosis.example.test/r/ext-1',
    envelopeApplicationId: 'app-1',
    ...overrides,
  };
}

async function seedDiagnosis(input: {
  externalId: string;
  lineUserId?: string | null;
  takenAt?: string;
  payload?: unknown;
}): Promise<string> {
  const { row } = await saveJukuDiagnosisSnapshot(
    db,
    snapshot({
      externalId: input.externalId,
      lineUserId: input.lineUserId ?? 'U1',
      takenAt: input.takenAt ?? '2026-08-14T21:03:00.000+09:00',
      payload: JSON.stringify(input.payload ?? { typeName: '【きつね一家】' }),
      resultUrl: `https://diagnosis.example.test/r/${input.externalId}`,
    }),
  );
  return row.id;
}

const ACTOR = { actorStaffId: 'staff-1', actorName: '横山' };

/** 差し替え CAS の期待値は省略できないので、テスト側で既定を埋める */
function link(input: {
  diagnosisId: string;
  applicationId: string;
  expectedCurrentDiagnosisId?: string | null;
  linkKind?: 'auto' | 'manual';
  actor?: typeof ACTOR;
}) {
  return linkJukuDiagnosis(db, {
    diagnosisId: input.diagnosisId,
    applicationId: input.applicationId,
    linkKind: input.linkKind ?? 'manual',
    expectedCurrentDiagnosisId: input.expectedCurrentDiagnosisId ?? null,
    actor: input.actor ?? ACTOR,
    snapshot: { externalId: `ext-${input.diagnosisId}`, takenAt: null },
  });
}

function unlink(input: { diagnosisId: string; expectedApplicationId: string }) {
  return unlinkJukuDiagnosis(db, {
    diagnosisId: input.diagnosisId,
    expectedApplicationId: input.expectedApplicationId,
    actor: ACTOR,
  });
}

/** 応募に付いた紐づけ履歴 (kind='link') を新しい順に読む */
function linkLogs(applicationId: string): Array<{ detail: string; actor_name: string | null }> {
  return sqlite
    .prepare(
      `SELECT detail, actor_name FROM juku_activity_log
        WHERE application_id = ? AND kind = 'link'
        ORDER BY rowid DESC`,
    )
    .all(applicationId) as Array<{ detail: string; actor_name: string | null }>;
}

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
    INSERT INTO friends (id, line_user_id, display_name, metadata, line_account_id)
      VALUES ('friend-1', 'U1', '山田 花子', '{}', 'acc-1'),
             ('friend-2', 'U2', '佐藤 太郎', '{}', 'acc-1');
    INSERT INTO forms (id, name, fields) VALUES ('form-1', '応募フォーム', '[]');
    INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
      VALUES ('form-1', 'acc-1', '202610', 1, 1);
  `);
  db = asD1(sqlite);
});

describe('saveJukuDiagnosisSnapshot', () => {
  test('封筒メタデータ 7 項目を保存すべき', async () => {
    const { row, created } = await saveJukuDiagnosisSnapshot(db, snapshot());

    expect(created).toBe(true);
    expect(row).toMatchObject({
      external_id: 'ext-1',
      cohort: '202610',
      schema_version: 2,
      engine_version: 'engine-1',
      dataset_version: 'dataset-1',
      respondent_display_name: '山田 花子',
      child_gender: 'female',
      result_url: 'https://diagnosis.example.test/r/ext-1',
      envelope_application_id: 'app-1',
    });
  });

  test('同じ external_id の再受信は保存内容を書き換えないべき (不変スナップショット)', async () => {
    // Arrange
    const first = await saveJukuDiagnosisSnapshot(db, snapshot());

    // Act — 診断側が結果を作り直して送ってきた場合
    const second = await saveJukuDiagnosisSnapshot(
      db,
      snapshot({ payload: '{"typeName":"【かめ一家】"}' }),
    );

    // Assert — 旧実装は上書きしていた。今は初回の内容が正
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.payload).toBe(JSON.stringify({ typeName: '【きつね一家】' }));
  });

  test('内容差分は integrity_error に積んで人が検出できるようにすべき', async () => {
    await saveJukuDiagnosisSnapshot(db, snapshot());

    const second = await saveJukuDiagnosisSnapshot(
      db,
      snapshot({ payload: '{"typeName":"【かめ一家】"}' }),
    );

    expect(second.contentChanged).toBe(true);
    expect(second.row.integrity_error).toBe('diagnosis_snapshot_content_changed');
    expect((await getJukuDiagnosisById(db, second.row.id))?.integrity_error).toBe(
      'diagnosis_snapshot_content_changed',
    );
  });

  test('同一内容の再受信は integrity_error を立てないべき (再取得は無害)', async () => {
    await saveJukuDiagnosisSnapshot(db, snapshot());

    const second = await saveJukuDiagnosisSnapshot(db, snapshot());

    expect(second.contentChanged).toBe(false);
    expect(second.row.integrity_error).toBeNull();
  });

  test('既にある整合エラーを内容差分で上書きしないべき', async () => {
    const { row } = await saveJukuDiagnosisSnapshot(db, snapshot());
    sqlite
      .prepare(`UPDATE juku_diagnosis_results SET integrity_error = 'lineuser_mismatch' WHERE id = ?`)
      .run(row.id);

    const second = await saveJukuDiagnosisSnapshot(
      db,
      snapshot({ payload: '{"typeName":"【かめ一家】"}' }),
    );

    // 先に立っている事由の方が調査の起点として重い
    expect(second.contentChanged).toBe(true);
    expect(second.row.integrity_error).toBe('lineuser_mismatch');
  });

  test('既にある行に対する取り込みは INSERT が走らないので created=false にすべき', async () => {
    // Arrange — 事前 SELECT ではなく INSERT の結果で判定していることの確認
    // (重複起動が同時に取り込んでも新規件数を二重計上しない)
    sqlite
      .prepare(
        `INSERT INTO juku_diagnosis_results (id, external_id, line_user_id, taken_at, payload)
         VALUES ('diag-pre', 'ext-1', 'U1', '2026-08-01T10:00:00.000+09:00', '{}')`,
      )
      .run();

    // Act
    const result = await saveJukuDiagnosisSnapshot(db, snapshot());

    // Assert
    expect(result.created).toBe(false);
    expect(result.row.id).toBe('diag-pre');
    expect(result.row.payload).toBe('{}');
  });

  test('紐づけ済みの結果を再受信しても紐づけ状態を落とさないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act
    const { row } = await saveJukuDiagnosisSnapshot(
      db,
      snapshot({ resultUrl: 'https://diagnosis.example.test/r/ext-1' }),
    );

    // Assert
    expect(row.application_id).toBe('app-1');
    expect(row.link_kind).toBe('manual');
  });
});

describe('linkJukuDiagnosis', () => {
  test('未突合の結果を応募に紐づけてプールから外すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });

    // Act
    const result = await link({ diagnosisId: id, applicationId: 'app-1' });

    // Assert
    expect(result).toEqual({ linked: true, supersededCount: 0 });
    expect(await listUnmatchedJukuDiagnosis(db)).toHaveLength(0);
    expect((await listJukuDiagnosisForApplication(db, 'app-1')).map((r) => r.id)).toEqual([id]);
  });

  test('既存の最新診断がある応募への紐づけは旧を過去受診に降格すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const oldId = await seedDiagnosis({
      externalId: 'ext-old',
      takenAt: '2026-08-01T10:00:00.000+09:00',
    });
    await link({ diagnosisId: oldId, applicationId: 'app-1', linkKind: 'auto' });
    const newId = await seedDiagnosis({
      externalId: 'ext-new',
      takenAt: '2026-08-14T21:03:00.000+09:00',
    });

    // Act
    const result = await link({
      diagnosisId: newId,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: oldId,
    });

    // Assert — 部分 UNIQUE INDEX に触れずに 1 バッチで入れ替わる
    expect(result).toEqual({ linked: true, supersededCount: 1 });
    const rows = await listJukuDiagnosisForApplication(db, 'app-1');
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe(newId);
    expect(rows[0].superseded).toBe(0);
    // 旧結果は応募参照を維持したまま過去受診として残る (未突合には戻さない)
    const old = await getJukuDiagnosisById(db, oldId);
    expect(old?.superseded).toBe(1);
    expect(old?.application_id).toBe('app-1');
  });

  test('既に紐づけ済みの結果への再紐づけは 0 行で、既存の最新も降格しないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-2' });
    const linkedId = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: linkedId, applicationId: 'app-1' });
    const currentOfApp2 = await seedDiagnosis({ externalId: 'ext-2', lineUserId: 'U2' });
    await link({ diagnosisId: currentOfApp2, applicationId: 'app-2' });

    // Act — app-1 の結果を app-2 へ付け替えようとする (競合の再現)
    const result = await link({
      diagnosisId: linkedId,
      applicationId: 'app-2',
      expectedCurrentDiagnosisId: currentOfApp2,
    });

    // Assert — 紐づけも降格も起きない (app-2 が診断を失わない)
    expect(result).toEqual({ linked: false, supersededCount: 0 });
    expect((await getJukuDiagnosisById(db, linkedId))?.application_id).toBe('app-1');
    expect((await getJukuDiagnosisById(db, currentOfApp2))?.superseded).toBe(0);
  });

  test('対象外処分済みの結果は紐づけできないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await archiveJukuDiagnosis(db, id);

    // Act
    const result = await link({ diagnosisId: id, applicationId: 'app-1' });

    // Assert
    expect(result.linked).toBe(false);
  });
});

describe('linkJukuDiagnosis — 差し替えの CAS', () => {
  test('期待した現在診断と違えば紐づけも降格もしないべき', async () => {
    // Arrange — 画面が古い状態を見たまま差し替えようとした状況
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const stale = await seedDiagnosis({ externalId: 'ext-stale' });
    const current = await seedDiagnosis({ externalId: 'ext-current' });
    await link({ diagnosisId: current, applicationId: 'app-1' });
    const incoming = await seedDiagnosis({ externalId: 'ext-new' });

    // Act
    const result = await link({
      diagnosisId: incoming,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: stale,
    });

    // Assert — 警告を見ていない差し替えで現在診断を失わない
    expect(result).toEqual({ linked: false, supersededCount: 0 });
    expect((await getJukuDiagnosisById(db, current))?.superseded).toBe(0);
    expect((await getJukuDiagnosisById(db, incoming))?.application_id).toBeNull();
  });

  test('現在診断があるのに null を期待した紐づけは拒否すべき', async () => {
    // Arrange — 自動突合が既存診断を黙って差し替える経路もこれで塞がる
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const current = await seedDiagnosis({ externalId: 'ext-current' });
    await link({ diagnosisId: current, applicationId: 'app-1' });
    const incoming = await seedDiagnosis({ externalId: 'ext-new' });

    // Act
    const result = await link({
      diagnosisId: incoming,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: null,
      linkKind: 'auto',
    });

    // Assert
    expect(result.linked).toBe(false);
    expect((await getJukuDiagnosisById(db, current))?.superseded).toBe(0);
  });

  test('対象が対象外処分済みなら既存の現在診断を降格しないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const current = await seedDiagnosis({ externalId: 'ext-current' });
    await link({ diagnosisId: current, applicationId: 'app-1' });
    const archived = await seedDiagnosis({ externalId: 'ext-archived' });
    await archiveJukuDiagnosis(db, archived);

    // Act
    const result = await link({
      diagnosisId: archived,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: current,
    });

    // Assert — 降格だけ実行されて応募が診断を失う、が起きない
    expect(result).toEqual({ linked: false, supersededCount: 0 });
    expect((await getJukuDiagnosisById(db, current))?.superseded).toBe(0);
  });
});

describe('linkJukuDiagnosis — 履歴', () => {
  test('紐づけと同じバッチで履歴を残すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });

    // Act
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Assert
    const logs = linkLogs('app-1');
    expect(logs).toHaveLength(1);
    const detail = JSON.parse(logs[0].detail) as Record<string, unknown>;
    expect(detail).toMatchObject({
      target: 'diagnosis',
      action: 'link',
      diagnosisId: id,
      linkKind: 'manual',
      replaced: false,
    });
    expect(logs[0].actor_name).toBe('横山');
  });

  test('差し替えの履歴は replaced=true で残すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const oldId = await seedDiagnosis({ externalId: 'ext-old' });
    await link({ diagnosisId: oldId, applicationId: 'app-1' });
    const newId = await seedDiagnosis({ externalId: 'ext-new' });

    // Act
    await link({
      diagnosisId: newId,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: oldId,
    });

    // Assert
    const detail = JSON.parse(linkLogs('app-1')[0].detail) as Record<string, unknown>;
    expect(detail).toMatchObject({ action: 'link', diagnosisId: newId, replaced: true });
  });

  test('既に同じ応募へ紐づいた結果への重複 link は履歴を増やさないべき', async () => {
    // Arrange — 再送・二重クリックで偽の履歴が積み上がらないこと
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act — 同じペアへもう一度
    const result = await link({ diagnosisId: id, applicationId: 'app-1' });

    // Assert
    expect(result.linked).toBe(false);
    expect(linkLogs('app-1')).toHaveLength(1);
  });

  test('紐づけが 0 行なら履歴も残さないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-2' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act — 既に app-1 に紐づいた結果を app-2 へ
    const result = await link({ diagnosisId: id, applicationId: 'app-2' });

    // Assert
    expect(result.linked).toBe(false);
    expect(linkLogs('app-2')).toHaveLength(0);
  });
});

describe('unlinkJukuDiagnosis', () => {
  test('解除した結果は未突合プールへ戻るべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1', linkKind: 'auto' });

    // Act
    const result = await unlink({ diagnosisId: id, expectedApplicationId: 'app-1' });

    // Assert
    expect(result.unlinked).toBe(true);
    const pool = await listUnmatchedJukuDiagnosis(db);
    expect(pool.map((r) => r.id)).toEqual([id]);
    expect(pool[0].friend_id).toBe('friend-1');
    expect(pool[0].friend_display_name).toBe('山田 花子');
    expect(pool[0].link_kind).toBeNull();
  });

  test('過去受診 (差し替えで降格した旧結果) も解除できるべき (docs/50 C4)', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const oldId = await seedDiagnosis({ externalId: 'ext-old' });
    await link({ diagnosisId: oldId, applicationId: 'app-1', linkKind: 'auto' });
    const newId = await seedDiagnosis({ externalId: 'ext-new' });
    await link({
      diagnosisId: newId,
      applicationId: 'app-1',
      expectedCurrentDiagnosisId: oldId,
    });

    // Act
    const result = await unlink({ diagnosisId: oldId, expectedApplicationId: 'app-1' });

    // Assert — 解除された過去受診は entitlement 判定から自動で外れる
    expect(result.unlinked).toBe(true);
    const old = await getJukuDiagnosisById(db, oldId);
    expect(old?.application_id).toBeNull();
    // superseded を 1 のまま残すと応募別一覧にも未突合プールにも現れず、
    // 「保存全量に管理画面から到達できる」契約 (docs/50 §5-2) を破る
    expect(old?.superseded).toBe(0);
    expect((await listUnmatchedJukuDiagnosis(db)).map((r) => r.id)).toContain(oldId);
    // 現在診断は動かない
    expect((await getCurrentJukuDiagnosisForApplication(db, 'app-1'))?.id).toBe(newId);
  });

  test('未突合の結果の解除は 0 行を返すべき', async () => {
    // Arrange
    const id = await seedDiagnosis({ externalId: 'ext-1' });

    // Act
    const result = await unlink({ diagnosisId: id, expectedApplicationId: 'app-1' });

    // Assert
    expect(result.unlinked).toBe(false);
  });
});

describe('unlinkJukuDiagnosis — 履歴の帰属', () => {
  test('解除と同じバッチで解除前の応募に履歴を残すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act
    await unlink({ diagnosisId: id, expectedApplicationId: 'app-1' });

    // Assert
    const detail = JSON.parse(linkLogs('app-1')[0].detail) as Record<string, unknown>;
    expect(detail).toMatchObject({ target: 'diagnosis', action: 'unlink', diagnosisId: id });
  });

  test('読み取り後に紐づけ先が変わっていたら解除も履歴も行わないべき', async () => {
    // Arrange — 割り込みで app-2 に付け替わった後に、古い認識で解除を投げる
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-2' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-2' });

    // Act
    const result = await unlink({ diagnosisId: id, expectedApplicationId: 'app-1' });

    // Assert — 履歴が無関係な応募に付かない
    expect(result.unlinked).toBe(false);
    expect(linkLogs('app-1')).toHaveLength(0);
    expect((await getJukuDiagnosisById(db, id))?.application_id).toBe('app-2');
  });
});

describe('wasJukuDiagnosisManuallyUnlinked', () => {
  test('人が解除した組み合わせを検出すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });
    await unlink({ diagnosisId: id, expectedApplicationId: 'app-1' });

    // Act
    const hit = await wasJukuDiagnosisManuallyUnlinked(db, {
      diagnosisId: id,
      applicationId: 'app-1',
    });
    const other = await wasJukuDiagnosisManuallyUnlinked(db, {
      diagnosisId: 'diag-other',
      applicationId: 'app-1',
    });

    // Assert
    expect(hit).toBe(true);
    expect(other).toBe(false);
  });

  test('紐づけの履歴だけでは解除済みと判定しないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act
    const hit = await wasJukuDiagnosisManuallyUnlinked(db, {
      diagnosisId: id,
      applicationId: 'app-1',
    });

    // Assert
    expect(hit).toBe(false);
  });

  test('system 起点の記録は人の判断として扱わないべき', async () => {
    // Arrange — 自動突合が書いた履歴で自動突合自身を止めない
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    sqlite
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, created_at)
         VALUES ('log-sys', 'app-1', 'link', ?, NULL, 'system', '2026-08-14T21:03:00.000+09:00')`,
      )
      .run(JSON.stringify({ target: 'diagnosis', action: 'unlink', diagnosisId: 'diag-1' }));

    // Act
    const hit = await wasJukuDiagnosisManuallyUnlinked(db, {
      diagnosisId: 'diag-1',
      applicationId: 'app-1',
    });

    // Assert
    expect(hit).toBe(false);
  });
});

describe('archiveJukuDiagnosis / unarchiveJukuDiagnosis', () => {
  test('対象外は既定の未突合一覧から外れ archived=1 の一覧に出るべき', async () => {
    // Arrange
    const id = await seedDiagnosis({ externalId: 'ext-1' });

    // Act
    const archived = await archiveJukuDiagnosis(db, id);

    // Assert
    expect(archived.applied).toBe(true);
    expect(await listUnmatchedJukuDiagnosis(db)).toHaveLength(0);
    const archivedList = await listUnmatchedJukuDiagnosis(db, { archived: true });
    expect(archivedList.map((r) => r.id)).toEqual([id]);
  });

  test('対象外の取り消しで未突合に戻るべき', async () => {
    // Arrange
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await archiveJukuDiagnosis(db, id);

    // Act
    const result = await unarchiveJukuDiagnosis(db, id);

    // Assert
    expect(result.applied).toBe(true);
    expect((await listUnmatchedJukuDiagnosis(db)).map((r) => r.id)).toEqual([id]);
  });

  test('紐づけ済みの結果は対象外にできないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1', linkKind: 'auto' });

    // Act
    const result = await archiveJukuDiagnosis(db, id);

    // Assert
    expect(result.applied).toBe(false);
  });
});

describe('findJukuAutoLinkTarget', () => {
  test('有効応募が 1 件の友だちはその応募を返すべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });

    // Act
    const target = await findJukuAutoLinkTarget(db, 'U1');

    // Assert
    expect(target).toEqual({ applicationId: 'app-1' });
  });

  test('有効応募が複数 (正当な複数応募) の友だちは自動紐づけしないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-1', round: 2 });

    // Act
    const target = await findJukuAutoLinkTarget(db, 'U1');

    // Assert
    expect(target).toBeNull();
  });

  test('重複(旧)・重複(新) を除いて 1 件なら自動紐づけの対象になるべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({
      id: 'app-old',
      submissionId: 'sub-old',
      friendId: 'friend-1',
      duplicateKind: 'old',
    });
    seedApplication({
      id: 'app-new',
      submissionId: 'sub-new',
      friendId: 'friend-1',
      duplicateKind: 'new',
    });

    // Act
    const target = await findJukuAutoLinkTarget(db, 'U1');

    // Assert
    expect(target).toEqual({ applicationId: 'app-1' });
  });

  test('友だちが解決できない LINE userId は自動紐づけしないべき', async () => {
    // Act
    const target = await findJukuAutoLinkTarget(db, 'U-unknown');

    // Assert
    expect(target).toBeNull();
  });

  test('応募のない友だちは自動紐づけしないべき', async () => {
    // Act
    const target = await findJukuAutoLinkTarget(db, 'U2');

    // Assert
    expect(target).toBeNull();
  });
});

describe('listJukuDiagnosisCandidatesForLineUser', () => {
  test('当人の未突合の結果だけを候補にすべき', async () => {
    // Arrange
    const mine = await seedDiagnosis({ externalId: 'ext-1', lineUserId: 'U1' });
    await seedDiagnosis({ externalId: 'ext-2', lineUserId: 'U2' });
    const archived = await seedDiagnosis({ externalId: 'ext-3', lineUserId: 'U1' });
    await archiveJukuDiagnosis(db, archived);

    // Act
    const candidates = await listJukuDiagnosisCandidatesForLineUser(db, 'U1');

    // Assert
    expect(candidates.map((c) => c.id)).toEqual([mine]);
  });
});

describe('deleteJukuDraftsForClosedForms', () => {
  test('受付停止のフォームのドラフトだけを削除すべき', async () => {
    // Arrange
    sqlite.exec(`
      INSERT INTO forms (id, name, fields) VALUES ('form-2', '締切済みフォーム', '[]');
      INSERT INTO juku_form_settings (form_id, line_account_id, cohort, round, is_open)
        VALUES ('form-2', 'acc-1', '202610', 2, 0);
    `);
    await upsertJukuFormDraft(db, {
      formId: 'form-1',
      lineUserId: 'U1',
      data: '{}',
      sectionIndex: 1,
    });
    await upsertJukuFormDraft(db, {
      formId: 'form-2',
      lineUserId: 'U1',
      data: '{}',
      sectionIndex: 1,
    });

    // Act
    const result = await deleteJukuDraftsForClosedForms(db);

    // Assert
    expect(result.deleted).toBe(1);
    const remaining = sqlite
      .prepare(`SELECT form_id FROM juku_form_drafts`)
      .all() as Array<{ form_id: string }>;
    expect(remaining.map((r) => r.form_id)).toEqual(['form-1']);
  });
});

describe('linkJukuDiagnosisAsPast', () => {
  test('現在診断を動かさず過去受診として紐づけるべき', async () => {
    // Arrange — current より古い結果が後から届いたケース (§11-3)
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const currentId = await seedDiagnosis({
      externalId: 'ext-new',
      takenAt: '2026-08-14T21:03:00.000+09:00',
    });
    await link({ diagnosisId: currentId, applicationId: 'app-1', linkKind: 'auto' });
    const lateId = await seedDiagnosis({
      externalId: 'ext-old',
      takenAt: '2026-08-01T10:00:00.000+09:00',
    });

    // Act
    const result = await linkJukuDiagnosisAsPast(db, {
      diagnosisId: lateId,
      applicationId: 'app-1',
      actor: ACTOR,
      snapshot: { externalId: 'ext-old', takenAt: '2026-08-01T10:00:00.000+09:00' },
    });

    // Assert — 未突合に落とさない (落とすと basis=result が none になり契約違反)
    expect(result.linked).toBe(true);
    const late = await getJukuDiagnosisById(db, lateId);
    expect(late?.application_id).toBe('app-1');
    expect(late?.superseded).toBe(1);
    expect((await getCurrentJukuDiagnosisForApplication(db, 'app-1'))?.id).toBe(currentId);
    expect(await listUnmatchedJukuDiagnosis(db)).toHaveLength(0);
  });

  test('紐づけと履歴が同時に成立すべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-old' });

    await linkJukuDiagnosisAsPast(db, {
      diagnosisId: id,
      applicationId: 'app-1',
      actor: ACTOR,
    });

    const logs = linkLogs('app-1');
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0].detail)).toMatchObject({
      action: 'link',
      diagnosisId: id,
      linkKind: 'auto',
    });
  });

  test('既に紐づいている結果には二重に付けないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    seedApplication({ id: 'app-2', submissionId: 'sub-2', friendId: 'friend-2' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    const result = await linkJukuDiagnosisAsPast(db, {
      diagnosisId: id,
      applicationId: 'app-2',
      actor: ACTOR,
    });

    expect(result.linked).toBe(false);
    expect((await getJukuDiagnosisById(db, id))?.application_id).toBe('app-1');
    expect(linkLogs('app-2')).toHaveLength(0);
  });

  test('対象外処分済みの結果には付けないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await archiveJukuDiagnosis(db, id);

    const result = await linkJukuDiagnosisAsPast(db, {
      diagnosisId: id,
      applicationId: 'app-1',
      actor: ACTOR,
    });

    expect(result.linked).toBe(false);
  });
});

describe('recordJukuDiagnosisIntakeError', () => {
  test('行を作れない封筒の異常を台帳に残すべき', async () => {
    await recordJukuDiagnosisIntakeError(db, {
      reason: 'schema_version_mismatch',
      envelopeSummary: '{"hasExternalId":true,"jukuApplicationId":"app-1"}',
    });

    const rows = sqlite
      .prepare(`SELECT reason, envelope_summary, resolved FROM juku_diagnosis_intake_errors`)
      .all() as Array<{ reason: string; envelope_summary: string | null; resolved: number }>;
    expect(rows).toEqual([
      {
        reason: 'schema_version_mismatch',
        envelope_summary: '{"hasExternalId":true,"jukuApplicationId":"app-1"}',
        resolved: 0,
      },
    ]);
  });
});

describe('setJukuDiagnosisIntegrityError', () => {
  test('事由を書き、null で消せるべき', async () => {
    const id = await seedDiagnosis({ externalId: 'ext-1' });

    await setJukuDiagnosisIntegrityError(db, id, 'lineuser_mismatch');
    expect((await getJukuDiagnosisById(db, id))?.integrity_error).toBe('lineuser_mismatch');

    await setJukuDiagnosisIntegrityError(db, id, null);
    expect((await getJukuDiagnosisById(db, id))?.integrity_error).toBeNull();
  });
});

describe('C6a — 結果 URL 送信の claim (§11-6)', () => {
  async function seedLinked(overrides: { superseded?: number; archived?: number } = {}) {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });
    if (overrides.superseded !== undefined || overrides.archived !== undefined) {
      sqlite
        .prepare(`UPDATE juku_diagnosis_results SET superseded = ?, archived = ? WHERE id = ?`)
        .run(overrides.superseded ?? 0, overrides.archived ?? 0, id);
    }
    return id;
  }

  test('現在結果を候補に出し、応募と友だちを一緒に返すべき', async () => {
    const id = await seedLinked();

    const targets = await listJukuDiagnosisResultUrlTargets(db, 10);

    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      id,
      application_id: 'app-1',
      line_user_id: 'U1',
      application_line_user_id: 'U1',
      line_account_id: 'acc-1',
    });
    expect(targets[0].result_url).toContain('https://');
  });

  test('過去受診と対象外処分済みは候補に出さないべき', async () => {
    await seedLinked({ superseded: 1 });
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);

    sqlite.prepare(`UPDATE juku_diagnosis_results SET superseded = 0, archived = 1`).run();
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
  });

  test('整合エラーのある行は候補から外し、窓を占有させないべき (P1-RT2)', async () => {
    // 本人不一致で送信を拒否された行は claim も state 更新もされないので、
    // 除外しないと received_at ASC LIMIT n の先頭に居座り、正当な入金者の
    // 結果 URL が永久に届かなくなる
    const id = await seedLinked();
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(1);

    await setJukuDiagnosisIntegrityError(db, id, 'result_url_send_line_user_id_mismatch');
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
    // claim も通らない (inline push 経路からも外れる)
    expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(false);

    // §12-2 で人が解消したら自然に候補へ戻る
    await setJukuDiagnosisIntegrityError(db, id, null);
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(1);
  });

  test('未突合の結果は候補に出さないべき', async () => {
    await seedDiagnosis({ externalId: 'ext-1' });

    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
  });

  test('claim は 1 回だけ成功すべき (二重送信の防止)', async () => {
    const id = await seedLinked();

    expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(true);
    expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(false);

    const row = await getJukuDiagnosisById(db, id);
    expect(row?.result_url_send_state).toBe('sending');
    expect(row?.result_url_send_attempts).toBe(1);
    expect(row?.result_url_claimed_at).toBeTruthy();
  });

  test('sending 中は候補から外れるべき', async () => {
    const id = await seedLinked();
    await claimJukuDiagnosisResultUrlSend(db, id);

    // push は取消不能なので sending 残留は自動再送しない (人が確定する)
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
  });

  test('failed は上限まで再 claim でき、上限到達で止まるべき', async () => {
    const id = await seedLinked();

    for (let i = 1; i <= 5; i++) {
      expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(true);
      await resolveJukuDiagnosisResultUrlSend(db, id, 'failed');
    }

    expect((await getJukuDiagnosisById(db, id))?.result_url_send_attempts).toBe(5);
    expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(false);
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
  });

  test('sent は再送も再 claim もされないべき', async () => {
    const id = await seedLinked();
    await claimJukuDiagnosisResultUrlSend(db, id);
    await resolveJukuDiagnosisResultUrlSend(db, id, 'sent');

    const row = await getJukuDiagnosisById(db, id);
    expect(row?.result_url_send_state).toBe('sent');
    expect(row?.result_url_sent_at).toBeTruthy();
    expect(row?.result_url_claimed_at).toBeNull();
    expect(await claimJukuDiagnosisResultUrlSend(db, id)).toBe(false);
    expect(await listJukuDiagnosisResultUrlTargets(db, 10)).toHaveLength(0);
  });

  test('resolve は sending からのみ効くべき', async () => {
    const id = await seedLinked();

    await resolveJukuDiagnosisResultUrlSend(db, id, 'sent');

    expect((await getJukuDiagnosisById(db, id))?.result_url_send_state).toBeNull();
  });

  test('inline push 用の単件取得も同じ述語で絞るべき', async () => {
    const id = await seedLinked();
    expect((await getJukuDiagnosisResultUrlTarget(db, id))?.id).toBe(id);

    await claimJukuDiagnosisResultUrlSend(db, id);
    expect(await getJukuDiagnosisResultUrlTarget(db, id)).toBeNull();
  });
});

describe('flagJukuDiagnosisLineUserMismatch (§11-8)', () => {
  test('紐づけ済み結果の lineUserId が訂正後の現在値と違えば整合記録を立てるべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1', lineUserId: 'U1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // 応募の LINE 紐づけが別アカウントへ訂正された
    const { flagged } = await flagJukuDiagnosisLineUserMismatch(db, 'app-1', 'U2');

    expect(flagged).toBe(1);
    const row = await getJukuDiagnosisById(db, id);
    expect(row?.integrity_error).toBe('application_line_user_id_corrected');
    // 自動では解除しない (後始末は運営判断)
    expect(row?.application_id).toBe('app-1');
  });

  test('一致していれば何もしないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1', lineUserId: 'U1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    const { flagged } = await flagJukuDiagnosisLineUserMismatch(db, 'app-1', 'U1');

    expect(flagged).toBe(0);
    expect((await getJukuDiagnosisById(db, id))?.integrity_error).toBeNull();
  });

  test('過去受診も検査対象にすべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const oldId = await seedDiagnosis({ externalId: 'ext-old', lineUserId: 'U1' });
    await link({ diagnosisId: oldId, applicationId: 'app-1' });
    const newId = await seedDiagnosis({ externalId: 'ext-new', lineUserId: 'U1' });
    await link({ diagnosisId: newId, applicationId: 'app-1', expectedCurrentDiagnosisId: oldId });

    const { flagged } = await flagJukuDiagnosisLineUserMismatch(db, 'app-1', 'U2');

    expect(flagged).toBe(2);
    expect((await getJukuDiagnosisById(db, oldId))?.integrity_error).toBe(
      'application_line_user_id_corrected',
    );
  });

  test('既にある事由は上書きしないべき', async () => {
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1', lineUserId: 'U1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });
    await setJukuDiagnosisIntegrityError(db, id, 'lineuser_mismatch');

    const { flagged } = await flagJukuDiagnosisLineUserMismatch(db, 'app-1', 'U2');

    expect(flagged).toBe(0);
    expect((await getJukuDiagnosisById(db, id))?.integrity_error).toBe('lineuser_mismatch');
  });
});
