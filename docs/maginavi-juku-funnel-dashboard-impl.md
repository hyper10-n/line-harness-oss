# 集客ファネル・ダッシュボード 実装要件定義書

<!-- review-status: P1_CLEARED sha=e954eaf266f4 cycle=juku-dash-impl-20260730T135242 -->
> **📋 Review with Codex ステータス**
> - **状態**: 🟢 P1=0 達成（Round 7 / 2026-07-30。P1 推移: R1(xhigh) 35 → R2 9 → R3 6 → R4 10 → R5 8 → R6(xhigh) 7 → R7(xhigh) 6 — R1〜R6 は全件反映、R7 はユーザー裁定 D-2 の閉じ方（実装破壊級 2 件修正 + 判断リスト既定化 1 件 + 残課題 3 件受容 = §14-2）で確定。裁定は maginavi-juku-funnel-dashboard-impl.review-decisions.md）
> - **フェーズ**: 2/2 実装要件定義書
> - **次のタスク**: ✅ implementer へ委譲して実装開始（本ドキュメントを実装の SSOT とする。orchestration スキルの P1_CLEARED 委譲スイッチ参照）
> - **残課題**: §14-2 の 3 件（受容済み・推奨修正付き）。P2 は R1 の 16 件を反映済み・R2 以降報告なし

## 未確定事項

なし（Phase 1 の裁定はすべて確定済み。maginavi 側 export API の実装は外部アクションだが、契約（Phase 1 §5-3）は確定として扱い、未設定の間は同期が no-op で縮退する — 本書の確定を妨げない）

## 文書情報

> **フェーズ:** 2/2（コード精査に基づく実装計画）
> **正本（Phase 1）:** `docs/maginavi-juku-funnel-dashboard-spec.md`（P1_CLEARED sha=c94ade1853d3）
> **関連:** `docs/maginavi-juku-diagnosis-payment-spec.md`（P1_CLEARED sha=64e8fe1929aa — タグ体系は本書系列 §5-2 が正）/ `docs/maginavi-juku-crm-implementation.p1cleared.md`（M1〜M4 の実装契約・凍結 — 本書は追記しない）
> **版:** 0.8（2026-07-30 — R7（最終 xhigh）: 実装破壊級 2 件を修正・1 件を判断リスト既定化・3 件を残課題として受容（§14-2）— 裁定 D-2 の閉じ方）

本書は「どのファイルに何を作るか」を確定する。**要件の意味・KPI 定義・タグ規則・契約は Phase 1 が正**であり、本書では繰り返さない（参照のみ）。実装者は本書 + Phase 1 を SSOT として作業し、§14 の実装時判断リストにない設計判断が必要になったら停止して報告する。

## 1. 実装方針の骨格（既存パターンの流用マップ）

| 要件（Phase 1） | 流用する既存実装 | 備考 |
|---|---|---|
| 定期同期の骨格（checkpoint・CAS 状態記録・未設定 no-op） | `apps/worker/src/services/juku-diagnosis-sync.ts` 全体（resolveFrom:113 / recordSyncStatus:137 の CAS / 未開通 no-op:178） | 同型の `juku-seminar-sync.ts` を新設。**checkpoint に記録するのは同期開始時刻**（診断 sync と同じ — :182 で now を先に取る）。OVERLAP は同じ 1 時間（:77） |
| 6h tick への登録 | `apps/worker/src/index.ts:968-986` の `event.cron === '0 */6 * * *'` ブロック | 同ブロック内に追加（診断 sync・draft purge と並置。try/catch + console ログの形も同じ） |
| タグ付与 + 副作用発火 | `apps/worker/src/services/friend-tag-attach.ts` の `attachTagAndFireSideEffects`（INSERT OR IGNORE:24-31・新規時のみ発火:32-55） | **そのままでは契約 2（完了保証）を満たさない**: タグ INSERT 後に落ちると added=false で副作用が二度と発火しない。§5 の pending 台帳で包む |
| 副作用の補償（refire） | `apps/worker/src/services/juku-intake.ts:263-` の `refireTagChange` / `ensureTagScenarioEnrollment`（intake のローカル関数） | §5 の新サービスへ**抽出**して共有する（intake は抽出先を import する形にリファクタ。挙動不変） |
| 複合タグ条件の SQL 句形 | `apps/worker/src/services/segment-query.ts:17-37` の `tag_exists` / `tag_not_exists`（EXISTS / NOT EXISTS） | 友だち一覧の絞り込み（§9）は**句形だけ踏襲**し、`routes/friends.ts:116-121` の conditions 配列に直接足す（buildSegmentQuery は SELECT 全体を組む別用途のため直接呼ばない） |
| 友だち一覧の絞り込み実装点 | `apps/worker/src/routes/friends.ts:116-163`（conditions/binds の組み立て。単一 `tagId` は :118-121） | `tagIdsAll` / `tagIdsNone` を同じ配列に追加。既存 `tagId` は不変（後方互換） |
| integrity 一覧 API | `apps/worker/src/routes/juku.ts:1804-1854` の `GET /api/juku/integrity`（`{cohort, applications, orphans}` を返す） | 応答に `seminar` セクションを**追加**（既存 2 セクションの形は不変）。解消 API は §10 |
| 期の解決（cohort スコープ） | `apps/worker/src/routes/juku.ts:974-979` の `resolveCohort`（`juku_form_settings` から導出） | ダッシュボード API も同じ関数で cohort/cohorts を解決。**期の期間（from/to）は新設の同期設定**（§2.3）が持つ |
| 同期状態の保持・表示 | `account_settings` + `getAccountSetting`（診断 sync の `juku_diagnosis_sync_status` と同型。読み出しは `juku.ts:985-` の `readDiagnosisSyncStatus` パターン） | キー名 `juku_seminar_sync_status`。キー未作成 = 未開通で帯を出さない縮退も同型 |
| ロール制限 | `middleware/role-guard.ts` の `requireRole('owner','admin')`（v1 実装契約 §1） | ダッシュボード API・同期設定 API・integrity 解消 API に適用 |
| 遷移の実行点 | `apps/worker/src/routes/juku.ts:299-`（transition）/ :1177-（bulk-transition）→ `applyJukuTransition`（`packages/db/src/juku-applications.ts:323`）の単一バッチ + `meta.changes` 検証 | **バッチの文リストに pending INSERT を 1 文追加**（§5.3 — 既存文・条件化規則は不変）し、成功（changes>0）後に §5 のタグ付与を呼ぶ |
| 応募 intake の副作用項目 | `apps/worker/src/services/juku-intake.ts:82-176` の `runJukuIntake`（項目単位の run + integrity_error 台帳。呼び出し元は `routes/forms.ts:876-1011` の `handleJukuSubmit` — forms.ts 側は変更しない） | `塾<期>_応募` タグと `applied` milestone を**新規項目として追加**（既存項目・凍結された挙動は不変） |
| 遡及紐づけの実装点 | `apps/worker/src/routes/juku.ts:1475-1621` の link-friend / unlink-friend（現状は reconcileDuplicates のみで milestone 追随なし） | §6 の追随呼び出しと遡及タグをここに追加 |
| web 画面の型 | `apps/web/src/app/juku/seats/page.tsx` ほか既存 juku 4 画面（'use client' + `api.juku.*` + localStorage ロール + cohort URL 引き継ぎ:27-31,39-42）。owner/admin 限定画面のゲートは `app/juku/notifications/page.tsx:280-285`（`role === 'staff'` で「権限がありません」） | `/juku/dashboard` も同型。ロジックは `components/juku/*-logic.ts` + 同階層 vitest（`diagnosis-logic.ts` 等と同じ分離）。KPI カード + クリック遷移は `components/juku/summary-bar.tsx` が型紙 |
| api クライアント | `apps/web/src/lib/api.ts:1890-2073` の `api.juku` 名前空間（書き込みは `jukuWrite`:189） | `api.juku.dashboard` ほかを同じ形で追加 |
| worker の env 宣言 | `apps/worker/src/index.ts:94-135` の `Env.Bindings`（optional 宣言は `X_HARNESS_URL?`:112 が前例） | `MAGINAVI_EXPORT_URL?` / `MAGINAVI_EXPORT_TOKEN?` を optional で追加 |
| サイドバーのロール別表示 | `apps/web/src/components/layout/sidebar.tsx:30-38` の塾セクション items 配列 + :305-306 の staffRole 非表示ロジック | 「集客ダッシュボード」を items 先頭に追加 + `/juku/dashboard` の staff 非表示行を同型で追加（認可の正はサーバー） |
| webhook-relay の転送先 | `apps/webhook-relay/src/index.ts:116-120` の `targets` 配列 + `src/index.test.cjs`（node --test） | 4 本目を追加（§11）。既存 3 本の組み立て・エラー処理（:122-142）は 1 行も変えない |
| migration 規律 | v1 実装契約 §2.1 の共通規則（CHECK・NOT NULL・FK・bootstrap 再生成） | 番号は **055 から**（現最大 054）。作成後 `pnpm --dir packages/db generate:bootstrap` |

## 2. データモデル（物理設計）

### 2.1 新規マイグレーション `055_juku_funnel.sql`

新規 3 テーブル。共通規則は v1 実装契約 §2.1 に従う（例外は明記）。ロールバックは全テーブル残置・破壊的変更なし。

**`juku_seminar_registrations`** — maginavi 取り込みミラー（Phase 1 §6-2 の列定義が正。物理は次で確定）:

```sql
CREATE TABLE juku_seminar_registrations (
  id                TEXT PRIMARY KEY,
  line_account_id   TEXT NOT NULL REFERENCES line_accounts(id),
  external_id       TEXT NOT NULL,
  line_user_id      TEXT NOT NULL,
  friend_id         TEXT REFERENCES friends(id) ON DELETE SET NULL,
  cohort            TEXT,
  session_id        TEXT NOT NULL,
  session_date      TEXT NOT NULL,
  session_start_at  TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('registered','cancelled','attended')),
  attended_at       TEXT,
  registered_at     TEXT NOT NULL,
  deleted_at        TEXT,
  source_updated_at TEXT NOT NULL,
  integrity_error   TEXT,
  synced_at         TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (line_account_id, external_id)
);
CREATE INDEX idx_jsr_account_cohort ON juku_seminar_registrations (line_account_id, cohort);
CREATE INDEX idx_jsr_line_user     ON juku_seminar_registrations (line_user_id);
-- 遡及紐づけの走査用
CREATE INDEX idx_jsr_friend        ON juku_seminar_registrations (friend_id);
```

- `cancelled_at` は**持たない**: KPI・タグ・milestone のどれも参照しない（キャンセル判定は status。Phase 1 §6-2 の「集計に必要な最小限」）
- `cohort` は NULL 可（期未割り当て行も必ず保存 — Phase 1 §6-2）

**`juku_funnel_milestones`** — 日次推移の初到達記録:

```sql
CREATE TABLE juku_funnel_milestones (
  id              TEXT PRIMARY KEY,
  line_account_id TEXT NOT NULL REFERENCES line_accounts(id),
  cohort          TEXT NOT NULL,
  stage           TEXT NOT NULL,   -- CHECK なし (下記の共通規則の例外)
  subject_key     TEXT NOT NULL,   -- seminar_* = line_user_id / applied = friend_id
  reached_at      TEXT NOT NULL,
  reached_on      TEXT NOT NULL,   -- reached_at の JST 日付 (YYYY-MM-DD)
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (line_account_id, cohort, stage, subject_key)
);
CREATE INDEX idx_jfm_daily ON juku_funnel_milestones (line_account_id, cohort, stage, reached_on);
```

- **`stage` に CHECK を付けない（共通規則の明示的例外・判断 #2）**: Phase 1 §6-2 が将来の段追加（当選・確定の日次）に開いており、SQLite は CHECK の変更に**テーブル再構築**が要る。stage は NULL 素通し・排他回避の懸念に関与しない（NOT NULL + UNIQUE は維持）。検証はアプリ層で行う — `packages/shared` の union 型 `JukuFunnelStage = 'seminar_registered' | 'seminar_attended' | 'applied'` と、milestone 書き込みヘルパー（§2.4）冒頭のランタイム検証（未知値は throw）

**`juku_tag_effect_pending`** — タグ副作用の完了保証台帳（§5 の契約 2 実装）:

```sql
CREATE TABLE juku_tag_effect_pending (
  friend_id      TEXT NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
  tag_id         TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  tag_preexisted INTEGER NOT NULL DEFAULT 0,  -- claim 時点でタグが既に付いていたか (§5.2/§5.4 の回収規則)
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (friend_id, tag_id)
);
```

`tag_preexisted` は claim の INSERT 文内で原子的に確定する（`INSERT OR IGNORE ... SELECT ?, ?, EXISTS(SELECT 1 FROM friend_tags WHERE friend_id=? AND tag_id=?), ...`）— 別クエリで調べてから書くとその間の付与を取り違える。

FK の削除時動作: `juku_seminar_registrations.friend_id` は SET NULL（友だち削除でミラー行は残す — 再解決可能）、pending は CASCADE（対象が消えれば保証すべき副作用も無い）。`friend_tags` 既存定義（CASCADE）と整合。

作成後に `pnpm --dir packages/db generate:bootstrap` で `bootstrap.sql` / `bootstrap-meta.json` を再生成する（コミットに 3 点セットで含める）。**`packages/db/schema.sql` には追記しない** — juku 系テーブル（053/054）は migrations 経由のみで bootstrap に反映されるのがリポジトリの現行規約（generate-bootstrap.mjs は schema.sql + 全 migrations を一時 sqlite に適用してダンプする。schema.sql の同期は本番反映後の別作業）。

### 2.2 タグの物理

`tags` は **OA スコープを持たない**（`schema.sql:36-41` — `name UNIQUE NOT NULL`）。機械導出タグはグローバルな name で find-or-create し、**人への帰属スコープは friend 側**（`friend_tags.friend_id` → `friends.line_account_id`）**で閉じる**。単一 OA 運用の現状で名前衝突は起きない（複数取り込み元は Phase 1 §6-2 の将来課題と同じ扱い）。

- 新ヘルパー `ensureTagByName(db, name)`（`packages/db/src/tags.ts` に追加): `INSERT OR IGNORE INTO tags (id, name) VALUES (uuid, ?)` → `SELECT id FROM tags WHERE name = ?`。並行呼び出しでも 1 行に収束
- タグ名の導出は §5 の純関数（`説明会${cohort}_申込` 等）。設定で変更可能にしない（Phase 1 §5-2「タグ名の管理」）

### 2.3 同期設定・期設定・同期状態（account_settings — 判断 #1）

migration 不要。既存 `account_settings`（UNIQUE(line_account_id, key)）に 2 キー:

| key | 値（JSON） | 意味 |
|---|---|---|
| `juku_seminar_sync_config` | `{ "cohorts": [{ "cohort": "202610", "from": "2026-08-01T00:00:00.000+09:00", "to": "2026-12-01T00:00:00.000+09:00" }] }` | **このキーを持つ OA が同期の取り込み先**（Phase 1 §6-2 の同期設定契約 — 1 組の URL/TOKEN は 1 OA に対応）。期設定（cohort の [from, to)）も同居 |
| `juku_seminar_sync_status` | `{ lastSuccessAt, lastErrorAt, lastError, lastCounts, partialCursor, partialUpdatedSince, scanStartedAt }` | 診断 sync の `juku_diagnosis_sync_status` と同型 + 件数記録（要件 H）+ **部分完走の走査状態 3 欄**（§4 手順 3 — `scanStartedAt` は走査列の最初の実行の開始時刻。これが無いと複数 tick 後の完走時に lastSuccessAt へ書く値が失われる）。`lastCounts = { fetched, created, updated, invalid, unassigned, integrity }` |

- **設定 API**: `PUT /api/juku/seminar-sync-config` ★（body: `{ lineAccountId, cohorts: [...] }`）。保存時検証: ①from/to は JST オフセット付き ISO・from < to ②**期間の相互重複と cohort 重複を拒否**（半開区間 [from, to) で判定 — Phase 1 §6-2）③lineAccountId が `line_accounts` に実在すること ④**別 OA に config キーがあれば 409**。GET は dashboard API 応答に同梱
- **④の「1 取り込み元 = 1 OA」は書き込み自体で原子化する**（SELECT → 保存の 2 手では並行 PUT が両方成功し得るため）: `INSERT INTO account_settings (…) SELECT … WHERE NOT EXISTS (SELECT 1 FROM account_settings WHERE key='juku_seminar_sync_config' AND line_account_id != ?)` の条件付き単文 + `ON CONFLICT (line_account_id, key) DO UPDATE`（同一 OA の更新はガード不要で常に通る）。`meta.changes = 0` なら 409
- **設定のライフサイクル**: `cohorts: []` の PUT を許容する（同期は継続するが全行 `cohort = NULL` になり警告帯で可視化 — 実質の無効化）。**OA の移管は「旧 OA へ cohorts: [] を PUT → 手動でキー行を削除（運用手順として PR 説明に記載）→ 新 OA へ PUT」の順**。value の JSON parse に失敗した場合は**未設定と同じ扱い**（同期 no-op + ダッシュボードに設定破損の警告帯。500 にしない）
- 同期は「env 2 つ（§4）と config キーの両方が揃った OA」だけを対象にする。どちらか欠け = no-op（sync_status キーも作らない — 診断 sync :178 と同じ縮退）
- `juku_seminar_sync_status` の CAS 書き込みは診断 sync :137-159 の写しに **世代の単調条件を加える**（再試行ループ内で判定。scanStartedAt = 自分の走査世代。継続走査でなければ syncStartedAt）:
  - **完走**: `scanStartedAt >= 保存済み max(lastSuccessAt, scanStartedAt)` のとき適用（lastSuccessAt = scanStartedAt を書き部分状態 3 欄をクリア）
  - **部分完走**: `scanStartedAt >= 保存済み scanStartedAt` **かつ `scanStartedAt > 保存済み lastSuccessAt`（強い不等号）** のとき適用。等号を許すと、**同じ partialCursor を読んで走り出した同一世代の並行継続が、片方の完走後に部分状態を再導入できる**（完走が lastSuccessAt = scanStartedAt を書いた後は、同世代の部分書き込みは強い不等号で必ず拒否される）
  - **失敗記録**（lastErrorAt / lastError）: 世代条件なしで常に書いてよい（チェックポイントに影響しない）
  - この規則により、古い並行実行はどの経路でも新しい状態を巻き戻せない。`lastCounts = { fetched, created, updated, invalid, unassigned, integrity }`

### 2.4 共有型と db ヘルパー

- `packages/shared/src/juku-funnel.ts` **新設**（凍結済み `juku.ts` は触らない）+ `packages/shared/src/index.ts` に export 追加。camelCase: `JukuSeminarRegistration` / `JukuFunnelStage` / `JukuFunnelMilestone` / `JukuSeminarSyncConfig` / `JukuSeminarSyncStatus` / `JukuDashboardResponse`（§7 の応答型一式）/ `JukuSeminarIntegrityEvent`
- `packages/db/src/juku-seminar.ts` **新設** + `packages/db/src/index.ts` に export 追加:
  - `upsertJukuSeminarRegistrations(db, accountId, rows)` — 単調 upsert（§4 要件 B）。既存行の一括 SELECT（external_id を **50 個ずつ**の IN でチャンク — **D1 の 1 クエリ最大 100 bind 制約**のため。line_account_id 1 個 + external_id 50 個 = 51 bind で余裕を残す。100 個/IN は 101 bind で SELECT 自体が失敗する）→ TS で新旧比較（入力が読取値以下なら棄却。**内容が同一でも `source_updated_at` が進んでいれば watermark のみ更新する**（同じ read 値 CAS の 1 文）— 完全同一（watermark も同値）の行だけ無書き込み。内容同一を理由に watermark を古いまま残すと、後着した中間時刻の payload が read 値 CAS を通って最新状態を上書きし、source 側がそれ以上更新されない場合に**恒久乖離**する（要件 B 違反））→ `INSERT OR IGNORE` + **`UPDATE ... WHERE line_account_id=? AND external_id=? AND source_updated_at = ?(SELECT で読んだ値)` の read 値 CAS**（0 行 = 読み直して差分再計算・再試行 ≤3 回 — **§4 手順 5 が正。`< 入力値` 比較の実装にしないこと**（中間状態からの integrity 欠落が再発する））を `db.batch()` で適用。**戻り値に新旧差分（integrity 事象の材料）と実行文数を含める**（§4 の文数予算管理）。既存 `upsertJukuDiagnosisResult`（`juku-diagnosis.ts:46-77`）は **CONFLICT 時に無条件 UPDATE で単調性ガードを持たないため流用しない**（新規に書く）
  - `listJukuSeminarRegistrations` / `updateJukuSeminarCohorts`（一括再導出の適用）/ `resolveJukuSeminarFriends`（(line_user_id, line_account_id) 一致の friend を埋める — Phase 1 §6-2 の両一致規律）/ `setJukuSeminarIntegrityError` / `clearJukuSeminarIntegrityError`
- `packages/db/src/juku-milestones.ts` **新設** + export 追加:
  - `observeJukuMilestones(db, entries)` — 通常観測。`INSERT ... ON CONFLICT (line_account_id, cohort, stage, subject_key) DO UPDATE SET reached_at=excluded.reached_at, reached_on=excluded.reached_on, updated_at=... WHERE excluded.reached_at < juku_funnel_milestones.reached_at`（**より早い値でのみ更新** — Phase 1 §6-2）
  - `rederiveJukuMilestones(db, accountId, targets)` — 訂正追随（§6）。targets = 影響を受けた (cohort, stage, subject_key) の集合。現在の根拠から再計算し、根拠なし = DELETE / 根拠あり = reached_at を最早値へ**上書き**（遅い方向も可 — Phase 1 §6-2 の明示的例外）
  - `aggregateJukuDailySeries(db, accountId, cohort, range)` — `GROUP BY stage, reached_on`
- `packages/db/src/tags.ts`: `ensureTagByName` 追加（§2.2）
- `packages/db/src/juku-funnel-dashboard.ts` **新設**: §7 の KPI 集計クエリ群（関数単位で分け、テストで直接叩けるようにする）

## 3. 変更ファイル一覧（必須要素①）

### 新規

| ファイル | 内容 |
|---|---|
| `packages/db/migrations/055_juku_funnel.sql` | §2.1 の 3 テーブル |
| `packages/db/src/juku-seminar.ts` / `juku-milestones.ts` / `juku-funnel-dashboard.ts` | §2.4 |
| `packages/shared/src/juku-funnel.ts` | §2.4 |
| `apps/worker/src/services/juku-seminar-sync.ts` | §4 の同期ジョブ本体 |
| `apps/worker/src/services/juku-funnel-tags.ts` | §5 のタグ基盤（名前導出・完了保証付き付与・自己修復・intake から抽出した refire ヘルパー） |
| `apps/web/src/app/juku/dashboard/page.tsx` | §8 の画面 |
| `apps/web/src/components/juku/funnel-bar.tsx` / `daily-chart.tsx` / `dashboard-cards.tsx` / `seminar-session-table.tsx` / `sync-health-banner.tsx` / `cohort-config-panel.tsx` | §8（描画はライブラリ追加なし — 依存方針は Phase 1 の決定） |
| `apps/web/src/components/juku/dashboard-logic.ts` + `dashboard-logic.test.ts` | 表示ロジックの純関数（「—」判定・注記条件・SVG 座標変換・日付軸生成） |
| テスト（同階層）: `juku-seminar-sync.test.ts` / `juku-funnel-tags.test.ts` / `juku-milestones.test.ts`（packages/db 側は worker テストから間接検証） / `juku-dashboard-routes.test.ts` | §13 のテスト計画 |

### 変更

| ファイル | 変更 |
|---|---|
| `packages/db/bootstrap.sql` / `bootstrap-meta.json` | §2.1 の再生成（**schema.sql は変更しない** — §2.1） |
| `packages/db/src/index.ts` / `packages/shared/src/index.ts` / `packages/db/src/tags.ts` | §2.4 の export / ヘルパー追加 |
| `packages/db/src/juku-applications.ts` | `applyJukuTransition`（:323）と bulk 用の同型関数のバッチ文リストに pending INSERT（friend 紐づけ済みのときのみ）を追加できるよう拡張（§5.3。既存文・`WHERE EXISTS` 条件化規則は不変） |
| `apps/worker/src/services/juku-intake.ts` | ①`refireTagChange` / `ensureTagScenarioEnrollment` を `juku-funnel-tags.ts` へ抽出し import に差し替え（挙動不変）②`reconcileDuplicates` の分類部を純関数 `classifyJukuDuplicates` として抽出（挙動不変 — 自己修復が「未分類応募の誤有効判定」を避けるための共有 — §5.4）③新規項目 `funnel_tag`（`塾<期>_応募` の付与 — §5）と `milestone`（`applied` の観測 — §6）を `run()` 列に追加（`JukuIntakeStep` に 2 値追加。既存項目の順序・挙動は不変） |
| `apps/worker/src/routes/juku.ts` | ①遷移成功後のタグ付与フック（transition / bulk-transition — §5）②link-friend / unlink-friend への milestone 追随 + 遡及タグ（§6）③`GET /api/juku/dashboard`（§7）④`PUT /api/juku/seminar-sync-config`（§2.3）⑤integrity 応答への `seminar` 追加 + 解消 API（§10） |
| `apps/worker/src/routes/friends.ts` | `tagIdsAll` / `tagIdsNone` の複合絞り込み（§9。既存 `tagId` 不変） |
| `apps/worker/src/index.ts` | 6h tick ブロック（:968-986）に seminar sync + タグ自己修復の呼び出しを追加 |
| `apps/worker/src/services/juku-diagnosis-sync.ts` | 自動紐づけ成功時に `診断_受診済み` を付与（§5。linkJukuDiagnosis 成功後 1 呼び出し） |
| `apps/web/src/lib/api.ts` | `api.juku.dashboard` / `api.juku.seminarSyncConfig` / `api.juku.integrity`（seminar 解消）/ friends の複合絞り込みパラメータ |
| `apps/web/src/components/layout/sidebar.tsx` | 塾セクション先頭に「集客ダッシュボード」（owner/admin のみ） |
| `apps/web/src/app/friends/page.tsx`（友だち一覧画面） | 複合タグ絞り込み UI + URL パラメータ読み取り（lineAccountId 優先を含む — §9） |
| `apps/web/src/components/juku/integrity-error-list.tsx` | 説明会 integrity セクション + 解消操作の追加（§10） |
| `apps/web/src/app/juku/page.tsx` | `?panel=integrity` クエリで整合エラーパネルを開く導線契約（§8） |
| `apps/webhook-relay/src/index.ts` + `src/index.test.cjs` + `sync-secrets.sh` | 4 本目の転送先（§11） |
| `.github/workflows/deploy.yml` | deploy-webhook-relay job の pre/post Sync steps に `MAGINAVI_WEBHOOK_URL` を追加（§11） |
| `apps/worker/src/middleware/auth.ts` | 変更なし（新規 API はすべて既定 Bearer + requireRole。公開ルート追加なし） |

### secrets（デプロイ規律 — GitHub Secrets SSOT）

worker: `MAGINAVI_EXPORT_URL` / `MAGINAVI_EXPORT_TOKEN` — **worker 本体の secrets は CI 同期の仕組みが無く手動 `wrangler secret put`**（CLAUDE.md の既存運用。手順を PR 説明に記載）。webhook-relay: `MAGINAVI_WEBHOOK_URL` — CI が GitHub Secrets から同期（§11 の deploy.yml + sync-secrets.sh の 2 箇所変更）。いずれも**未設定のまま先行デプロイして無害**（no-op / 転送スキップ）。

## 4. 同期ジョブ `juku-seminar-sync.ts`（Phase 1 §6-4 要件 A〜I の実装割り付け）

エントリ `syncJukuSeminarRegistrations(db, env, options?)`。診断 sync と同じく `options.fetcher`（fetch の注入）と `options.now` をテスト用に持つ。

**前提解決**: `MAGINAVI_EXPORT_URL` / `MAGINAVI_EXPORT_TOKEN` と `juku_seminar_sync_config` キーを持つ OA。いずれか欠け → `{ skipped: true }`（DB・settings に触らない）。config キーが複数 OA にあれば設定エラーとして同期失敗（lastError 記録・チェックポイント据え置き）。

**実行順**（1 実行 = 1 OA）:

1. `syncStartedAt = now` を先に取る（**チェックポイント値** — 要件 H / Phase 1 §5-3 ③）
2. 取得窓: 前回が部分完走なら**保存済み `partialCursor` で再開**（手順 3）。それ以外は `updated_since = lastSuccessAt − 1h`（成功記録なしなら**パラメータ省略 = 全量**）— 要件 A
3. ページループ: `limit=500` で取得し `next` カーソルを辿る（後続要求は cursor 単独）。4xx/5xx・JSON 不正は失敗扱い。400 の cursor 無効は cursor を捨てて取り直し（Phase 1 §5-3 ⑥ — 同一実行内で 1 回だけ。**保存済み `partialCursor` が 400 になった場合は `partialUpdatedSince` を `updated_since` にして窓を張り直す** — fallback は既読ページを再走するが、再走行の書き込みは完全同一（watermark 込み）の行を書かない比較で文数をほぼ消費しないため、文数予算（下記）内で前回より先へ進める。**fallback で partialUpdatedSince が前回から前進しないまま部分完走を繰り返した場合は lastError に「resume stalled」を記録**して人に渡す — これ以上は受容残余）。**ループの打ち切りは文数予算で行う（判断 #8）**: 消費文数が共有予算（§4 末尾 — juku ブロック計 700）から 1 ページ分の最悪値（≈511 文）を引いた閾値を超えたら、**そこまでの取り込みを確定した上で部分完走として終了**する（ページ数上限 60 は fetch 側の暴走安全弁として併置） — sync_status に `{ partialCursor: 最後に受け取った next, partialUpdatedSince: 最終処理行の source_updated_at, scanStartedAt: この走査列の最初の実行の syncStartedAt（継続中は引き継ぐ） }` を保存し、`lastSuccessAt` は据え置く。**再開は cursor そのもので行う**（`partialUpdatedSince` 単独だと、同一 updatedAt の行が 40 ページを超えたとき毎回同じ先頭に戻り恒久到達不能 — cursor は (updatedAt, id) 位置を内包する）。**`next = null` まで完走した実行だけ**が `lastSuccessAt = scanStartedAt` を書いて部分状態 3 欄を消す（走査中の更新は updatedAt が現在時刻へ進むため、scanStartedAt − 1h を起点とする次回窓に必ず入る）
4. **応答検証**: 行単位で ①必須フィールドの非 null（Phase 1 §5-3 ①）②`status` が 3 値のいずれか ③日時フィールドが ISO 8601 オフセット付きとして parse 可能（`sessionDate` は YYYY-MM-DD）④id 系が非空文字列、を検証する。**違反行が 1 件でもあれば当該同期は失敗**（正常行の upsert は行った上で `lastSuccessAt` を進めず、lastError に行 id と理由を記録）— スキップして進めると、その行の source が再更新されない限り次回窓から漏れて**永久に欠落**するため。契約違反は maginavi 側の修正で自然回復する
5. **単調 upsert + integrity 検知の原子化**（要件 B・G）: §2.4 の `upsertJukuSeminarRegistrations`。既存行の SELECT → TS で新旧比較（入力の updatedAt が読んだ `source_updated_at` 以下なら棄却 = 単調性）→ **行の内容更新と `integrity_error` の追記を同一 UPDATE 文で行う**。条件は **`WHERE line_account_id=? AND external_id=? AND source_updated_at = ?(SELECT で読んだ値)` の read 値 CAS** — `< 入力値` の比較だけだと、同じ旧値を読んだ並行実行が t1 → t2 と順に成功したとき、後着が t0→t2 の比較で **t1 で観測済みの中間状態からの訂正（参加後退など）を検知しない**まま上書きする。**0 行 = 別の実行が先に進めた**ので、当該行を読み直して差分を再計算し再試行する（上限 3 回。integrity の偽検知・欠落の両方をこれで防ぐ）。追記は **SQL 側の JSON append** — `integrity_error = json_insert(COALESCE(integrity_error, '[]'), '$[#]', json(?1), '$[#]', json(?2), …)` と**イベント数ぶんの path/value ペアを並べる**（json_insert は複数ペアを順に適用する。**1 ペア固定にしない** — 同一更新で attended_regression と line_user_id_changed と tombstone が同時成立し得るため、単要素 append では必須イベントが欠落する）。TS で組んだ配列全体の代入にしない（stale read の上書き消去防止）。更新後にクラッシュしても検知済み事象は行に残る。挿入時 `synced_at = syncStartedAt`・**cohort は INSERT 時に config から算出して書く**（初回割り当てを手順 6 の「変更」と誤検知しない）。検知する事象（JSON 配列。形: `[{ type: 'attended_regression'|'line_user_id_changed'|'tombstone'|'cohort_moved', detail: {...}, detectedAt }]`）:
   - 参加後退: 旧 attended_at 非 null → 新 null（status のみの変化は対象外 — Phase 1 §5-3 ①）。detail に旧値 + status 変化の併記。**milestone の再導出は行わない**（状態変化 — 過去不変。§6）
   - line_user_id 変更: 旧 ID・新 ID・旧 friend_id を記録。**当該行の friend_id はこの UPDATE で NULL に戻し、手順 7 の再解決対象にする**（friend_id IS NULL のみを対象とする通常解決だけでは旧人物に紐づいたまま残るため）。旧 friend のタグは残す
   - tombstone 出現（deleted_at null → 非 null）: 記録条件は「**(a) その行の人（friend 解決済み）が当該 cohort の説明会タグを持つ、または (b) その行が milestone の根拠だった**」の OR（Phase 1 の「タグまたは milestone の根拠」契約 — milestone 変化だけを見るとタグ根拠の行を取りこぼす）。**(b) は検知時にその場で直接判定する**: 当該 (line_user_id, cohort) の milestone 現値と、tombstone 反映後の残存有効行から再計算した値を比較し、変化・消失するなら根拠だったとみなす（手順 8 の再導出に判定を依存させない — 手順 8 の対象は「integrity_error を持つ行」なので、依存させると「記録するか」の判定が「記録済みか」に依存する循環になる）
   - cohort_moved: **保存済み行の cohort が別値または NULL へ変わったときのみ**（手順 6。NULL → 値の初回割り当て・期設定追加による復旧は事象ではない）
6. **cohort 全行再導出**（要件 C）: 保存済み全行の cohort を config の [from, to) から再計算し、変化行を一括 UPDATE（integrity 追記も同文 — 手順 5 と同じ原子化）。**UPDATE 条件も手順 5 と同じ read 値 CAS**（`AND source_updated_at = ?(読んだ値) AND cohort IS ?(読んだ値)`。0 行 = 先行した実行が行を進めた = 読み直して再計算） — 条件なしだと古い並行実行が、新しい source 行から再導出済みの cohort を後着で上書きする。**加えて、各 UPDATE 文の WHERE に config 値の一致検査をサブクエリで含める**: `AND (SELECT value FROM account_settings WHERE line_account_id = ? AND key = 'juku_seminar_sync_config') = ?(同期開始時に読んだ生値)` — 文単位で原子的に検査されるため、「事前の読み直し確認 → UPDATE」の 2 手の間に PUT と新 config の再導出が完了しても、旧 config を握った実行の上書きは 0 行になる（TOCTOU なし。次 tick の再導出が新 config で必ず走る — 要件 C）
7. **遡及 friend 紐づけ**（要件 D）: `friend_id IS NULL` の全行（今回分に限らない。手順 5 で NULL 化した line_user_id 変更行を含む）を (line_user_id, line_account_id) 両一致で解決
8. **milestone 観測 + 訂正追随**（要件 I）: 全有効行（deleted_at IS NULL・cohort 非 null）から (line_user_id, cohort) ごとに `min(registered_at)` → `seminar_registered`、`min(attended_at)`（非 null のみ）→ `seminar_attended` を `observeJukuMilestones` で観測（friend 解決不要 — Phase 1 要件 I）。**訂正追随は「未解消の integrity_error を持つ行」から再導出 target を生成して毎回 `rederiveJukuMilestones` にかける**（帰属訂正 3 事象のみ。attended_regression は対象外）。**target は行の現在値だけでは足りない** — 旧キー側（移送元）の milestone は現在の行からは辿れないため、**各イベントの detail に検知時点の line_user_id と cohort（旧・新の両方）を必ず記録し、target は「当該行の未解消イベント全体と現在値に現れる line_user_id 値の集合 × cohort 値の集合（**NULL は除外** — milestone の cohort は NOT NULL で、期未割り当ては milestone を持たない）の直積 × 説明会 2 stage」で生成する** — 個別イベントからの単純生成だと、line_user_id と cohort が同時（または未解消のまま順次）に変わったとき `旧ID × 旧cohort` の組が和集合から漏れて移送元が残る。直積は過剰生成になり得るが、再導出は決定的・冪等なので無害。値 → NULL の cohort_moved は「旧 cohort 側の再導出」だけが意味を持ち、期未割り当て行の ID 訂正は cohort 値集合が空なら target なし（milestone が元々存在しない）。integrity_error が行に永続化されているため、再導出前にクラッシュしても次回同期が同じ行から再導出する（再導出は現在状態からの決定的再計算で冪等 — 二重実行無害）
9. **チェックポイント**（要件 H）: 完走時のみ `lastSuccessAt = scanStartedAt`（継続走査が無ければ = 手順 1 の syncStartedAt） + `lastCounts` を CAS 記録し部分状態 3 欄をクリア（§2.3 の単調条件付き。対象 OA は config を持つ 1 OA のみ）。部分完走は走査状態 3 欄（partialCursor / partialUpdatedSince / scanStartedAt）のみ更新。失敗時は lastErrorAt / lastError のみ

**タグの自己修復は同期の中では呼ばない**: `runJukuFunnelTagSelfHeal`（§5.4）は 6h tick が**同期とは独立に毎回**呼ぶ（判断 #15）。同期 env / config が未設定でも応募・診断由来のタグ修復と pending 回収は動き、設定済みでも同一 tick 内で二重実行されない。tick の順序: ①seminar sync（設定時のみ）②self-heal（常時）③既存の診断 sync・draft purge（従来どおり）。

**サブリクエスト予算**（Workers 上限 1000/実行。**保守的仮定: `db.batch` 内の各 SQL 文が個別に 1 とカウントされる** — v1 の重複検知 cron が「1k-subrequest 予算で 1k+ 件のバックログを掃けない」と実測している（`index.ts:989-991` のコメント）ため、batch=1 の楽観算術は採らない）:

- 1 ページの消費 = fetch 1 + 既存行 SELECT（50 id/IN で ≤10 文）+ **変更行のみ**の書き込み文（最悪 500）。定常（変更ゼロ〜数十行）は ≈11〜60 文/ページ、初回全量は ≈511 文/ページ
- **予算は「juku ブロック全体で 1 個の共有カウンタ」として管理する（判断 #8）**: 同一 scheduled invocation には既存 cron 群（配信・booking / event-booking expirer・診断 sync・draft purge）が同居するため、同期と自己修復が別々に予算を持つと合算で 1000 を超える。**juku ファネル分の総予算 = 700**（既存 cron 群に 300 を残す）を 1 つのカウンタで共有し、**同期（手順 2〜9 のすべての文 — 手順 6 の cohort UPDATE・手順 8 の milestone 文を含む）→ 自己修復（pending 回収・reconcile・タグ付与・applied 調整）の順に消費**する。各段は開始前に残余を確認し、同期は残余 < 1 ページ最悪値（≈511）で部分完走（partialCursor — 手順 3）、自己修復のタグ付与は `attachTagAndFireSideEffects` 1 回 ≈ 4〜5 文として **min(100 件, 残余 ÷ 5)** で打ち切り、残りは次回 tick に持ち越す（打ち切り件数はログに出す — silent cap にしない）。pending 回収・reconcile・applied 調整も同カウンタから引く（それぞれ実行前に残余確認・不足なら次回へ）
- 定常では 40 ページ相当も 1 invocation で回り、初回全量（数百行 = 1〜2 ページ）+ 初回 backfill の付与も 2〜3 tick で収束する。万行級の backfill だけが複数 tick に分かれる（契約 ⑦ の規模外。partialCursor と持ち越しが毎回確実に前進させる）

## 5. タグ基盤 `juku-funnel-tags.ts`（Phase 1 §5-2 契約 1〜3 の実装）

### 5.1 名前導出（純関数）

```
seminarTagNames(cohort)  → { 申込: `説明会${cohort}_申込`, 参加: `説明会${cohort}_参加`,
                             不参加: `説明会${cohort}_不参加`, キャンセル: `説明会${cohort}_キャンセル` }
jukuTagName(cohort, stage) → `塾${cohort}_応募` | `塾${cohort}_当選` | `塾${cohort}_補欠`
                           | `塾${cohort}_受講確定` | `塾${cohort}_辞退` | `塾${cohort}_落選`
                           | `塾${cohort}_入金済み`   // 付与は決済実装フェーズ。名前導出だけ本書で確定
                                                      // (決済仕様書 §6-4 が本関数を呼ぶ契約 — Phase 1 §11-1)
DIAGNOSIS_TAG = '診断_受診済み'   // cohort 非依存
```

### 5.2 完了保証付き付与 `attachFunnelTag(db, friendId, tagId, push?)`（契約 2 — 判断 #4）

`attachTagAndFireSideEffects` は INSERT（:24-31）と副作用発火（:34-54）の間で落ちると、再実行が added=false（:32）で終わり**副作用が永久に欠落する**。pending 台帳で包んで完了を独立保証する:

1. `INSERT OR IGNORE INTO juku_tag_effect_pending (friend_id, tag_id, tag_preexisted) SELECT ?, ?, EXISTS(...)`（意図の先行記録 — `tag_preexisted` は同文内で原子確定 §2.1。遷移バッチ同梱の INSERT も同形）。`meta.changes = 0` = **自分より前から pending が残っていた**（`existedBefore`）
2. `attachTagAndFireSideEffects(db, friendId, tagId, push?)` を呼ぶ
3. 後始末:
   - `added=true`: 発火まで完走 → pending を DELETE
   - `added=false` かつ **`existedBefore=false`**: タグは別経路で付与済みで、自分が作った pending に保証すべき残作業は無い → **pending を静かに DELETE**（refire しない）。これを消さないと、定常状態への再付与呼び出し（再遷移・bulk 等）が残した pending を自己修復が refire し、**同一状態で `tag_change` が再発火して契約 1 が破れる**
   - `added=false` かつ **`existedBefore=true`**: 前回実行の未完了の可能性 → **pending を残して戻る**（補償はシングルランナーの自己修復 §5.4 だけが行う。インライン refire は同時呼び出しの処理中 pending を誤補償し得るためしない）

**事前 claim モード**: 遷移経路（§5.3）は pending INSERT を遷移バッチに同梱するため、`attachFunnelTag` は手順 1 を再実行せず、**呼び出し側がバッチの当該文の `meta.changes` から得た `existedBefore` を引数で受け取る**（`{ claimed: { existedBefore } }`）。バッチの INSERT OR IGNORE が changes=1 なら「自分が作った pending」（= existedBefore=false — 再遷移でタグ既存なら手順 3 の静かな DELETE）、changes=0 なら「以前からの残置」（= existedBefore=true）。**この区別をしないと、バッチが先に pending を作る遷移経路では常に existedBefore=true 判定になり、既存タグへの再遷移が pending を残して自己修復の refire（契約 1 違反）を再発させる**。
- **残余リスク（受容）**: 発火直後・DELETE 前に落ちると自己修復の refire で `tag_change` が 2 回発火し得る（at-least-once）。厳密 1 回は外部発火の取消不能性ゆえ構造的に不可能で、v1 実装契約（intake の tag_event 補償 :119-159）が受容したのと同じ水準。**シナリオ登録は** `ensureTagScenarioEnrollment` の存在チェックで**二重登録されない**
- 呼び出し側の失敗の扱い: intake は `run('funnel_tag', ...)` で integrity_error に記録（retry 経路も既存のまま効く）。遷移・同期・診断は失敗しても本処理を巻き戻さない（pending + 自己修復が完遂を保証）

### 5.3 付与ポイント（契約 3 — 全経路に適用）

| 経路 | 実装点 | 付与タグ |
|---|---|---|
| 説明会同期 | 自己修復（§5.4 — 6h tick から同期と独立に呼ぶ） | 説明会 4 種（人 × 期の条件は Phase 1 §5-2 の表・規則 1〜10 が正） |
| 応募 intake | `runJukuIntake` の新項目 `funnel_tag`（既存 `tag_insert`（form 設定タグ）とは別 — 2 本立ての Phase 1 決定）。**実行条件: 同一実行内で `duplicate` 項目が成功し、reconcile 後に application を再読込して `duplicate_kind IS NULL` のときのみ**（現行 intake は duplicate 失敗後も続行し、判定前に読んだ application を使い続けるため、条件を付けないと重複応募へ不可逆に付く）。**記録の区別**: `duplicate` 項目が**失敗**したときだけ failures（pending steps）に記録して retry で解消する。再読込の結果が**重複（duplicate_kind 非 NULL）なら対象外として正常スキップ**し、failures に**記録しない** — 記録すると正常な重複応募が解消不能な integrity_error として恒久的に残る | `塾<期>_応募` |
| 選考遷移 | `routes/juku.ts` transition ハンドラ: ①`ensureTagByName` で tag id を**事前解決** ②**遷移バッチに `INSERT OR IGNORE juku_tag_effect_pending` を同梱**（状態変更と意図の記録を原子化 — バッチ後・pending 前にクラッシュすると、当選のように後の状態から復元できない経験タグが永久に失われるため。**friend 未紐づけの応募では pending を積まない** — 経験の記録は同バッチの activity_log が担い、後日の紐づけ時に遡及付与される）③バッチ成功（changes>0）後に `attachFunnelTag` を**事前 claim モード**（§5.2 — バッチの pending INSERT 文の `meta.changes` を `existedBefore` として渡す）で完遂。bulk-transition は**適用行ごと**に同じ 3 手（途中 409 停止時は適用済み分だけ付く — 未適用分はタグも付かないので整合）。**タグ・milestone の失敗で 500 を返さない**: 遷移本体のコミット後の副作用失敗は応答 `warnings[]` に載せて 200（再試行は競合を招くだけ。完遂は pending + 自己修復が保証） | accepted・promoted → `_当選` / waitlisted → `_補欠` / confirmed → `_受講確定` / withdrawn → `_辞退` / rejected → `_落選`（**遷移先ベース** — confirmed へ直接任意遷移した場合に `_当選` は付けない） |
| 遡及紐づけ | link-friend: 紐づけ + 重複再判定の完了後に **application を再読込し、`duplicate_kind IS NULL` のときのみ**（現行 link-friend は再判定失敗でも紐づけ自体を成功扱いするため、確認なしだと無効応募へ付く） | `塾<期>_応募` + **到達済みの全段のタグ**。到達段は現在 status の含意（§5.4 と同一）に加え、**`juku_activity_log`（kind='status'。遷移バッチと同一トランザクションで記録済み — v1 実装契約 §4.2）から当該応募の遷移履歴を読んで導出する** — 未紐づけのまま当選 → 辞退が済んだ応募でも、紐づけ時に `_当選` を復元できる（現在状態だけでは導出不能） |
| 診断同期・手動紐づけ | `juku-diagnosis-sync.ts` の `linkJukuDiagnosis` 成功後（linked=true 時）+ `routes/juku.ts` の diagnosis link API 成功後。紐づけコミット〜pending INSERT 間のクラッシュは**現在状態から導出可能**（紐づけ済み結果が残る）ため自己修復が回収する — 遷移タグのようなバッチ同梱は不要 | `診断_受診済み` |
| 決済 | **本書のスコープ外**（決済実装仕様書が §5.1 の名前導出と本節の付与関数を呼ぶ形で後続 — Phase 1 §11-1） | `塾<期>_入金済み` |

### 5.4 自己修復 `runJukuFunnelTagSelfHeal(db, push?)`（規則 10・backfill・要件 E/F・pending 回収）

**6h tick が同期と独立に毎回呼ぶ**（§4 末尾 — env / config 未設定でも応募・診断分と pending 回収は動く）。**現在状態から導出できるタグ**を全量再導出して不足分だけ付与（剥奪はしない）:

1. **stale pending の回収**（作成から 30 分超 — 処理中の並行実行を誤って補償しないための閾値）: 各行につき `attachTagAndFireSideEffects` を呼び、`added=true` ならそのまま完了（**タグ INSERT 前にクラッシュした意図の完遂** — refire だけでは付与漏れが残る）。`added=false` の場合は **pending の `tag_preexisted` で分岐**する: **`tag_preexisted=1`（claim 時点でタグが既にあった = 定常状態への再付与の残骸）なら refire せず静かに DELETE** — 無条件 refire だと、既存タグへの再付与呼び出しが claim 直後に停止した残骸を「未完了」と誤認し、同一状態で `tag_change` を重複発火する（契約 1 違反）。**`tag_preexisted=0`（意図の後にタグが生まれた = 自分の付与が途中で落ちた可能性）なら `refireTagChange` + `ensureTagScenarioEnrollment` で補償**（**シナリオ登録前クラッシュもここで回収**。別経路が完遂済みのタグを refire する at-least-once の残余は §5.2 記載のとおり受容）。最後に pending を DELETE
2. `juku_seminar_registrations`（deleted_at IS NULL・cohort 非 null・friend 解決済み）→ 説明会 4 種
3. `juku_applications`（friend 解決済み）のうち**有効と分類される応募** → `_応募` + **到達済み status 集合**から段タグを導出する。**有効判定は保存済み `duplicate_kind` を信用せず、reconcile と同じ規則で毎回計算した分類を使う**（`reconcileDuplicates` の分類部を純関数 `classifyJukuDuplicates` として抽出し共有 — §3。intake の応募作成後・reconcile 前にクラッシュした応募は `duplicate_kind = NULL` の**未分類**であり、保存値をそのまま有効とみなすと、後で重複と確定する応募へ剥奪不能な段タグと誤った applied milestone を残す）。**計算分類と保存値が食い違う (friend, cohort, round) グループには既存の `reconcileDuplicates` を実行して保存値を修復する**（永続化 — 計算上の除外だけだと、保存値を参照する KPI・選考ボード・通知対象が未分類の重複応募を恒久的に有効扱いする。reconcile は冪等・全体再構成型（`juku-intake.ts:193-` — 手動解除の尊重込み）なので追加起動は安全）。到達集合 = 現在 status ∪ **`juku_activity_log`（kind='status'）の遷移履歴に現れた status**（履歴は遷移バッチと同一トランザクションで記録済み — v1 実装契約 §4.2 — なので取りこぼしがない）。マッピングは遷移先ベースと同一: accepted・promoted → `_当選` / waitlisted → `_補欠` / confirmed → `_受講確定`（**到達集合に accepted/promoted が無い confirmed 直行では `_当選` を導出しない**）/ withdrawn → `_辞退` / rejected → `_落選`。**これが遡及紐づけ・遷移タグの完了保証の最終防衛線** — link-friend のコミット後〜インライン付与前にクラッシュしても、次の tick が履歴から「当選 → 辞退済み」の `_当選` を復元する（現在状態だけの導出では不可能）。v1 実装以前に手 SQL で遷移した応募など activity log に無い経験だけが復元不能（Phase 1 §5-2 が許容した限界の残余）
4. `juku_diagnosis_results`（application_id 非 null）→ application 経由の friend に `診断_受診済み`（superseded を問わない — 経験の記録）
5. **applied milestone の全量調整**（§6 — 観測 + 根拠喪失の削除）
6. 手順 2〜4 の導出集合と既存 friend_tags の差分だけ `attachFunnelTag` で付与（定常状態では 0 件 = 契約 1）。**1 tick の新規付与は 100 件で打ち切り・残りは次回**（§4 の予算。打ち切りはログに件数を出す）

`payments` は決済実装フェーズで導出元に加わる（本書では実装しない — 判断 #12）。

## 6. milestone の訂正追随（Phase 1 §6-2 の規則の実装 — 判断 #3）

**根拠は列に持たず、影響 subject の再導出で追随する**。Phase 1 の移送・統合・維持 + 再導出・削除の 4 規則は、「影響を受けた (cohort, stage, subject) を現在の有効な根拠から再計算する」1 操作に畳める:

- `rederiveJukuMilestones(db, accountId, targets)`: 各 target について、現在の根拠（seminar_* = 当該 line_user_id × cohort の `deleted_at IS NULL` 行の min(registered_at) / min(attended_at)、applied = 当該 friend_id × cohort の有効応募の min(form_submissions.created_at)）を再計算し:
  - 根拠なし → milestone を DELETE（根拠喪失の削除 / 移送元の消込み）
  - 根拠あり → reached_at / reached_on を再計算値へ上書き（再導出 — 「より早い値のみ」の明示的例外）
- **トリガは帰属訂正のみ**: seminar 系は line_user_id_changed / tombstone / cohort_moved の 3 事象。対象 subject の特定は「**未解消の `integrity_error` を持つ行**」から行う（§4 手順 8 — 行に永続化された台帳。再導出前にクラッシュしても次回同期が同じ行から再導出する。冪等なので二重実行無害）。**attended_regression では再導出しない**（状態変化 — 参加 milestone は過去のまま維持。Phase 1 §4-4 の不変条件）。ただし帰属訂正の再導出はその時点の現在状態から再計算するため、併発した参加後退を結果的に反映することがある（Phase 1 §6-4 要件 I「帰属の訂正では訂正追随規則が優先」— 仕様どおり）
- **移送・統合は自然に成立する**: 訂正で新キー側に根拠が生まれれば通常観測（`observeJukuMilestones` — 早い値が残る = 統合）が記録し、旧キー側は再導出が消すか縮める。専用の「移送処理」は書かない
- **applied の記録経路**: ①intake の新項目 `milestone`（`funnel_tag` と同じ実行条件 — duplicate 判定成功 + 再読込で有効応募。reached_at = `form_submissions.created_at`）②link-friend 成功後の観測（同じ有効条件・提出日に遡る — Phase 1 §4-4）③unlink-friend 成功後の再導出（旧 friend_id の applied — 再紐づけなしの解除で根拠を失えば削除）
- **applied の全量調整（自己修復 §5.4 手順 5 — backfill と失敗回収を兼ねる）**: 毎 tick、3 点を調整する。(a) friend 解決済みの全応募のうち**計算分類で有効な応募**（§5.4 手順 3 と同じ `classifyJukuDuplicates` — 保存済み duplicate_kind ではない）を **friend × cohort ごとに集約して `min(form_submissions.created_at)` を先に求めてから**、**INSERT 専用の observe**（milestone が無ければ作る・**既存の reached_at は更新しない**）を実行。応募単位で逐次 observe しない — INSERT 専用のため先に処理された応募の日付が固定され、複数 round の応募を持つ人で後日の応募が先に来ると初到達日を恒久的に誤る（帰属チェック (c) は「集合に含まれない reached_at」しか直さないので、この誤りは (c) でも修正されない）。**導入前から存在する応募の backfill はこれが担う** — 無いと導入前の応募が日次系列へ永久に出ない。earlier-only 更新にしないのが要点: 正本再選定で古い応募が有効へ切り替わると、earlier-only では reached_at がその古い提出日へ動いてしまい「正本再選定では動かない」（状態変化の不変 — Phase 1 §4-4）と矛盾する。帰属訂正による統合で早い値を残す処理はインラインの observe（link-friend — こちらは earlier-only）と §6 の再導出が担う(b) 各 applied milestone のうち、subject の friend が当該 cohort に**応募を 1 件も持たない**（紐づけが完全に外れた）ものを DELETE (c) **帰属チェック**: milestone の `reached_at` が「現在その friend に紐づく応募（有効・重複マークを問わない）の提出日時の集合」に**含まれない**場合、その reached_at は解除済み応募由来（帰属訂正の取り残し）なので**残存する有効応募の最早値へ再導出**する（Phase 1 §6-2「維持する milestone の reached_at が訂正対象由来なら残存根拠の最早値へ再導出」の SSOT どおり — 受容残余にしない）。**正本再選定（重複マークの付け替え）では動かない**: マークが変わっても応募は friend に紐づいたままで、reached_at は集合に残るため (c) の条件に当たらない（状態変化は不変 — Phase 1 §4-4）。(b)(c) がインライン②③の失敗の回収網になる
- applied の cohort は応募に固定（v1 実装契約: submission が付いた form-settings の cohort/round は変更不可）のため、applied に cohort 移動は発生しない。期設定の変更で動くのは seminar 系のみ（§4 手順 6 → 再導出）

**友だち追加系列は milestone に記録しない**（`friends.created_at` から直接集計 — Phase 1 §4-4 の表）。

## 7. ダッシュボード集計 API

**`GET /api/juku/dashboard?cohort=&round=`** — `requireRole('owner','admin')`（Phase 1 §6-1 の権限。staff はサーバーで 403 — 判断 #5）。集計はすべてサーバー側（Phase 1 §6-3 の契約）。ルートの構造は既存の集計 API `GET /api/juku/applications`（`juku.ts:1003-1073` — resolveCohort → 集計 → c.json）を踏襲する。

**cohort セレクタの情報源（判断 #14）**: cohort は 2 情報源に分かれている — `resolveCohort`（`juku.ts:974-979`・`juku_form_settings` 由来 = 応募側）と同期設定（§2.3・説明会側）。ダッシュボードの cohort 一覧は**両者の和集合**（降順・既定 = 最新）とする。**`resolveCohort` は変更せず、dashboard 専用の `resolveDashboardCohorts` を新設する** — 共通関数を和集合化すると既存選考画面の既定 cohort が「説明会側にしか無い期」へ変わり得るため（既存挙動不変の回帰境界）。片側にしか無い期でも画面は開け、無い側のセクションは 0 件 / ゼロ状態として表示される。

**入力検証**: `cohort` が和集合に無い → 400。`round` が数値でない / 当該 cohort の `juku_form_settings` に無い → 400。

**OA スコープの検証**: まず**応募側 OA を確定する** — 当該 cohort の `juku_form_settings`（round 未指定なら全 round）の distinct `line_account_id` が **1 つ**ならそれが応募側 OA。**複数なら設定異常**として応募系・突合系の集計をすべて `null` にし、`health.multiAccountCohort = true` の警告帯（「この期の応募フォームが複数 OA に分かれています」）を出す — 認可・friend 解決が OA 単位である以上、複数 OA の応募を 1 本の数字に混ぜる正しい方法は存在しない（round 指定時はその round の OA 単数で同判定）。次にファネルの突合（KPI 5/9・バーの応募段以降）は「**応募側 OA と説明会側 OA（同期設定の OA）が一致する**」ことを前提にする。不一致（設定ミス）の場合は突合系の値をすべて `null` にし、応答 `health.accountMismatch = true` で警告帯を出す（別 OA のデータを 1 本のファネルに混在させない — friend 解決も OA 単位なので混在は誤帰属になる）。

応答（`JukuDashboardResponse`）:

```jsonc
{
  "cohort": "202610", "cohorts": [...],
  "round": null, "rounds": [1, 2],   // 当該 cohort の juku_form_settings から (round セレクタ用)
  "seminarLinked": true,             // 選択 cohort に juku_seminar_registrations の行が 1 件以上あるか
                                     // (別期のみにデータがある場合も false = この期はゼロ状態)
  "funnel": {                        // Phase 1 §6-1 の 5 段。分母 = 直前段
    "stages": [ { "key": "seminar_registered_held", "count": 0, "rate": null,
                  "unresolvedFriends": 0 }, ... ],   // 段ごとの「うち友だち未解決 N 件」(説明会系のみ >0)
    "notYetHeld": 0                  // KPI 3' (未到来)
  },
  "seminarTagIds": {                 // 導線 URL 構築用 (ensureTagByName で解決済みの id。タグ未作成なら null)
    "applied": null, "attended": null, "notAttended": null, "cancelled": null
  },
  "daily": {
    "days": ["2026-08-01", ...],     // 表示範囲: 下限 = min(期from, cohort 内 milestone の最小 reached_on) /
                                     // 上限 = min(今日+1, max(期to, 最大 reached_on + 1日)) の半開区間。
                                     // 申込日は期 from(セッション基準)より前に遡り、参加・応募は期 to 以後にも
                                     // 起き得る(帰属は session_start_at 基準のため)ので両端とも自動拡張する —
                                     // 固定 [from, to) で切ると正当な件数と total が欠落する。
                                     // 期設定が無い cohort(応募側のみ)は [最小 reached_on, 今日+1) にフォールバック
    "series": [ { "key": "seminar_registered"|"seminar_attended"|"applied"|"friend_add", "counts": [...], "total": 0 } ]
                                     // total は表示範囲の合計 (範囲は上記のとおり全 milestone を包含する)
  },
  "cards": {                         // KPI 4/6/7 系は Phase 1 §4-2 の「friend distinct N 人 + 未紐づけ M 件」を分離して返す
    "applicantsTotal": { "friends": 0, "unlinked": 0 },
    "acceptedNow":     { "friends": 0, "unlinked": 0 },
    "confirmedNow":    { "friends": 0, "unlinked": 0 },
    "waitlisted":      { "friends": 0, "unlinked": 0 },
    "seminarShare": null, "neverAttended": 0,
    "openSeats": 0                   // round 非適用 (下記)
  },
  "sessions": [ { "sessionId": "", "sessionDate": "", "registered": 0, "attended": 0,
                  "cancelled": 0, "attendanceRate": null } ],
  "health": { "lastSuccessAt": null, "lastErrorAt": null, "lastError": null,
              "unassignedCount": 0, "integrityCount": 0, "configured": false,
              "configBroken": false, "accountMismatch": false,
              "multiAccountCohort": false },   // 期内の応募フォームが複数 OA に分裂 (§7 OA スコープ — 集計停止 + 警告帯)
  "syncConfig": { "lineAccountId": null, "cohorts": [...] }   // 設定パネル用。lineAccountId 込み
                                     // (PUT が lineAccountId 必須のため、応答に無いとパネルが更新先を確定できない)
}
```

**集計の実装**（`packages/db/src/juku-funnel-dashboard.ts` — KPI 番号は Phase 1 §4-1）:

- KPI 1/1'/2/3'/セッション表: `juku_seminar_registrations` の distinct 集計。参加判定は **`attended_at` 非 null**（status 非依存 — Phase 1 §5-3 ①）。「開催済み」は `session_start_at < now`。セッション表の 1 人 1 分類は **①参加 ②申込（status IN ('registered','attended')）③キャンセル** の優先順位で畳む（Phase 1 §6-1-4 の順序非依存規則）
- KPI 4/6/7/補欠/空席: `juku_applications`（duplicate_kind IS NULL）の friend distinct + 未紐づけ件数（応答の cards はすべて分離形）。空席は `Σ(juku_classes.capacity) − Σ(seated かつ class_code 非 null)`
- KPI 5/9（突合）: 参加者の line_user_id 集合 × 応募者（friend 解決済み → `friends.line_user_id`）の INTERSECT。SQL は `EXISTS` 結合で 1 クエリずつ（40 名規模 — リアルタイム算出の Phase 1 裁定）。OA 不一致時は算出しない（上記）
- ゼロ分母は `null` を返し、表示側が「—」にする（0% と区別 — Phase 1 §4-2）
- 日次: `aggregateJukuDailySeries`（milestone GROUP BY）+ 友だち追加は `friends` から `substr(created_at,1,10)` の GROUP BY（OA 全体・参考系列）。表示範囲は応答例のコメントの規則
- `round` の適用範囲: **応募系の段とカード（KPI 4/6/7・補欠・転換の応募以降）のみ**。**空席数には適用しない**（定員・配席は cohort 全体の契約 — round で切ると既存の定員判定と矛盾する）。**日次推移にも適用しない**（milestone は round を持たない — 判断 #10）
- health: `juku_seminar_sync_status` + cohort NULL 行数 + `integrity_error` 非 null 行数 + config parse 失敗（`configBroken`）+ OA 不一致（`accountMismatch`）

## 8. web 画面 `/juku/dashboard`

- `apps/web/src/app/juku/dashboard/page.tsx`: 既存 juku 画面と同型（'use client' + `api.juku.dashboard.get({cohort, round})` + cohort/round を URL クエリで保持・導線に引き継ぐ — seats/page.tsx:27-31 の boardHref と同じ規律）。localStorage の `lh_staff_role` が staff なら「権限がありません」を表示（表示制御はクライアント便宜。認可の正はサーバー 403）
- レイアウトは Phase 1 §6-1 の 1〜7 の並びのまま。**ゼロ状態**（`seminarLinked=false`）ではバーとセッション表を出さず「説明会データは未連携です」+ 自立するカード・応募系列・選考ボード導線のみ（Phase 1 §6-1）
- **チャートはライブラリなし**（判断 #7）: `daily-chart.tsx` はインライン SVG の折れ線（系列色分け・友だち追加系列は破線 + 凡例に「OA 全体」）。累計切替・週次集約は**作らない**。ゼロ件日は 0 として全日付を描画（座標変換は `dashboard-logic.ts` の純関数 + テスト）。`funnel-bar.tsx` は div の横棒（Tailwind width%）
- 各段クリック導線: 説明会系 → `/friends?lineAccountId=<説明会側 OA>&tagIdsAll=..&tagIdsNone=..`（§9。タグ id は応答の `seminarTagIds` から構築 — 未参加は `tagIdsAll=<不参加>&tagIdsNone=<参加>` の 2 id。**`lineAccountId` を必ず付ける** — 友だち一覧は AccountContext の選択 OA で絞るため、別 OA を選択中だと正しいタグでも別集合が出る）/ 応募以降 → `/juku?status=..&cohort=..`
- integrity 導線: `/juku?panel=integrity`（**新設のクエリ規約** — ボード画面が初期化時にこのクエリを読んで整合エラーパネル（`integrity-error-list.tsx`）を開く。単なる `/juku` リンクでは一覧が開く保証がないため表示状態まで契約に含める）
- 注記（Phase 1 の要求分をすべて画面に出す）: バーと補助カードの母集団差 / 日次とバーの差異（経験 vs 現在状態）/ 未紐づけ M 件の扱い / 機械導出タグの手動削除は想定外 / KPI とタグ導線の件数差
- `cohort-config-panel.tsx`: 期設定の閲覧・編集（PUT /api/juku/seminar-sync-config — 対象 OA は応答 `syncConfig.lineAccountId`、未設定なら OA 選択 UI を出す）。重複拒否・409 エラーの表示。owner/admin のみの画面なので出し分け不要
- サイドバー: 塾セクション先頭に「集客ダッシュボード」（staffRole フィルタで owner/admin のみ表示）

## 9. 友だち一覧の複合タグ絞り込み（Phase 1 §5-2 規則 5 の導線）

- **worker** `routes/friends.ts`: クエリパラメータ `tagIdsAll` / `tagIdsNone`（カンマ区切りタグ id・**各最大 10 個**、超過は 400）。conditions 配列（:116-）に、`tagIdsAll` の各 id は `EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id = ?)`、`tagIdsNone` の各 id は `NOT EXISTS (...)` を AND で追加（segment-query.ts:17-37 と同じ句形 — 判断 #6）。既存 `tagId`・他パラメータとの併用可・後方互換不変
- **web** 友だち一覧画面: タグ絞り込み UI を「含む（複数）/ 含まない（複数）」に拡張し、URL クエリで保持（ダッシュボード導線から直接開けるように初期化時に読む）。**URL に `lineAccountId` があれば AccountContext の選択 OA より優先して適用する**（§8 の導線契約 — 別 OA 選択中の誤集合を防ぐ）。既存の単一タグ絞り込み UI の操作は従来どおり成立させる
- ダッシュボードの導線マッピング（Phase 1 規則 5 の表）: 申込 → all=[申込] / 参加 → all=[参加] / 一度も参加しなかった申込者 → all=[不参加], none=[参加] / キャンセル → all=[キャンセル]

## 10. integrity 一覧の拡張（Phase 1 §6-4 要件 G の表示・解消）

- `GET /api/juku/integrity` 応答に `seminar: [...]` を追加（既存 `applications` / `orphans` は不変）。行 = `integrity_error` 非 null の `juku_seminar_registrations`: `{ id, externalId, lineUserId, friendId, cohort, sessionId, sessionDate, events: [...], rawError: <integrity_error の保存済み生文字列>, syncedAt }`（**`rawError` は解消 API の `expectedError` にそのまま使う** — 解析済み events だけ返すと、クライアントが CAS に必要な生文字列を再構成できない）。cohort フィルタは**適用しない**（期未割り当て行・cohort 移動行こそ見る必要があるため全件返す。件数はダッシュボード health と同じ述語）
- **ハンドラの構造変更**: 現行実装は応募側 cohort が無いと空応答で早期 return する（`juku.ts:1808-1810`）。**seminar セクションは resolveCohort に依存させず常に組み立てる**（説明会同期設定しか無い期でも integrity が見えること）。応募系 2 セクションだけ従来どおり cohort 依存で空にする
- **解消 API**: `POST /api/juku/integrity/seminar/:id/resolve` ★ — body: `{ expectedError: <一覧の rawError をそのまま> }`。①**events に帰属訂正 3 事象（line_user_id_changed / tombstone / cohort_moved）が含まれる場合のみ**、**§4 手順 8 と同じ target 生成規則（イベント detail の旧値を含む直積）**で `rederiveJukuMilestones` にかける（クラッシュで再導出前のまま人が解消した場合の取り残し防止 — 現在行の subject だけだと旧 line_user_id・旧 cohort 側の移送元が永久に残る。冪等なので通常は no-op。**attended_regression だけの行では再導出しない** — 状態変化に再導出をかけると維持すべき参加 milestone を解消操作が消してしまう。§4・§6 のトリガ限定と同じ規則）②`UPDATE ... SET integrity_error = NULL WHERE id = ? AND integrity_error = ?` の **CAS で消す** — 無条件 NULL 化だと、画面表示後に同期が追記した未確認イベントまで消え、その差分は取り込み済みで再検知されない。0 行なら 409 + 最新の events を返す（判断 #11: 監査ログは持たない。タグには触れない — 人が判断して手で直す前提の「確認済み」マーク）。同期が同じ行に新しい事象を検知したら再度記録される
- web: `integrity-error-list.tsx` に説明会セクションを追加（応募系 2 セクションと同じ一覧 + 解消ボタン）

## 11. webhook-relay の 4 本目（Phase 1 §7）

- `apps/webhook-relay/src/index.ts`: `Env` に `MAGINAVI_WEBHOOK_URL?: string`（**optional**）を追加し、targets（:116-120）を次のとおりに変更 — 既存 3 本は無条件のまま（挙動不変）、maginavi のみ未設定でスキップ:

```ts
const targets = [
  { name: 'lstep', url: env.LSTEP_WEBHOOK_URL },
  { name: 'line-harness', url: env.LINE_HARNESS_WEBHOOK_URL },
  { name: 'magitaku', url: env.MAGITAKU_WEBHOOK_URL },
  ...(env.MAGINAVI_WEBHOOK_URL ? [{ name: 'maginavi', url: env.MAGINAVI_WEBHOOK_URL }] : []),
];
```

- `src/index.test.cjs` に追加: ①`MAGINAVI_WEBHOOK_URL` 設定時に 4 本目へ転送される（body・署名ヘッダがそのまま渡る）②未設定時に 3 本のみで従来どおり（4 本目への fetch が発生しない）③4 本目の失敗が他 3 本と応答（常に 200）に影響しない
- secrets の配布経路は **2 ファイルの変更が必要**: `apps/webhook-relay/sync-secrets.sh` への追加**と**、`.github/workflows/deploy.yml` の deploy-webhook-relay job にある **pre/post の 2 つの Sync steps（:139-143 / :151-155）**への `MAGINAVI_WEBHOOK_URL: ${{ secrets.MAGINAVI_WEBHOOK_URL }}` 追加（CI は env で明示的に渡すため、sync-secrets.sh だけ直しても本番 relay に届かない）。GitHub Secrets への登録は maginavi 本番公開時（それまで未設定運用 — sync-secrets.sh は未設定 secret をスキップする既存挙動）。転送先 URL は maginavi の `/api/line/webhook`（maginavi 側実装済み）

## 12. 実装順（1 PR = feat/juku-funnel-dashboard・1 項目 = 1 コミット）

0. **スモーク確認（ユーザー作業・同期を本番データへ向ける前の必須ゲート — Phase 1 §3-1）**。着手ブロッカーではない:
   - [ ] テスト用 LINE アカウントで maginavi の説明会申込 → `registrations.line_user_id` を取得
   - [ ] 同じアカウントで line-harness の LIFF フォームを開き、ID トークン検証の `line_user_id` と文字列一致を確認（または OA 友だち追加済みアカウントで `friends` に実在照合）
   - [ ] 不一致なら実装を止めて報告（突合設計の全面見直し — Phase 1 §9-1）
1. **C1 基盤**: 055 migration + bootstrap 再生成 + shared 型 + db ヘルパー（juku-seminar / juku-milestones / tags.ensureTagByName）
2. **C2 タグ・milestone 基盤**: `juku-funnel-tags.ts`（抽出リファクタ込み）+ intake の 2 項目追加 + 遷移フック + 診断フック + link/unlink の追随 + 自己修復
3. **C3 同期**: `juku-seminar-sync.ts` + 同期設定 API + 6h tick 登録 + integrity 拡張（API + web 一覧）
4. **C4 ダッシュボード**: 集計クエリ + `GET /api/juku/dashboard` + 画面一式 + サイドバー + 友だち一覧の複合絞り込み（worker + web）
5. **C5 webhook-relay**: 4 本目 + テスト + sync-secrets
6. 各コミット前に §13 の該当コマンドを通す。PR は既存 #17（ブランチ更新）。マージ = 本番デプロイのため、**secrets 未設定でも全機能が無害に縮退すること**（no-op / 転送スキップ / ゼロ状態表示）を C3・C5 のテストで担保する

## 13. 検証コマンド（必須要素②）

```bash
# 型・ビルド・テスト（全コミット共通の完了判定）
pnpm --filter worker typecheck
pnpm --filter web build
pnpm --filter worker test        # 新規: juku-seminar-sync / juku-funnel-tags / juku-dashboard-routes + 既存回帰
pnpm --filter web test           # 新規: dashboard-logic + 既存回帰
pnpm --filter line-webhook-relay test   # relay の 4 本目 + 既存 3 本の回帰

# migration（C1）
pnpm --dir packages/db generate:bootstrap
pnpm db:bootstrap:local          # 適用エラーなし + juku_seminar_registrations / juku_funnel_milestones / juku_tag_effect_pending が作られる

# 手動検証（C4: pnpm dev:worker + pnpm dev:web → http://localhost:3001/juku/dashboard）
# → ゼロ状態表示 / 期設定の保存と重複拒否 / staff アカウントで 403 + サイドバー非表示
# → テストデータ投入後: ファネルバーの分母整合・「—」表示・日次チャート・セッション表・
#    導線クリックで友だち一覧の複合絞り込みが開く / 単一 tagId 絞り込みの回帰
```

**テスト計画**（Phase 1 §9-3 の検証観点を実行可能なテストへ割り付け。実装ファイルと同階層）:

| ファイル | 担保する観点（§9-3 対応） |
|---|---|
| `juku-seminar-sync.test.ts` | fetch 注入でページ跨ぎ / 逆順到着の単調 upsert / 失敗時チェックポイント据え置き / **ページ上限到達の部分完走（partialCursor + scanStartedAt 保存）→ cursor 再開 → 完走時に lastSuccessAt = scanStartedAt**（41 ページ相当・**同一 updatedAt 大量行でも前進**・保存 cursor の 400 時は partialUpdatedSince で窓の張り直し）/ 未設定 no-op / config parse 失敗の no-op / cursor 無効の取り直し / **不正行（null・status 外・日時 parse 不能）で同期が失敗し checkpoint が進まない** / integrity 4 事象の記録と **status のみ変化が記録されない**こと / **tombstone の根拠判定が検知時に完結する**（タグなし・milestone 根拠ありの行が記録される）/ **行更新と integrity 追記の原子性**（upsert 後に処理を落としても事象が行に残る）/ **単調性ガードで負けた入力が integrity を偽検知しない** / line_user_id 変更行の friend 強制再解決 / cohort 再導出（境界 [from, to) 両端・期設定の後追加での復旧 = 事象にならない・NULL 保存と件数・値→値 / 値→NULL だけが cohort_moved）/ **checkpoint CAS の世代単調**（古い実行の完走も**部分完走も**巻き戻し・再導入できない）/ **integrity の json_insert append**（並行追記が上書きで消えない・**複合事象が全件残る**）/ **文数予算での部分完走**（初回全量相当の書き込み量で予算内に打ち切られ、次 tick が続きから完走する）/ **fallback の resume stalled 検知** / **cohort UPDATE の config 値サブクエリ CAS**（PUT 直後の旧 config 実行が 0 行になる） |
| `juku-funnel-tags.test.ts` | `_申込`/`_キャンセル` の併存 / 「一度も参加しなかった申込者」条件 / tombstone 行の除外 / 冪等（2 回実行で副作用が増えない）/ **stale pending の回収 3 態様**（タグ INSERT 前・発火前・シナリオ登録前のクラッシュ注入）/ **tag_preexisted=1 の stale pending が refire されず消える**（既存タグへの claim 直後クラッシュ）/ **並行 attach でインライン refire が起きない**（fresh pending は触らない）/ **タグ既存への再付与呼び出し（再遷移相当）が pending を残さず `tag_change` が再発火しない**（existedBefore=false の静かな削除 — 契約 1。**バッチ同梱の事前 claim モードでも** batch meta 由来の existedBefore で同じ結果になること）/ **自己修復が activity log 履歴から当選 → 辞退済み応募の `_当選` を復元する**（インライン全滅のクラッシュ注入）/ **confirmed 直行で `_当選` が付かない** / **seminar 未設定でも応募・診断修復と pending 回収が動く** / 自己修復の backfill（**activity log に履歴が無い応募（手 SQL 相当）の過去段は復元されない**ことを含む）/ **未分類応募（reconcile 前クラッシュ相当）が計算分類で除外され、タグ・milestone が付かず、自己修復の reconcile 実行で保存値も修復される** / 手動削除後の再付与 / **共有予算カウンタ**（付与 min(100, 残余÷5) の縮小・持ち越し・同期が予算を使った tick で付与が縮む） |
| `juku-milestones.test.ts`（worker テストから db ヘルパーを直接検証） | 初到達の一意性（再申込で不変）/ より早い値のみ更新 / 参加後退・正本再選定後の日次不変 / 再導出（根拠喪失の削除・最早値への再導出・cohort 移動の移送統合）/ **applied 全量調整**（導入前応募の backfill・紐づけ全喪失時の削除・**帰属チェック: 解除済み応募由来の reached_at が残存有効応募の最早値へ再導出される** / **正本再選定では reached_at が動かない — 自己修復 (a) が INSERT 専用で、古い応募の有効化が既存 reached_at を早めないこと**）/ JST 日付境界 |
| `juku-dashboard-routes.test.ts` | KPI の distinct / 未紐づけ分離（cards の {friends, unlinked}）/ **KPI 5・9 の集合包含**（参加者∩応募者）/ ゼロ分母 null / 開催済み限定の分母と **開催前後の混在時の notYetHeld** / セッション表の状態優先分類 / staff 403 / round の適用範囲（**round 指定でも空席・日次が不変**）/ **応募側のみの期の日次範囲フォールバック** / **日次範囲の両端自動拡張**（期 from 前の申込・期 to 後の参加/応募が days と total に含まれる）/ **OA 不一致で突合が null + accountMismatch** / **複数 OA 混在 cohort で応募系・突合系が null + multiAccountCohort** / 期未割り当て・integrity 件数 / ゼロ状態（別期のみデータありも false）/ cohort・round の入力検証 400 |
| `juku-routes.test.ts`（既存に追加） | 遷移成功後のタグ付与（pending がバッチに同梱される・**friend 未紐づけでは積まれない**）/ **bulk の途中 409 停止時に適用済み分のみタグが付く** / **タグ失敗で 500 にならず warnings で返る** / **intake: duplicate 判定失敗は failures 記録・正常な重複応募は記録なしの正常スキップ** / **link-friend: 再判定後に有効な場合のみ遡及付与 + activity log 由来で当選 → 辞退済み応募の `_当選` が復元される** / link・unlink での milestone 追随 / integrity seminar セクション（**応募 cohort 無しでも返る**）と解消 API の CAS（**追記後の resolve が 409**・**attended_regression のみの行では再導出が走らない**）/ 同期設定 API の重複拒否・**並行 PUT の原子性（別 OA 409）**・cohorts:[] 許容 |
| `apps/worker` 既存回帰 | intake の既存項目・重複判定・確認送信が不変（`juku-intake.test.ts` 既存 + funnel_tag/milestone 項目の追加ケース） |
| `dashboard-logic.test.ts`（web） | 「—」判定 / 注記・警告帯の出し分け（24h 超 amber・エラー・期未割り当て・accountMismatch・ゼロ状態）/ SVG 座標変換 / 日付軸の自動拡張と 0 埋め / 導線 URL の構築（lineAccountId・2 タグの未参加条件） |
| `index.test.cjs`（relay） | §11 の 3 ケース |
| `friends` ルート（既存テストへ追加） | tagIdsAll/tagIdsNone の AND/NOT / 上限 10 超の 400 / 既存 tagId の回帰 |

画面レベルの残り（サイドバー非表示・`?panel=integrity` で一覧が開く・staff の画面拒否表示）は §12-6 の手動チェックリストで担保する（既存 juku 画面と同じ扱い — ロジックは上記の純関数テストに寄せる）。

## 14. 実装時判断リスト（必須要素③）

| # | 論点 | 既定の扱い |
|---|---|---|
| 1 | 期設定・同期設定の保持先 | 既定: `account_settings` の 2 キー（§2.3）。専用テーブルは作らない — 期は年数件で JSON 配列に収まり、SQLite には EXCLUDE 制約が無く期間重複の拒否はテーブル化してもアプリ層検証になるため、テーブルの利得が薄い |
| 2 | milestone の段追加方式 | 既定: stage に DB CHECK を付けず shared の union 型 + ヘルパーのランタイム検証（§2.1 の例外根拠） |
| 3 | milestone 訂正追随の根拠管理 | 既定: 根拠列を持たず影響 subject の再導出（§6）。専用の移送処理は書かない |
| 4 | タグ副作用の完了保証 | 既定: `juku_tag_effect_pending` 台帳 + 6h 自己修復の refire（§5.2）。二重発火の残余窓は v1 と同水準で受容 |
| 5 | ダッシュボードの権限ガード | 既定: `requireRole('owner','admin')` を dashboard / seminar-sync-config / integrity resolve に適用 |
| 6 | 複合タグ絞り込みの実装 | 既定: `tagIdsAll` / `tagIdsNone`（CSV・各 ≤10）を friends.ts の conditions に EXISTS / NOT EXISTS で追加。buildSegmentQuery は直接呼ばない |
| 7 | 日次チャートの描画 | 既定: インライン SVG 折れ線・累計/週次なし・ゼロ件日 0 埋め。破綻したら停止・報告（棒への切替はレビューで裁定） |
| 8 | 同期の打ち切りと予算 | 既定: **juku ブロック共有の文数予算 700（1 カウンタ — 同期 → 自己修復の順に消費）で部分完走・付与縮小**（`partialCursor` + `scanStartedAt` を保存して次回は cursor で再開 — 時刻だけの再開だと同一 updatedAt の大量行で恒久到達不能。ページ上限 60 は fetch 側の暴走安全弁。§4 手順 3・予算） |
| 9 | maginavi export API 不在の間のテスト | 既定: fetch 注入（`options.fetcher`）のモックで契約どおりの応答・エラーを再現。実 API への結合は maginavi 側実装後にスモーク（§12-0 とは別件） |
| 10 | 日次推移への round フィルタ | 既定: 適用しない（milestone は round を持たない。バーとカードのみ round 対応） |
| 11 | seminar integrity の解消操作 | 既定: `expectedError` の CAS クリア + 解消前の再導出（§10）。専用監査ログなし（応募系と違い activity ledger が無い。再検知で再記録される） |
| 12 | KPI 8（決済完了数）カード | 既定: 本書では実装しない。決済実装仕様書が §5 のタグ関数とともにカード追加を受け持つ |
| 13 | 説明会タグの friend 未解決分 | 既定: friend 解決までタグなし（Phase 1 §5-2 — 解決時に遡及付与は自己修復が担う）。KPI・milestone は friend 不要のため欠落しない |
| 14 | cohort セレクタの情報源 | 既定: `resolveCohort`（応募側）と同期設定（説明会側）の**和集合**を返す新設 `resolveDashboardCohorts`（§7）。`resolveCohort` 自体は変更しない（既存画面の既定 cohort を変えない） |
| 15 | 自己修復の起動位置 | 既定: 6h tick が**同期と独立に毎回**呼ぶ（§4 末尾）。同期内には置かない（env 未設定時に応募・診断・pending の修復が止まる / 設定時に二重実行、の両問題を避ける） |
| 16 | 日次軸の最終フォールバック | 既定: 期設定が無く milestone も 0 件の cohort では **直近 28 日（[今日−27, 今日+1)）** を表示範囲とする（ゼロ状態でも友だち追加参考系列の日付軸が要る — Phase 1 §6-1 ゼロ状態） |

## 14-2. 残課題（P1_CLEARED 時の受容 — 裁定 D-2）

最終 xhigh（R7）の指摘のうち、実装破壊級でないため**修正せず残課題として受容**した 3 件（decision log D-2 の閉じ方）。実装者は着手時に読み、余力があれば推奨修正を適用してよい（適用は任意 — 仕様の変更ではない）:

| # | 内容 | 受容根拠と推奨修正 |
|---|---|---|
| Z-1 | 旧 config を握った並行実行が**新規行を旧 cohort で INSERT** し得る（手順 6 の CAS は UPDATE にしか効かない） | 次 tick の全行再導出（要件 C）で必ず収束（最大 6h の過渡 + cohort_moved のノイズイベント 1 対）。**推奨修正**: INSERT にも同じ config 値サブクエリガードを付ける（0 行 = 次回の新 config 実行が挿入） |
| Z-2 | applied milestone: 先行応募の観測がインラインで失敗し、後発応募の日付で milestone が先に作られると、self-heal (a)（INSERT 専用）でも帰属チェック (c) でも直らない | 発生には「先行応募の milestone 項目失敗 × その失敗記録も届かない」の狭い複合が必要で、**既存の integrity 一覧 → intake retry が milestone 項目を再実行して回復する**（人手経路あり）。恒久自動修復を足すと正本再選定の不変（Phase 1 §4-4）と衝突するため、自動化はしない |
| Z-3 | round 指定時の multiAccountCohort 判定が当該 round のみで、cohort 全体を見る openSeats と別 round の別 OA が混在し得る | 複数 OA 混在 cohort は運用上作らない構成（同一期は単一 OA）。**推奨修正**: multiAccountCohort 判定は round 指定時も cohort 全体で行う（1 文の定義変更） |

## 15. スコープ外

決済（F13 — 決済実装仕様書が後続・直列）/ maginavi 側 export API の実装（契約は Phase 1 §5-3。maginavi リポジトリへの docs PR は別トラック）/ 当選以降の日次系列・状態遷移履歴（Phase 1 §8 deferred 2）/ 診断側リポジトリの改修。

## 16. リスクと注意（実装者向け）

- **回帰が最重要**: 友だち一覧の既存絞り込み（単一 tagId・search・metadata）/ intake の凍結済み挙動（v1 実装契約 — 新項目は追加のみ）/ relay の既存 3 本 / 6h tick の既存ジョブ（診断 sync・draft purge）を 1 bit も変えない
- 一度 push した migration は変更しない（修正は新番号）。bootstrap.sql は生成物 — 手編集しない
- 共有チェックアウトのため**ブランチ切替禁止**・コミットは worktree 方式（HANDOFF の運用規約）
- **maginavi 同期（説明会系）は「secrets / config 未設定 = 完全 no-op」**で本番へ先行デプロイ可能に保つ（maginavi 未公開の間の無害性 — Phase 1 §6-4）。**応募・診断由来のタグ / milestone の自己修復と pending 回収は未設定でも常時動く**（外部依存が無く CRM 内で完結する — §4 末尾・§5.4。「すべて no-op」ではない点に注意）
- タグは剥奪しない・milestone の削除は §6 の再導出経路のみ。**それ以外の DELETE を書かない**

## 17. 変更履歴

| 版 | 日付 | 内容 |
|---|---|---|
| 0.8 | 2026-07-30 | R7 = 最終 xhigh（P1 6）を裁定 D-2 で処理: **修正 2 件（実装破壊級）** — ①内容同一でも watermark（source_updated_at）は前進させる（後着の中間 payload による恒久乖離 = 要件 B 違反を排除）②文数予算を「juku ブロック共有 700・1 カウンタ（同期 → 自己修復の順）」に統一（同居 cron 群込みで 1000 枠に収める。付与は min(100, 残余÷5) に縮小可）。**判断リスト既定化 1 件** — #16 日次軸の最終フォールバック（直近 28 日）。**残課題 3 件（§14-2 新設）** — 旧 config INSERT の 6h 過渡 / applied 観測失敗の狭い残余（intake retry が受け皿）/ round 指定時の multiAccountCohort 判定スコープ |
| 0.7 | 2026-07-30 | R6 = xhigh 最終確定パス（P1 7）を全件反映: SELECT チャンクを 50 に修正（D1 の 100 bind 上限 — 101 bind で失敗）/ 予算モデルを「batch 内の各文が個別カウント」の保守的仮定に改め、ページ数上限から**文数予算 800 での部分完走**へ転換（変更行のみ書き込み・実行文数の返却込み）/ cohort UPDATE に config 値のサブクエリ CAS（読み直し確認との TOCTOU を排除）/ milestone 再導出 target の cohort 値集合から NULL を除外 / pending に `tag_preexisted` 列（claim の INSERT 文内で原子確定 — 既存タグへの claim 直後クラッシュを無条件 refire しない）/ applied observe を friend × cohort の min 集約後に実行（複数 round の処理順で初到達日が誤固定される問題を解消）/ 日次範囲の上限も自動拡張（期 to 後の参加・応募の欠落を解消） |
| 0.6 | 2026-07-30 | R5（P1 8）を全件反映: §2.4 の upsert 記述を手順 5 の read 値 CAS に統一（`< 入力値` の残置を解消）/ cohort 再導出前の config 一致検査（旧 config 実行の後着上書きを排除）/ milestone 再導出 target を「未解消イベント全体 + 現在値の line_user_id × cohort 直積」に拡大（複合帰属変更の移送元漏れを解消。解消 API も同じ生成規則に統一）/ integrity 一覧に rawError を追加（expectedError の CAS 材料をクライアントへ供給）/ SELECT チャンクを 100 に統一 + fallback 拡張 tick では自己修復の新規付与をスキップ（予算 1000 との整合）/ health.multiAccountCohort を応答型・テストに追加 / 自己修復が計算分類と保存値の食い違うグループへ reconcileDuplicates を実行して duplicate_kind を永続修復（KPI・選考・通知の恒久誤有効扱いを解消） |
| 0.5 | 2026-07-30 | R4（P1 10）を全件反映: sync_status CAS を書き込み種別ごとに精密化（部分完走は lastSuccessAt に対し強い不等号 — 同世代並行継続の再導入を排除）/ upsert・cohort 再導出を read 値 CAS + 再読込リトライに（中間状態の integrity 見逃しと後着上書きを解消）/ integrity append を複数 path/value ペア対応に（複合事象の欠落防止）/ milestone 再導出 target をイベント detail の旧値から明示生成（移送元の取り残し解消）/ 有効応募判定を計算分類（classifyJukuDuplicates 抽出）に統一（未分類応募の誤有効判定を排除）/ 複数 OA 混在 cohort の集計停止 + multiAccountCohort 警告 / fallback 上限を予算整合の 60 に修正 + 予算算術を明記 / テスト矛盾（当選 → 辞退の復元条件）と §16 縮退記述の矛盾を解消 |
| 0.4 | 2026-07-30 | R3（P1 6）を全件反映: sync_status CAS を世代単調に統一（部分状態の stale 再導入と恒久固着を防止）/ fallback 再開時のページ上限 200 + resume stalled 検知 / integrity 追記を json_insert の SQL 側 append に（並行イベントの上書き消去を根絶）/ attachFunnelTag に事前 claim モード（バッチ同梱 pending の existedBefore を batch meta から受け取り、再遷移の refire 再発を防止）/ 自己修復の段タグ導出を「現在 status ∪ activity log 履歴」に拡張（当選 → 辞退の復元 — 遡及紐づけ・遷移の完了保証の最終防衛線）/ applied 全量調整 (a) を INSERT 専用 observe に（正本再選定による reached_at の変動を排除） |
| 0.3 | 2026-07-30 | R2（P1 9）を全件反映: 部分完走の走査状態を 3 欄化（partialCursor / scanStartedAt — cursor 再開で同一 updatedAt の大量行でも前進・完走時の lastSuccessAt 値を保持）/ tombstone 根拠判定を検知時に直接計算（手順 8 依存の循環を解消）/ applyJukuTransition のバッチ文リスト拡張を変更対象に明記（「バッチ不変」の矛盾解消）/ pending の existedBefore 静かな削除（定常再付与の refire 再発を根絶）/ 正常な重複応募は failures 非記録の正常スキップ / friend 未紐づけ遷移は pending を積まず activity log 履歴から紐づけ時に全到達段を復元 / applied 全量調整に帰属チェックを追加（解除由来 reached_at の再導出 — 受容残余を撤回し Phase 1 SSOT に一致）/ 解消 API の再導出を帰属訂正 3 事象に限定（参加 milestone の誤削除防止）|
| 0.2 | 2026-07-30 | R1（P1 35 / P2 16）を全件反映: DDL 修正（セミコロン・FK 削除時動作）/ schema.sql 非変更の統一 / 同期設定 PUT の原子化とライフサイクル / ページ上限の部分完走（partialUpdatedSince）/ 応答検証の厳密化と不正行 = 同期失敗 / 行更新 + integrity 追記の単一文原子化 / tombstone 記録のタグ根拠 OR 条件 / cohort 初回割当の非事象化 / line_user_id 変更時の friend 強制再解決 / インライン refire 撤去（並行二重発火の根絶）/ stale pending 回収の 3 態様対応 / 遷移バッチへの pending 同梱 / intake・link-friend の有効応募条件 / confirmed 直行時の当選タグ非付与 / 入金済みの名前導出追加 / 自己修復を tick 直下へ独立配置 + 付与 100 件/回 / applied milestone の全量調整（backfill + 回収網）/ dashboard 応答の拡充（rounds・seminarTagIds・cards 分離・lineAccountId・警告フラグ）/ OA 不一致の突合停止 / 日次範囲の自動拡張とフォールバック / round の空席非適用 / resolveDashboardCohorts 新設 / integrity の常時 seminar セクション + CAS 解消 / 導線への lineAccountId / deploy.yml の secrets 受け渡し / テスト計画の拡充 |
| 0.1 | 2026-07-30 | 初版 |
