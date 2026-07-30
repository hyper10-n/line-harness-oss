-- 055_juku_funnel.sql — 集客ファネル・ダッシュボード (実装要件定義書 §2.1) の新規 3 テーブル
-- Additive only (既存テーブルへの変更なし)。すべて IF NOT EXISTS で再適用可能。
--
-- 共通規則は 053_juku_selection.sql と同じ。例外は juku_funnel_milestones.stage に CHECK を
-- 付けないこと (§2.1 / 判断 #2): 段の追加 (当選・確定の日次) に SQLite のテーブル再構築を
-- 要求しないため。stage は NULL 素通し・排他回避に関与しない (NOT NULL + UNIQUE は維持) ので、
-- 値域の検証は @line-crm/shared の JukuFunnelStage と observeJukuMilestones のランタイム検証が担う。

-- ============================================================
-- maginavi 説明会申込の取り込みミラー (maginavi 側が正・CRM から書き戻さない)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_seminar_registrations (
  id                TEXT PRIMARY KEY,
  line_account_id   TEXT NOT NULL REFERENCES line_accounts (id),
  external_id       TEXT NOT NULL,
  line_user_id      TEXT NOT NULL,
  -- 友だち削除でミラー行は残す (再解決可能なので取りこぼしにしない)
  friend_id         TEXT REFERENCES friends (id) ON DELETE SET NULL,
  -- NULL 可。期設定に該当しない行も必ず保存する (捨てると増分同期で二度と取れない)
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
CREATE INDEX IF NOT EXISTS idx_jsr_account_cohort ON juku_seminar_registrations (line_account_id, cohort);
CREATE INDEX IF NOT EXISTS idx_jsr_line_user     ON juku_seminar_registrations (line_user_id);
-- 遡及紐づけの走査用
CREATE INDEX IF NOT EXISTS idx_jsr_friend        ON juku_seminar_registrations (friend_id);

-- ============================================================
-- 日次推移の初到達記録 (単調・剥奪なし。帰属の訂正だけが追随で動かす)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_funnel_milestones (
  id              TEXT PRIMARY KEY,
  line_account_id TEXT NOT NULL REFERENCES line_accounts (id),
  cohort          TEXT NOT NULL,
  stage           TEXT NOT NULL,
  -- seminar_* = line_user_id / applied = friend_id
  subject_key     TEXT NOT NULL,
  reached_at      TEXT NOT NULL,
  -- reached_at の JST 日付 (YYYY-MM-DD)。集計キー
  reached_on      TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (line_account_id, cohort, stage, subject_key)
);
CREATE INDEX IF NOT EXISTS idx_jfm_daily ON juku_funnel_milestones (line_account_id, cohort, stage, reached_on);

-- ============================================================
-- タグ副作用の完了保証台帳 (§5.2 契約 2)
--
-- tag_preexisted は claim の INSERT 文内で EXISTS(friend_tags) から原子的に確定する。
-- 別クエリで調べてから書くと、その間の付与を取り違えて定常状態への再付与を
-- 「未完了」と誤認し、同一状態で tag_change を重複発火する (契約 1 違反)。
-- 対象が消えれば保証すべき副作用も無いので削除時は CASCADE。
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_tag_effect_pending (
  friend_id      TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  tag_id         TEXT NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  tag_preexisted INTEGER NOT NULL DEFAULT 0 CHECK (tag_preexisted IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (friend_id, tag_id)
);
