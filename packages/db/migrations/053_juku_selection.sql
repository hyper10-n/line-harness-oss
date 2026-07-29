-- 053_juku_selection.sql — 志望校選び塾 CRM: 選考・配席・通知・診断突合の新規 11 テーブル + 10月期クラス seed
-- Additive only (既存テーブルへの変更なし)。すべて IF NOT EXISTS / INSERT OR IGNORE で再適用可能。
--
-- 共通規則 (実装要件定義書 §2.1):
--   - 列挙値の列には CHECK 制約を付ける
--   - 排他・一意性・状態判定に関与する列は NOT NULL (+DEFAULT)。SQLite の CHECK / UNIQUE は
--     NULL を素通しするため、NULL で一回性・排他・「最新 1 件」保証を回避できてしまう
--   - actor_staff_id には FK を付けない。env API_KEY 認証は DB 行を持たない擬似 staff
--     (id=env-owner) を返すため、FK があると履歴 INSERT が違反する (ID 文字列のスナップショット)

-- ============================================================
-- クラスマスタ (juku_applications の複合 FK の親)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_classes (
  cohort       TEXT NOT NULL,
  code         TEXT NOT NULL,
  weekday_time TEXT NOT NULL,
  schedule     TEXT NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 4,
  PRIMARY KEY (cohort, code)
);

-- 10月期 10 クラス (RD-13 の class_choice_* 選択肢文字列から転記)
INSERT OR IGNORE INTO juku_classes (cohort, code, weekday_time, schedule, capacity) VALUES
  ('202610', 'A1', '月曜12:00〜13:15', '10/5・10/19・11/2・11/16',  4),
  ('202610', 'A2', '月曜12:00〜13:15', '10/12・10/26・11/9・11/30', 4),
  ('202610', 'B1', '火曜12:00〜13:15', '10/6・10/20・11/10・11/24', 4),
  ('202610', 'B2', '火曜12:00〜13:15', '10/13・10/27・11/17・12/1', 4),
  ('202610', 'C1', '土曜9:00〜10:15',  '10/10・10/24・11/7・11/21', 4),
  ('202610', 'C2', '土曜10:30〜11:45', '10/10・10/24・11/7・11/21', 4),
  ('202610', 'C3', '土曜12:00〜13:15', '10/10・10/24・11/7・11/21', 4),
  ('202610', 'D1', '日曜9:00〜10:15',  '10/11・10/25・11/8・11/22', 4),
  ('202610', 'D2', '日曜10:30〜11:45', '10/11・10/25・11/8・11/22', 4),
  ('202610', 'D3', '日曜12:00〜13:15', '10/11・10/25・11/8・11/22', 4);

-- ============================================================
-- 募集ラウンド設定 (1 募集ラウンド = 1 フォーム)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_form_settings (
  form_id         TEXT PRIMARY KEY REFERENCES forms (id) ON DELETE CASCADE,
  line_account_id TEXT NOT NULL REFERENCES line_accounts (id),
  cohort          TEXT NOT NULL,
  round           INTEGER NOT NULL CHECK (round >= 1 AND round = CAST(round AS INTEGER)),
  is_open         INTEGER NOT NULL DEFAULT 1 CHECK (is_open IN (0, 1)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (cohort, round)
);

-- ============================================================
-- 応募
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_applications (
  id                  TEXT PRIMARY KEY,
  line_account_id     TEXT NOT NULL REFERENCES line_accounts (id),
  cohort              TEXT NOT NULL,
  round               INTEGER NOT NULL CHECK (round >= 1 AND round = CAST(round AS INTEGER)),
  form_submission_id  TEXT NOT NULL UNIQUE REFERENCES form_submissions (id) ON DELETE CASCADE,
  friend_id           TEXT REFERENCES friends (id) ON DELETE SET NULL,
  status              TEXT NOT NULL DEFAULT 'applied'
                        CHECK (status IN ('applied', 'screening', 'accepted', 'confirmed',
                                          'waitlisted', 'rejected', 'promoted', 'withdrawn')),
  rejection_reason    TEXT CHECK (rejection_reason IS NULL
                                  OR rejection_reason IN ('slot', 'mismatch', 'other')),
  class_code          TEXT,
  waitlist_rank       INTEGER,
  note                TEXT,
  duplicate_of        TEXT REFERENCES juku_applications (id) ON DELETE SET NULL,
  duplicate_kind      TEXT CHECK (duplicate_kind IS NULL OR duplicate_kind IN ('old', 'new')),
  duplicate_cleared   INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_cleared IN (0, 1)),
  promotion_deadline  TEXT,
  integrity_error     TEXT,
  -- 不透明な操作トークン (UUID)。全書き込みで新しい UUID に更新し、楽観制御は
  -- expectedRev/rev の一致で行う。updated_at の時刻値は同時刻衝突があり条件化に使えない
  rev                 TEXT NOT NULL,
  -- 受付確認送信の永続 claim。'pending'/'failed' からの楽観 UPDATE で 'sending' を
  -- 確保してから push し、成功で 'sent'。'sending' 残留は integrity 一覧で手動確認
  confirmation_status TEXT NOT NULL DEFAULT 'pending'
                        CHECK (confirmation_status IN ('pending', 'sending', 'sent', 'failed')),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  -- 別期・実在しないクラスへの配席を DB が拒否する
  FOREIGN KEY (cohort, class_code) REFERENCES juku_classes (cohort, code)
);

CREATE INDEX IF NOT EXISTS idx_juku_applications_cohort_round
  ON juku_applications (cohort, round, status);
CREATE INDEX IF NOT EXISTS idx_juku_applications_friend
  ON juku_applications (friend_id, cohort, round);
CREATE INDEX IF NOT EXISTS idx_juku_applications_class
  ON juku_applications (cohort, class_code);

-- 補欠順位の重複を DB が保証する
CREATE UNIQUE INDEX IF NOT EXISTS idx_juku_applications_waitlist_rank
  ON juku_applications (cohort, waitlist_rank) WHERE waitlist_rank IS NOT NULL;

-- ============================================================
-- 操作履歴
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_activity_log (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES juku_applications (id) ON DELETE CASCADE,
  kind           TEXT NOT NULL
                   CHECK (kind IN ('status', 'seat', 'rank', 'memo', 'flag', 'link',
                                   'duplicate_clear', 'intake_retry', 'notification')),
  detail         TEXT,
  actor_staff_id TEXT,
  actor_name     TEXT,
  reason         TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

CREATE INDEX IF NOT EXISTS idx_juku_activity_log_app
  ON juku_activity_log (application_id, created_at);

-- ============================================================
-- 通知の実行単位 (run) と宛先単位の記録
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_notification_runs (
  id               TEXT PRIMARY KEY,
  cohort           TEXT NOT NULL,
  round            INTEGER NOT NULL CHECK (round >= 1 AND round = CAST(round AS INTEGER)),
  type             TEXT NOT NULL
                     CHECK (type IN ('accepted', 'rejected', 'waitlisted', 'promoted')),
  status           TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  variable_values  TEXT,
  -- run 作成時の「送信できる」集合の per-target スナップショット (JSON)。
  -- 完了評価の基準かつ宛先 claim の一致検証の基準
  expected_targets TEXT NOT NULL,
  actor_staff_id   TEXT,
  actor_name       TEXT,
  started_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  finished_at      TEXT
);

-- INSERT 自体が原子的 claim (競合は UNIQUE 違反で 409)。並走を作らない
CREATE UNIQUE INDEX IF NOT EXISTS idx_juku_notification_runs_active
  ON juku_notification_runs (cohort, type) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS juku_notifications (
  id                         TEXT PRIMARY KEY,
  application_id             TEXT NOT NULL REFERENCES juku_applications (id) ON DELETE CASCADE,
  type                       TEXT NOT NULL
                               CHECK (type IN ('accepted', 'rejected', 'waitlisted', 'promoted')),
  result                     TEXT NOT NULL
                               CHECK (result IN ('sending', 'success', 'failed', 'unknown', 'alt_contact')),
  run_id                     TEXT REFERENCES juku_notification_runs (id) ON DELETE SET NULL,
  template_id                TEXT REFERENCES templates (id) ON DELETE SET NULL,
  -- claim 時の宛先スナップショット。送信後に friend の解除・再紐づけが起きても
  -- 「実際に送った宛先」で messages_log 記録と監査ができる
  sent_friend_id             TEXT,
  sent_line_user_id          TEXT,
  -- 展開済み本文とメッセージ種別。テンプレートが後から編集されても
  -- unknown→success 解消時に messages_log へ正確に復元できる
  rendered_content           TEXT,
  rendered_message_type      TEXT CHECK (rendered_message_type IS NULL
                                         OR rendered_message_type IN ('text', 'flex')),
  actor_staff_id             TEXT,
  actor_name                 TEXT,
  application_status_at_send TEXT,
  failure_reason             TEXT,
  alt_contact_at             TEXT,
  messages_log_id            TEXT,
  rev                        TEXT NOT NULL,
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  -- 「1 応募者 × 1 種別は 1 回まで」の DB 保証
  UNIQUE (application_id, type)
);

CREATE INDEX IF NOT EXISTS idx_juku_notifications_run
  ON juku_notifications (run_id, result);

CREATE TABLE IF NOT EXISTS juku_notification_tests (
  id                    TEXT PRIMARY KEY,
  cohort                TEXT NOT NULL,
  round                 INTEGER NOT NULL CHECK (round >= 1 AND round = CAST(round AS INTEGER)),
  type                  TEXT NOT NULL
                          CHECK (type IN ('accepted', 'rejected', 'waitlisted', 'promoted')),
  template_id           TEXT REFERENCES templates (id) ON DELETE SET NULL,
  template_content_hash TEXT NOT NULL,
  variables_hash        TEXT NOT NULL,
  targets_hash          TEXT NOT NULL,
  tested_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  actor_staff_id        TEXT
);

CREATE INDEX IF NOT EXISTS idx_juku_notification_tests_lookup
  ON juku_notification_tests (cohort, round, type, tested_at);

-- ============================================================
-- 診断結果の受け口
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_diagnosis_results (
  id             TEXT PRIMARY KEY,
  external_id    TEXT NOT NULL UNIQUE,
  line_user_id   TEXT,
  application_id TEXT REFERENCES juku_applications (id) ON DELETE SET NULL,
  taken_at       TEXT,
  payload        TEXT,
  received_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  link_kind      TEXT CHECK (link_kind IS NULL OR link_kind IN ('auto', 'manual')),
  superseded     INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
  archived       INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

CREATE INDEX IF NOT EXISTS idx_juku_diagnosis_line_user
  ON juku_diagnosis_results (line_user_id);

-- 「応募の最新診断は 1 件」を DB が保証する (差し替えは同一バッチで旧を superseded=1)
CREATE UNIQUE INDEX IF NOT EXISTS idx_juku_diagnosis_current
  ON juku_diagnosis_results (application_id)
  WHERE application_id IS NOT NULL AND superseded = 0;

-- ============================================================
-- LIFF フォームのドラフト (送信成功時に削除)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_form_drafts (
  id            TEXT PRIMARY KEY,
  form_id       TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  line_user_id  TEXT NOT NULL,
  data          TEXT,
  section_index INTEGER,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (form_id, line_user_id)
);

-- ============================================================
-- 選考フラグ (friend 紐づき — 期またぎ)
-- ============================================================
CREATE TABLE IF NOT EXISTS friend_selection_flags (
  id             TEXT PRIMARY KEY,
  friend_id      TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('caution', 'priority')),
  reason         TEXT,
  actor_staff_id TEXT,
  actor_name     TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (friend_id, kind)
);

-- ============================================================
-- 応募送信の冪等キー (INSERT claim 先行方式・purge しない)
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_idempotency_keys (
  key                TEXT PRIMARY KEY,
  form_id            TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  line_user_id       TEXT,
  form_submission_id TEXT REFERENCES form_submissions (id) ON DELETE SET NULL,
  response           TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
