import { describe, expect, test, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  archiveJukuDiagnosis,
  findJukuAutoLinkTarget,
  getJukuDiagnosisById,
  linkJukuDiagnosis,
  listJukuDiagnosisCandidatesForLineUser,
  listUnmatchedJukuDiagnosis,
  unarchiveJukuDiagnosis,
  unlinkJukuDiagnosis,
  upsertJukuDiagnosisResult,
  wasJukuDiagnosisManuallyUnlinked,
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

async function seedDiagnosis(input: {
  externalId: string;
  lineUserId?: string | null;
  takenAt?: string;
  payload?: unknown;
}): Promise<string> {
  const { row } = await upsertJukuDiagnosisResult(db, {
    externalId: input.externalId,
    lineUserId: input.lineUserId ?? 'U1',
    takenAt: input.takenAt ?? '2026-08-14T21:03:00.000+09:00',
    payload: JSON.stringify(input.payload ?? { typeName: '【きつね一家】' }),
  });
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

describe('upsertJukuDiagnosisResult', () => {
  test('同じ external_id の再受信はサマリーを上書きし行を増やさないべき', async () => {
    // Arrange
    const first = await upsertJukuDiagnosisResult(db, {
      externalId: 'ext-1',
      lineUserId: 'U1',
      takenAt: '2026-08-14T21:03:00.000+09:00',
      payload: '{"typeName":"【きつね一家】"}',
    });

    // Act
    const second = await upsertJukuDiagnosisResult(db, {
      externalId: 'ext-1',
      lineUserId: 'U1',
      takenAt: '2026-08-14T21:03:00.000+09:00',
      payload: '{"typeName":"【かめ一家】"}',
    });

    // Assert
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.row.id).toBe(first.row.id);
    expect(second.row.payload).toBe('{"typeName":"【かめ一家】"}');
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
    const result = await upsertJukuDiagnosisResult(db, {
      externalId: 'ext-1',
      lineUserId: 'U1',
      takenAt: '2026-08-14T21:03:00.000+09:00',
      payload: '{"typeName":"【きつね一家】"}',
    });

    // Assert
    expect(result.created).toBe(false);
    expect(result.row.id).toBe('diag-pre');
    expect(result.row.payload).toBe('{"typeName":"【きつね一家】"}');
  });

  test('紐づけ済みの結果を再受信しても紐づけ状態を落とさないべき', async () => {
    // Arrange
    seedApplication({ id: 'app-1', submissionId: 'sub-1', friendId: 'friend-1' });
    const id = await seedDiagnosis({ externalId: 'ext-1' });
    await link({ diagnosisId: id, applicationId: 'app-1' });

    // Act
    const { row } = await upsertJukuDiagnosisResult(db, {
      externalId: 'ext-1',
      lineUserId: 'U1',
      takenAt: '2026-08-14T21:03:00.000+09:00',
      payload: '{"typeName":"【きつね一家】"}',
    });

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

  test('過去受診 (差し替えで降格した旧結果) は解除できないべき', async () => {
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

    // Assert
    expect(result.unlinked).toBe(false);
    expect((await getJukuDiagnosisById(db, oldId))?.application_id).toBe('app-1');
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
