-- 本番D1 (line-crm) を upstream v0.17系スキーマへ同期する一回きりのSQL。
-- 生成方法: 本番の実スキーマ(sqlite_master ダンプ)のコピーに packages/db/migrations/*.sql を
-- 順に適用し、成功した文のみを抽出(重複列・既存オブジェクトはスキップ)。
-- 適用後は bootstrap.sql とテーブル・カラム・インデックスが完全一致することを検証済み。
-- 適用手順は PR 本文のカットオーバー手順を参照。

-- 前提条件(適用直前に必ず再確認):
--   SELECT COUNT(*) FROM broadcasts;        -- 0 であること
--   SELECT COUNT(*) FROM friend_scenarios;  -- 0 であること
--   (このファイルは 027/029 でこの2テーブルを DROP→再作成する。行が存在する場合、
--    FK の ON DELETE CASCADE/SET NULL が子テーブルへ波及するため適用前に要退避)
PRAGMA defer_foreign_keys = true;

-- ==== from 001_round2.sql ====
CREATE INDEX IF NOT EXISTS idx_friends_user_id ON friends (user_id);
CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  email        TEXT,
  phone        TEXT,
  external_id  TEXT,
  display_name TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_phone ON users (phone);
CREATE INDEX IF NOT EXISTS idx_users_external_id ON users (external_id);
CREATE TABLE IF NOT EXISTS line_accounts (
  id                   TEXT PRIMARY KEY,
  channel_id           TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL,
  channel_access_token TEXT NOT NULL,
  channel_secret       TEXT NOT NULL,
  is_active            INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS conversion_points (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  event_type TEXT NOT NULL,
  value      REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS conversion_events (
  id                  TEXT PRIMARY KEY,
  conversion_point_id TEXT NOT NULL REFERENCES conversion_points (id) ON DELETE CASCADE,
  friend_id           TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  user_id             TEXT,
  affiliate_code      TEXT,
  metadata            TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_conversion_events_point ON conversion_events (conversion_point_id);
CREATE INDEX IF NOT EXISTS idx_conversion_events_friend ON conversion_events (friend_id);
CREATE INDEX IF NOT EXISTS idx_conversion_events_affiliate ON conversion_events (affiliate_code);
CREATE TABLE IF NOT EXISTS affiliates (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  code            TEXT NOT NULL UNIQUE,
  commission_rate REAL NOT NULL DEFAULT 0,
  is_active       INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS affiliate_clicks (
  id           TEXT PRIMARY KEY,
  affiliate_id TEXT NOT NULL REFERENCES affiliates (id) ON DELETE CASCADE,
  url          TEXT,
  ip_address   TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_affiliate ON affiliate_clicks (affiliate_id);
CREATE TABLE IF NOT EXISTS admin_users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- ==== from 002_round3.sql ====
CREATE TABLE IF NOT EXISTS incoming_webhooks (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'custom',  -- stripe, google_calendar, custom
  secret      TEXT,                             -- 署名検証用シークレット
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS outgoing_webhooks (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  url         TEXT NOT NULL,                    -- 送信先URL
  event_types TEXT NOT NULL DEFAULT '[]',       -- JSON配列: ["friend_add","tag_change","cv_fire"]
  secret      TEXT,                             -- HMAC署名用シークレット
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS google_calendar_connections (
  id            TEXT PRIMARY KEY,
  calendar_id   TEXT NOT NULL,
  access_token  TEXT,
  refresh_token TEXT,
  api_key       TEXT,
  auth_type     TEXT NOT NULL DEFAULT 'api_key',  -- oauth, api_key
  is_active     INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS calendar_bookings (
  id             TEXT PRIMARY KEY,
  connection_id  TEXT NOT NULL REFERENCES google_calendar_connections (id) ON DELETE CASCADE,
  friend_id      TEXT REFERENCES friends (id) ON DELETE SET NULL,
  event_id       TEXT,                           -- Google Calendar イベントID
  title          TEXT NOT NULL,
  start_at       TEXT NOT NULL,
  end_at         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled', 'completed')),
  metadata       TEXT,                           -- JSON
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_calendar_bookings_friend ON calendar_bookings (friend_id);
CREATE INDEX IF NOT EXISTS idx_calendar_bookings_start ON calendar_bookings (start_at);
CREATE TABLE IF NOT EXISTS reminders (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS reminder_steps (
  id              TEXT PRIMARY KEY,
  reminder_id     TEXT NOT NULL REFERENCES reminders (id) ON DELETE CASCADE,
  offset_minutes  INTEGER NOT NULL,              -- 負数: 前（-1440 = 1日前）、正数: 後
  message_type    TEXT NOT NULL CHECK (message_type IN ('text', 'image', 'flex')),
  message_content TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reminder_steps_reminder ON reminder_steps (reminder_id);
CREATE TABLE IF NOT EXISTS friend_reminders (
  id              TEXT PRIMARY KEY,
  friend_id       TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  reminder_id     TEXT NOT NULL REFERENCES reminders (id) ON DELETE CASCADE,
  target_date     TEXT NOT NULL,                  -- ターゲット日時 (ISO 8601)
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'cancelled')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_friend_reminders_status ON friend_reminders (status);
CREATE INDEX IF NOT EXISTS idx_friend_reminders_friend ON friend_reminders (friend_id);
CREATE TABLE IF NOT EXISTS friend_reminder_deliveries (
  id                TEXT PRIMARY KEY,
  friend_reminder_id TEXT NOT NULL REFERENCES friend_reminders (id) ON DELETE CASCADE,
  reminder_step_id  TEXT NOT NULL REFERENCES reminder_steps (id) ON DELETE CASCADE,
  delivered_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (friend_reminder_id, reminder_step_id)
);
CREATE TABLE IF NOT EXISTS scoring_rules (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  event_type  TEXT NOT NULL,                     -- url_click, form_submit, purchase, message_received, tag_added, etc.
  score_value INTEGER NOT NULL,                  -- 加算スコア（負数も可）
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS friend_scores (
  id              TEXT PRIMARY KEY,
  friend_id       TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  scoring_rule_id TEXT REFERENCES scoring_rules (id) ON DELETE SET NULL,
  score_change    INTEGER NOT NULL,
  reason          TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_friend_scores_friend ON friend_scores (friend_id);
CREATE INDEX IF NOT EXISTS idx_friend_scores_created ON friend_scores (created_at);
CREATE TABLE IF NOT EXISTS templates (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  category        TEXT NOT NULL DEFAULT 'general',
  message_type    TEXT NOT NULL CHECK (message_type IN ('text', 'image', 'flex', 'carousel')),
  message_content TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_templates_category ON templates (category);
CREATE TABLE IF NOT EXISTS operators (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('admin', 'operator')),
  is_active  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chats (
  id            TEXT PRIMARY KEY,
  friend_id     TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  operator_id   TEXT REFERENCES operators (id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'in_progress', 'resolved')),
  notes         TEXT,
  last_message_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chats_friend ON chats (friend_id);
CREATE INDEX IF NOT EXISTS idx_chats_operator ON chats (operator_id);
CREATE INDEX IF NOT EXISTS idx_chats_status ON chats (status);
CREATE TABLE IF NOT EXISTS notification_rules (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  event_type   TEXT NOT NULL,                    -- friend_add, keyword_match, high_score, form_submit, cv_fire
  conditions   TEXT NOT NULL DEFAULT '{}',       -- JSON: 閾値等の条件
  channels     TEXT NOT NULL DEFAULT '["webhook"]', -- JSON配列: ["webhook","email","dashboard"]
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS notifications (
  id              TEXT PRIMARY KEY,
  rule_id         TEXT REFERENCES notification_rules (id) ON DELETE SET NULL,
  event_type      TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  channel         TEXT NOT NULL,                 -- webhook, email, dashboard
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  metadata        TEXT,                          -- JSON
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications (status);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications (created_at);
CREATE TABLE IF NOT EXISTS stripe_events (
  id               TEXT PRIMARY KEY,
  stripe_event_id  TEXT NOT NULL UNIQUE,         -- Stripe Event ID (冪等性)
  event_type       TEXT NOT NULL,                -- payment_intent.succeeded, customer.subscription.*
  friend_id        TEXT REFERENCES friends (id) ON DELETE SET NULL,
  amount           REAL,
  currency         TEXT,
  metadata         TEXT,                         -- JSON
  processed_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stripe_events_friend ON stripe_events (friend_id);
CREATE INDEX IF NOT EXISTS idx_stripe_events_type ON stripe_events (event_type);
CREATE TABLE IF NOT EXISTS account_health_logs (
  id              TEXT PRIMARY KEY,
  line_account_id TEXT NOT NULL,
  error_code      INTEGER,
  error_count     INTEGER NOT NULL DEFAULT 0,
  check_period    TEXT NOT NULL,                 -- チェック期間 (ISO 8601)
  risk_level      TEXT NOT NULL DEFAULT 'normal' CHECK (risk_level IN ('normal', 'warning', 'danger')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_health_logs_account ON account_health_logs (line_account_id);
CREATE TABLE IF NOT EXISTS account_migrations (
  id               TEXT PRIMARY KEY,
  from_account_id  TEXT NOT NULL,
  to_account_id    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'failed')),
  migrated_count   INTEGER NOT NULL DEFAULT 0,
  total_count      INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at     TEXT
);
CREATE TABLE IF NOT EXISTS automations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  event_type  TEXT NOT NULL,                     -- friend_add, tag_change, score_threshold, cv_fire, message_received, calendar_booked
  conditions  TEXT NOT NULL DEFAULT '{}',        -- JSON: イベント条件
  actions     TEXT NOT NULL DEFAULT '[]',        -- JSON配列: [{type:"add_tag",params:{tagId:"..."}}, ...]
  is_active   INTEGER NOT NULL DEFAULT 1,
  priority    INTEGER NOT NULL DEFAULT 0,        -- 実行順序
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_automations_event ON automations (event_type);
CREATE INDEX IF NOT EXISTS idx_automations_active ON automations (is_active);
CREATE TABLE IF NOT EXISTS automation_logs (
  id             TEXT PRIMARY KEY,
  automation_id  TEXT NOT NULL REFERENCES automations (id) ON DELETE CASCADE,
  friend_id      TEXT REFERENCES friends (id) ON DELETE SET NULL,
  event_data     TEXT,                           -- JSON: トリガーイベントデータ
  actions_result TEXT,                           -- JSON: 各アクションの実行結果
  status         TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'partial', 'failed')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_automation_logs_automation ON automation_logs (automation_id);
-- ==== from 003_entry_routes.sql ====
CREATE TABLE IF NOT EXISTS entry_routes (
  id          TEXT PRIMARY KEY,
  ref_code    TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL,
  tag_id      TEXT REFERENCES tags (id) ON DELETE SET NULL,
  scenario_id TEXT REFERENCES scenarios (id) ON DELETE SET NULL,
  redirect_url TEXT,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_entry_routes_ref ON entry_routes (ref_code);
CREATE TABLE IF NOT EXISTS ref_tracking (
  id              TEXT PRIMARY KEY,
  ref_code        TEXT NOT NULL,
  friend_id       TEXT REFERENCES friends (id) ON DELETE CASCADE,
  entry_route_id  TEXT REFERENCES entry_routes (id) ON DELETE SET NULL,
  source_url      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ref_tracking_ref    ON ref_tracking (ref_code);
CREATE INDEX IF NOT EXISTS idx_ref_tracking_friend ON ref_tracking (friend_id);
-- ==== from 006_tracked_links.sql ====
CREATE TABLE IF NOT EXISTS tracked_links (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  original_url TEXT NOT NULL,
  tag_id TEXT REFERENCES tags (id) ON DELETE SET NULL,
  scenario_id TEXT REFERENCES scenarios (id) ON DELETE SET NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  click_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS link_clicks (
  id TEXT PRIMARY KEY,
  tracked_link_id TEXT NOT NULL REFERENCES tracked_links (id) ON DELETE CASCADE,
  friend_id TEXT REFERENCES friends (id) ON DELETE SET NULL,
  clicked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_link_clicks_link ON link_clicks (tracked_link_id);
CREATE INDEX IF NOT EXISTS idx_link_clicks_friend ON link_clicks (friend_id);
-- ==== from 007_forms.sql ====
CREATE TABLE IF NOT EXISTS forms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  fields TEXT NOT NULL DEFAULT '[]',
  on_submit_tag_id TEXT REFERENCES tags (id) ON DELETE SET NULL,
  on_submit_scenario_id TEXT REFERENCES scenarios (id) ON DELETE SET NULL,
  save_to_metadata INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  submit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS form_submissions (
  id TEXT PRIMARY KEY,
  form_id TEXT NOT NULL REFERENCES forms (id) ON DELETE CASCADE,
  friend_id TEXT REFERENCES friends (id) ON DELETE SET NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_form_submissions_form ON form_submissions (form_id);
CREATE INDEX IF NOT EXISTS idx_form_submissions_friend ON form_submissions (friend_id);
-- ==== from 008_multi_account.sql ====
ALTER TABLE friends ADD COLUMN line_account_id TEXT REFERENCES line_accounts(id);
ALTER TABLE scenarios ADD COLUMN line_account_id TEXT;
ALTER TABLE broadcasts ADD COLUMN line_account_id TEXT;
ALTER TABLE reminders ADD COLUMN line_account_id TEXT;
ALTER TABLE automations ADD COLUMN line_account_id TEXT;
ALTER TABLE chats ADD COLUMN line_account_id TEXT;
ALTER TABLE line_accounts ADD COLUMN login_channel_id TEXT;
ALTER TABLE line_accounts ADD COLUMN login_channel_secret TEXT;
ALTER TABLE line_accounts ADD COLUMN liff_id TEXT;
-- ==== from 009_delivery_type.sql ====
ALTER TABLE messages_log ADD COLUMN delivery_type TEXT CHECK (delivery_type IN ('push', 'reply'));
-- ==== from 009_token_expiry.sql ====
ALTER TABLE line_accounts ADD COLUMN token_expires_at TEXT;
-- ==== from 010_ad_conversions.sql ====
ALTER TABLE ref_tracking ADD COLUMN fbclid TEXT;
ALTER TABLE ref_tracking ADD COLUMN gclid TEXT;
ALTER TABLE ref_tracking ADD COLUMN twclid TEXT;
ALTER TABLE ref_tracking ADD COLUMN ttclid TEXT;
ALTER TABLE ref_tracking ADD COLUMN utm_source TEXT;
ALTER TABLE ref_tracking ADD COLUMN utm_medium TEXT;
ALTER TABLE ref_tracking ADD COLUMN utm_campaign TEXT;
ALTER TABLE ref_tracking ADD COLUMN user_agent TEXT;
ALTER TABLE ref_tracking ADD COLUMN ip_address TEXT;
CREATE TABLE IF NOT EXISTS ad_platforms (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  display_name TEXT,
  config       TEXT NOT NULL DEFAULT '{}',
  is_active    INTEGER DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE TABLE IF NOT EXISTS ad_conversion_logs (
  id                  TEXT PRIMARY KEY,
  ad_platform_id      TEXT NOT NULL,
  friend_id           TEXT NOT NULL,
  conversion_point_id TEXT,
  event_name          TEXT NOT NULL,
  click_id            TEXT,
  click_id_type       TEXT,
  status              TEXT DEFAULT 'pending',
  request_body        TEXT,
  response_body       TEXT,
  error_message       TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE INDEX IF NOT EXISTS idx_ad_conversion_logs_platform ON ad_conversion_logs (ad_platform_id);
CREATE INDEX IF NOT EXISTS idx_ad_conversion_logs_friend ON ad_conversion_logs (friend_id);
CREATE INDEX IF NOT EXISTS idx_ad_conversion_logs_status ON ad_conversion_logs (status);
-- ==== from 011_staff_members.sql ====
CREATE TABLE IF NOT EXISTS staff_members (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  email      TEXT,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'staff')),
  api_key    TEXT UNIQUE NOT NULL,
  is_active  INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_members_api_key ON staff_members(api_key);
CREATE INDEX IF NOT EXISTS idx_staff_members_role ON staff_members(role);
-- ==== from 012_alt_text.sql ====
ALTER TABLE broadcasts ADD COLUMN alt_text TEXT;
-- ==== from 013_broadcast_insights.sql ====
ALTER TABLE broadcasts ADD COLUMN line_request_id TEXT;
ALTER TABLE broadcasts ADD COLUMN aggregation_unit TEXT;
CREATE TABLE IF NOT EXISTS broadcast_insights (
  id                  TEXT PRIMARY KEY,
  broadcast_id        TEXT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
  delivered           INTEGER,
  unique_impression   INTEGER,
  unique_click        INTEGER,
  unique_media_played INTEGER,
  open_rate           REAL,
  click_rate          REAL,
  raw_response        TEXT,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
  retry_count         INTEGER NOT NULL DEFAULT 0,
  fetched_at          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE INDEX IF NOT EXISTS idx_broadcast_insights_broadcast_id ON broadcast_insights(broadcast_id);
CREATE INDEX IF NOT EXISTS idx_broadcast_insights_status ON broadcast_insights(status);
-- ==== from 014_form_submit_message.sql ====
ALTER TABLE forms ADD COLUMN on_submit_message_type TEXT CHECK (on_submit_message_type IN ('text', 'flex')) DEFAULT NULL;
ALTER TABLE forms ADD COLUMN on_submit_message_content TEXT DEFAULT NULL;
-- ==== from 015_auto_reply_account.sql ====
ALTER TABLE auto_replies ADD COLUMN line_account_id TEXT DEFAULT NULL;
-- ==== from 016_traffic_pools.sql ====
CREATE TABLE traffic_pools (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  active_account_id TEXT NOT NULL REFERENCES line_accounts(id),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- ==== from 017_form_webhook.sql ====
ALTER TABLE forms ADD COLUMN on_submit_webhook_url TEXT;
ALTER TABLE forms ADD COLUMN on_submit_webhook_headers TEXT;
ALTER TABLE forms ADD COLUMN on_submit_webhook_fail_message TEXT;
-- ==== from 018_broadcast_queue.sql ====
ALTER TABLE broadcasts ADD COLUMN batch_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE broadcasts ADD COLUMN segment_conditions TEXT;
-- ==== from 018_message_templates.sql ====
CREATE TABLE IF NOT EXISTS message_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  message_type TEXT NOT NULL CHECK (message_type IN ('text', 'flex')),
  message_content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- ==== from 019_pool_accounts.sql ====
CREATE TABLE IF NOT EXISTS pool_accounts (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES traffic_pools(id) ON DELETE CASCADE,
  line_account_id TEXT NOT NULL REFERENCES line_accounts(id) ON DELETE CASCADE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(pool_id, line_account_id)
);
INSERT OR IGNORE INTO pool_accounts (id, pool_id, line_account_id, is_active, created_at)
SELECT
  lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(2)) || '-' || hex(randomblob(6))),
  tp.id,
  tp.active_account_id,
  1,
  datetime('now')
FROM traffic_pools tp
WHERE tp.active_account_id IS NOT NULL;
-- ==== from 020_tracked_link_intro.sql ====
ALTER TABLE tracked_links ADD COLUMN intro_template_id TEXT REFERENCES message_templates (id) ON DELETE SET NULL;
-- ==== from 021_tracked_link_reward.sql ====
ALTER TABLE tracked_links ADD COLUMN reward_template_id TEXT REFERENCES message_templates (id) ON DELETE SET NULL;
-- ==== from 022_friend_first_tracked_link.sql ====
ALTER TABLE friends ADD COLUMN first_tracked_link_id TEXT REFERENCES tracked_links (id) ON DELETE SET NULL;
-- ==== from 023_friend_ig_igsid.sql ====
ALTER TABLE friends ADD COLUMN ig_igsid TEXT;
CREATE INDEX IF NOT EXISTS idx_friends_ig_igsid ON friends (ig_igsid);
-- ==== from 024_form_opens.sql ====
CREATE TABLE IF NOT EXISTS form_opens (
  id TEXT PRIMARY KEY,
  form_id TEXT NOT NULL,
  friend_id TEXT,
  friend_name TEXT,
  opened_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_form_opens_form ON form_opens (form_id, opened_at);
-- ==== from 025_account_settings.sql ====
CREATE TABLE IF NOT EXISTS account_settings (
  id              TEXT PRIMARY KEY,
  line_account_id TEXT NOT NULL,
  key             TEXT NOT NULL,
  value           TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE(line_account_id, key)
);
-- ==== from 026_delivery_type_test.sql ====
SELECT 1;
-- ==== from 027_dedup_delivery.sql ====
DELETE FROM friend_scenarios
WHERE status != 'completed' AND id NOT IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY friend_id, scenario_id
      ORDER BY
        CASE status WHEN 'active' THEN 0 WHEN 'delivering' THEN 0 ELSE 1 END,
        current_step_order DESC,
        started_at ASC
    ) AS rn
    FROM friend_scenarios
    WHERE status != 'completed'
  ) WHERE rn = 1
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_scenarios_unique
ON friend_scenarios (friend_id, scenario_id) WHERE status != 'completed';
CREATE TABLE friend_scenarios_new (
  id                 TEXT PRIMARY KEY,
  friend_id          TEXT NOT NULL REFERENCES friends (id) ON DELETE CASCADE,
  scenario_id        TEXT NOT NULL REFERENCES scenarios (id) ON DELETE CASCADE,
  current_step_order INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'delivering')) DEFAULT 'active',
  started_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  next_delivery_at   TEXT,
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
INSERT INTO friend_scenarios_new SELECT * FROM friend_scenarios;
DROP TABLE friend_scenarios;
ALTER TABLE friend_scenarios_new RENAME TO friend_scenarios;
CREATE INDEX IF NOT EXISTS idx_friend_scenarios_next_delivery_at ON friend_scenarios (next_delivery_at);
CREATE INDEX IF NOT EXISTS idx_friend_scenarios_status ON friend_scenarios (status);
CREATE INDEX IF NOT EXISTS idx_friend_scenarios_friend_id ON friend_scenarios (friend_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_scenarios_unique ON friend_scenarios (friend_id, scenario_id) WHERE status != 'completed';
-- ==== from 028_messages_log_source.sql ====
ALTER TABLE messages_log ADD COLUMN source TEXT;
UPDATE messages_log SET source = 'user' WHERE direction = 'incoming';
UPDATE messages_log SET source = 'broadcast' WHERE direction = 'outgoing' AND broadcast_id IS NOT NULL;
UPDATE messages_log SET source = 'broadcast' WHERE direction = 'outgoing' AND delivery_type = 'test' AND source IS NULL;
UPDATE messages_log SET source = 'scenario' WHERE direction = 'outgoing' AND scenario_step_id IS NOT NULL AND source IS NULL;
UPDATE messages_log SET source = 'auto_reply' WHERE direction = 'outgoing' AND delivery_type = 'reply' AND source IS NULL;
UPDATE messages_log SET source = 'manual' WHERE source IS NULL AND direction = 'outgoing';
CREATE INDEX IF NOT EXISTS idx_messages_log_friend_source ON messages_log (friend_id, source);
CREATE INDEX IF NOT EXISTS idx_messages_log_friend_direction_created ON messages_log (friend_id, direction, created_at);
-- ==== from 029_account_management_v2.sql ====
ALTER TABLE line_accounts ADD COLUMN country TEXT;
ALTER TABLE line_accounts ADD COLUMN role TEXT;
ALTER TABLE line_accounts ADD COLUMN display_order INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_line_accounts_display_order
  ON line_accounts (display_order, created_at);
UPDATE line_accounts SET display_order = (
  SELECT COUNT(*) FROM line_accounts la2
  WHERE la2.created_at < line_accounts.created_at
     OR (la2.created_at = line_accounts.created_at AND la2.id < line_accounts.id)
) WHERE display_order = 0;
CREATE TABLE broadcasts_new (
  id                 TEXT PRIMARY KEY,
  title              TEXT NOT NULL,
  message_type       TEXT NOT NULL CHECK (message_type IN ('text', 'image', 'flex')),
  message_content    TEXT NOT NULL,
  target_type        TEXT NOT NULL CHECK (target_type IN ('all', 'tag', 'segment', 'multi-account-dedup')) DEFAULT 'all',
  target_tag_id      TEXT REFERENCES tags (id) ON DELETE SET NULL,
  status             TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'sending', 'sent')) DEFAULT 'draft',
  scheduled_at       TEXT,
  sent_at            TEXT,
  total_count        INTEGER NOT NULL DEFAULT 0,
  success_count      INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  line_account_id    TEXT,
  alt_text           TEXT,
  line_request_id    TEXT,
  aggregation_unit   TEXT,
  batch_offset       INTEGER NOT NULL DEFAULT 0,
  segment_conditions TEXT,
  account_ids        TEXT CHECK (account_ids IS NULL OR json_valid(account_ids)),
  dedup_priority     TEXT CHECK (dedup_priority IS NULL OR json_valid(dedup_priority)),
  failed_account_ids TEXT CHECK (failed_account_ids IS NULL OR json_valid(failed_account_ids))
);
INSERT INTO broadcasts_new (
  id, title, message_type, message_content, target_type, target_tag_id, status,
  scheduled_at, sent_at, total_count, success_count, created_at,
  line_account_id, alt_text, line_request_id, aggregation_unit, batch_offset, segment_conditions
) SELECT
  id, title, message_type, message_content, target_type, target_tag_id, status,
  scheduled_at, sent_at, total_count, success_count, created_at,
  line_account_id, alt_text, line_request_id, aggregation_unit, batch_offset, segment_conditions
FROM broadcasts;
DROP TABLE broadcasts;
ALTER TABLE broadcasts_new RENAME TO broadcasts;
CREATE INDEX IF NOT EXISTS idx_broadcasts_status ON broadcasts (status);
-- ==== from 030_dedup_progress.sql ====
ALTER TABLE broadcasts ADD COLUMN dedup_progress TEXT;
-- ==== from 031_batch_lock_at.sql ====
ALTER TABLE broadcasts ADD COLUMN batch_lock_at TEXT;
UPDATE broadcasts
   SET batch_lock_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')
 WHERE status = 'sending' AND batch_offset = -1 AND batch_lock_at IS NULL;
-- ==== from 032_messages_log_line_account_id.sql ====
ALTER TABLE messages_log ADD COLUMN line_account_id TEXT;
CREATE INDEX IF NOT EXISTS idx_messages_log_broadcast_id ON messages_log(broadcast_id);
-- ==== from 033_auto_replies_template_id.sql ====
ALTER TABLE auto_replies ADD COLUMN template_id TEXT
  REFERENCES templates(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_auto_replies_template_id
  ON auto_replies(template_id);
-- ==== from 034_webhook_secret_required.sql ====
UPDATE incoming_webhooks
   SET is_active = 0,
       updated_at = strftime('%Y-%m-%dT%H:%M:%S', 'now', '+9 hours') || '.000+09:00'
 WHERE secret IS NULL
    OR LENGTH(secret) < 32;
UPDATE outgoing_webhooks
   SET is_active = 0,
       updated_at = strftime('%Y-%m-%dT%H:%M:%S', 'now', '+9 hours') || '.000+09:00'
 WHERE secret IS NULL
    OR LENGTH(secret) < 32
    OR url IS NULL
    -- Require https:// + a non-empty host that does not start with a meta
    -- character. Catches schema-only and obviously-malformed values like
    -- 'https://', 'https://:443', 'https://?foo', 'https://#x' that the
    -- runtime URL validator rejects but a naive `LIKE 'https://_%'` accepts.
    -- Edge cases that slip through here are still fail-closed at the API
    -- (PUT activation gate) and at delivery time (validateHttpsUrl).
    OR url NOT LIKE 'https://_%'
    OR url LIKE 'https://:%'
    OR url LIKE 'https://?%'
    OR url LIKE 'https://#%'
    OR url LIKE 'https://[%';
-- ==== from 035_rich_menu_groups.sql ====
CREATE TABLE IF NOT EXISTS rich_menu_groups (
  id                 TEXT PRIMARY KEY,
  account_id         TEXT NOT NULL REFERENCES line_accounts(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  chat_bar_text      TEXT NOT NULL,
  size               TEXT NOT NULL CHECK (size IN ('large','compact')),
  default_page_id    TEXT,
  is_default_for_all INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  publishing_at      TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE TABLE IF NOT EXISTS rich_menu_pages (
  id                 TEXT PRIMARY KEY,
  group_id           TEXT NOT NULL REFERENCES rich_menu_groups(id) ON DELETE CASCADE,
  order_index        INTEGER NOT NULL,
  name               TEXT NOT NULL,
  alias_id           TEXT NOT NULL,
  line_richmenu_id   TEXT,
  image_r2_key       TEXT,
  image_content_type TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (group_id, order_index)
);
CREATE TABLE IF NOT EXISTS rich_menu_areas (
  id              TEXT PRIMARY KEY,
  page_id         TEXT NOT NULL REFERENCES rich_menu_pages(id) ON DELETE CASCADE,
  bounds_x        INTEGER NOT NULL,
  bounds_y        INTEGER NOT NULL,
  bounds_width    INTEGER NOT NULL,
  bounds_height   INTEGER NOT NULL,
  action_type     TEXT NOT NULL CHECK (action_type IN ('uri','message','postback','richmenuswitch')),
  action_data     TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
CREATE INDEX IF NOT EXISTS idx_rich_menu_pages_group  ON rich_menu_pages(group_id, order_index);
CREATE INDEX IF NOT EXISTS idx_rich_menu_areas_page   ON rich_menu_areas(page_id);
CREATE INDEX IF NOT EXISTS idx_rich_menu_groups_account ON rich_menu_groups(account_id, status);
-- ==== from 036_booking.sql ====
CREATE TABLE IF NOT EXISTS menus (
  id                    TEXT PRIMARY KEY,
  line_account_id       TEXT NOT NULL,
  name                  TEXT NOT NULL,
  category_label        TEXT,
  description           TEXT,
  duration_minutes      INTEGER NOT NULL,
  buffer_after_minutes  INTEGER NOT NULL DEFAULT 0,
  base_price            INTEGER NOT NULL,
  sort_order            INTEGER NOT NULL DEFAULT 0,
  is_active             INTEGER NOT NULL DEFAULT 1,
  deleted_at            TEXT,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (line_account_id) REFERENCES line_accounts(id)
);
CREATE INDEX IF NOT EXISTS idx_menus_account_sort ON menus (line_account_id, sort_order);
CREATE TABLE IF NOT EXISTS staff (
  id                       TEXT PRIMARY KEY,
  line_account_id          TEXT NOT NULL,
  name                     TEXT NOT NULL,
  display_name             TEXT NOT NULL,
  role                     TEXT,
  profile_image_url        TEXT,
  bio                      TEXT,
  sort_order               INTEGER NOT NULL DEFAULT 0,
  is_designation_optional  INTEGER NOT NULL DEFAULT 0,
  is_active                INTEGER NOT NULL DEFAULT 1,
  deleted_at               TEXT,
  created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (line_account_id) REFERENCES line_accounts(id)
);
CREATE INDEX IF NOT EXISTS idx_staff_account_sort ON staff (line_account_id, sort_order);
CREATE TABLE IF NOT EXISTS staff_menus (
  staff_id                  TEXT NOT NULL,
  menu_id                   TEXT NOT NULL,
  is_offered                INTEGER NOT NULL DEFAULT 1,
  override_duration_minutes INTEGER,
  override_price            INTEGER,
  PRIMARY KEY (staff_id, menu_id),
  FOREIGN KEY (staff_id) REFERENCES staff(id),
  FOREIGN KEY (menu_id) REFERENCES menus(id)
);
CREATE TABLE IF NOT EXISTS staff_shifts (
  id          TEXT PRIMARY KEY,
  staff_id    TEXT NOT NULL,
  work_date   TEXT NOT NULL,    -- YYYY-MM-DD (JST)
  start_time  TEXT NOT NULL,    -- HH:MM (JST)
  end_time    TEXT NOT NULL,    -- HH:MM (JST)
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (staff_id, work_date),
  FOREIGN KEY (staff_id) REFERENCES staff(id)
);
CREATE INDEX IF NOT EXISTS idx_shifts_staff_date ON staff_shifts (staff_id, work_date);
CREATE TABLE IF NOT EXISTS bookings (
  id                      TEXT PRIMARY KEY,
  line_account_id         TEXT NOT NULL,
  friend_id               TEXT NOT NULL,        -- friends.id
  staff_id                TEXT NOT NULL,
  menu_id                 TEXT NOT NULL,
  starts_at               TEXT NOT NULL,        -- UTC ISO8601 (Z)
  ends_at                 TEXT NOT NULL,        -- UTC ISO8601 (Z)
  block_ends_at           TEXT NOT NULL,        -- ends_at + buffer_after。衝突判定
  status                  TEXT NOT NULL CHECK (status IN ('requested','confirmed','rejected','expired','cancelled','completed','no_show')),
  customer_note           TEXT,
  internal_note           TEXT,
  price_at_booking        INTEGER NOT NULL,
  requested_at            TEXT NOT NULL,        -- UTC ISO8601
  decided_at              TEXT,                 -- UTC ISO8601
  decided_by_staff_id     TEXT,
  external_event_id       TEXT,                 -- Phase 3 余地 (Google Calendar)
  external_calendar_id    TEXT,                 -- Phase 3 余地
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (line_account_id) REFERENCES line_accounts(id),
  FOREIGN KEY (friend_id) REFERENCES friends(id),
  FOREIGN KEY (staff_id) REFERENCES staff(id),
  FOREIGN KEY (menu_id) REFERENCES menus(id)
);
CREATE INDEX IF NOT EXISTS idx_bookings_account_status_starts ON bookings (line_account_id, status, starts_at);
CREATE INDEX IF NOT EXISTS idx_bookings_staff_overlap ON bookings (staff_id, status, starts_at, block_ends_at);
CREATE INDEX IF NOT EXISTS idx_bookings_friend_starts ON bookings (friend_id, starts_at DESC);
CREATE TABLE IF NOT EXISTS booking_idempotency_keys (
  key              TEXT PRIMARY KEY,
  line_account_id  TEXT NOT NULL,
  friend_id        TEXT NOT NULL,
  response_status  INTEGER NOT NULL,
  response_body    TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  expires_at       TEXT NOT NULL                  -- UTC ISO8601
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON booking_idempotency_keys (expires_at);
CREATE TABLE IF NOT EXISTS booking_reminders (
  id            TEXT PRIMARY KEY,
  booking_id    TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('day_before','hours_before')),
  scheduled_at  TEXT NOT NULL,                                -- UTC ISO8601
  sent_at       TEXT,                                         -- UTC ISO8601
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','failed_permanent','cancelled')),
  retry_count   INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  FOREIGN KEY (booking_id) REFERENCES bookings(id)
);
CREATE INDEX IF NOT EXISTS idx_reminders_status_scheduled ON booking_reminders (status, scheduled_at);
-- ==== from 037_event_booking.sql ====
CREATE TABLE IF NOT EXISTS events (
  id                            TEXT PRIMARY KEY,
  line_account_id               TEXT NOT NULL,
  name                          TEXT NOT NULL,
  venue_name                    TEXT,
  venue_url                     TEXT,
  image_url                     TEXT,
  description                   TEXT,
  description_centered          INTEGER NOT NULL DEFAULT 0,
  max_bookings_per_friend       INTEGER,
  requires_approval             INTEGER NOT NULL DEFAULT 0,
  cancel_deadline_hours_before  INTEGER,
  reminder_day_before_enabled   INTEGER NOT NULL DEFAULT 1,
  reminder_hours_before         INTEGER,
  is_published                  INTEGER NOT NULL DEFAULT 0,
  folder_id                     TEXT,
  sort_order                    INTEGER NOT NULL DEFAULT 0,
  deleted_at                    TEXT,
  created_at                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (line_account_id) REFERENCES line_accounts(id)
);
CREATE INDEX IF NOT EXISTS idx_events_account_published_sort ON events (line_account_id, is_published, sort_order);
CREATE TABLE IF NOT EXISTS event_slots (
  id          TEXT PRIMARY KEY,
  event_id    TEXT NOT NULL,
  starts_at   TEXT NOT NULL,
  ends_at     TEXT NOT NULL,
  capacity    INTEGER,
  is_active   INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  deleted_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (event_id) REFERENCES events(id)
);
CREATE INDEX IF NOT EXISTS idx_event_slots_event_starts ON event_slots (event_id, starts_at);
CREATE TABLE IF NOT EXISTS event_bookings (
  id                    TEXT PRIMARY KEY,
  line_account_id       TEXT NOT NULL,
  event_id              TEXT NOT NULL,
  slot_id               TEXT NOT NULL,
  friend_id             TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN ('requested','confirmed','rejected','cancelled','expired','no_show','attended')),
  customer_note         TEXT,
  internal_note         TEXT,
  requested_at          TEXT NOT NULL,
  decided_at            TEXT,
  decided_by_staff_id   TEXT,
  cancelled_at          TEXT,
  cancelled_by          TEXT CHECK (cancelled_by IN ('friend','admin','system')),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  FOREIGN KEY (line_account_id) REFERENCES line_accounts(id),
  FOREIGN KEY (event_id) REFERENCES events(id),
  FOREIGN KEY (slot_id) REFERENCES event_slots(id),
  FOREIGN KEY (friend_id) REFERENCES friends(id)
);
CREATE INDEX IF NOT EXISTS idx_event_bookings_account_status_event ON event_bookings (line_account_id, status, event_id);
CREATE INDEX IF NOT EXISTS idx_event_bookings_slot_status ON event_bookings (slot_id, status);
CREATE INDEX IF NOT EXISTS idx_event_bookings_friend_requested ON event_bookings (friend_id, requested_at DESC);
CREATE TABLE IF NOT EXISTS event_booking_reminders (
  id            TEXT PRIMARY KEY,
  booking_id    TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('day_before','hours_before')),
  scheduled_at  TEXT NOT NULL,
  sent_at       TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','failed_permanent','cancelled')),
  retry_count   INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  FOREIGN KEY (booking_id) REFERENCES event_bookings(id)
);
CREATE INDEX IF NOT EXISTS idx_event_booking_reminders_status_scheduled ON event_booking_reminders (status, scheduled_at);
CREATE TABLE IF NOT EXISTS event_booking_idempotency_keys (
  key              TEXT PRIMARY KEY,
  line_account_id  TEXT NOT NULL,
  friend_id        TEXT NOT NULL,
  response_status  INTEGER NOT NULL,
  response_body    TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  expires_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_booking_idempotency_expires ON event_booking_idempotency_keys (expires_at);
-- ==== from 037_scenario_delivery_mode.sql ====
SELECT 1;
-- ==== from 038_entry_routes_pool_and_push.sql ====
ALTER TABLE entry_routes
  ADD COLUMN pool_id TEXT REFERENCES traffic_pools (id) ON DELETE SET NULL;
ALTER TABLE entry_routes
  ADD COLUMN intro_template_id TEXT REFERENCES message_templates (id) ON DELETE SET NULL;
ALTER TABLE entry_routes
  ADD COLUMN run_account_friend_add_scenarios INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_entry_routes_pool ON entry_routes (pool_id);
-- ==== from 038_scenario_templates_and_stats.sql ====
ALTER TABLE scenario_steps ADD COLUMN template_id TEXT REFERENCES templates(id) ON DELETE SET NULL;
ALTER TABLE scenario_steps ADD COLUMN on_reach_tag_id TEXT REFERENCES tags(id) ON DELETE SET NULL;
ALTER TABLE messages_log ADD COLUMN template_id_at_send TEXT;
-- ==== from 039_default_main_pool.sql ====
INSERT OR IGNORE INTO traffic_pools (
  id, slug, name, active_account_id, is_active, created_at, updated_at
)
SELECT
  lower(hex(randomblob(16))),
  'main',
  'メインプール',
  (SELECT id FROM line_accounts ORDER BY created_at ASC LIMIT 1),
  1,
  datetime('now'),
  datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM traffic_pools WHERE slug = 'main')
  AND EXISTS (SELECT 1 FROM line_accounts);
INSERT OR IGNORE INTO pool_accounts (
  id, pool_id, line_account_id, is_active, created_at
)
SELECT
  lower(hex(randomblob(16))),
  (SELECT id FROM traffic_pools WHERE slug = 'main'),
  la.id,
  1,
  datetime('now')
FROM line_accounts la
WHERE EXISTS (SELECT 1 FROM traffic_pools WHERE slug = 'main')
  AND NOT EXISTS (
    SELECT 1 FROM pool_accounts pa WHERE pa.line_account_id = la.id
  );
-- ==== from 040_events_multi_account.sql ====
ALTER TABLE events ADD COLUMN target_type TEXT NOT NULL DEFAULT 'single'
  CHECK (target_type IN ('single', 'multi-account-dedup'));
ALTER TABLE events ADD COLUMN account_ids TEXT
  CHECK (account_ids IS NULL OR json_valid(account_ids));
ALTER TABLE events ADD COLUMN dedup_priority TEXT
  CHECK (dedup_priority IS NULL OR json_valid(dedup_priority));
ALTER TABLE events ADD COLUMN failed_account_ids TEXT
  CHECK (failed_account_ids IS NULL OR json_valid(failed_account_ids));
ALTER TABLE event_bookings ADD COLUMN identity_key TEXT;
UPDATE event_bookings SET identity_key = 'solo:' || id WHERE identity_key IS NULL;
CREATE INDEX idx_event_bookings_identity_status
  ON event_bookings (event_id, identity_key, status);
-- ==== from 041_account_og_defaults.sql ====
ALTER TABLE line_accounts ADD COLUMN og_site_name TEXT;
ALTER TABLE line_accounts ADD COLUMN og_default_image_url TEXT;
ALTER TABLE line_accounts ADD COLUMN og_default_description TEXT;
-- ==== from 041_event_custom_messages.sql ====
ALTER TABLE events ADD COLUMN confirmation_message_extra TEXT;
ALTER TABLE events ADD COLUMN reminder_message_extra TEXT;
-- ==== from 041_update_history.sql ====
CREATE TABLE IF NOT EXISTS update_history (
  id                          TEXT PRIMARY KEY,
  started_at                  INTEGER NOT NULL,
  completed_at                INTEGER,
  from_version                TEXT NOT NULL,
  to_version                  TEXT NOT NULL,
  status                      TEXT NOT NULL CHECK (status IN ('running','success','failed','rolled_back')),
  snapshot_worker_url         TEXT,
  snapshot_admin_deployment   TEXT,
  snapshot_liff_deployment    TEXT,
  events_jsonl                TEXT NOT NULL DEFAULT '',
  error                       TEXT,
  rollback_of                 TEXT REFERENCES update_history(id),
  rollback_expires_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_update_history_started ON update_history(started_at DESC);
-- ==== from 042_tracked_links_og.sql ====
ALTER TABLE tracked_links ADD COLUMN og_title TEXT;
ALTER TABLE tracked_links ADD COLUMN og_description TEXT;
ALTER TABLE tracked_links ADD COLUMN og_image_url TEXT;
-- ==== from 043_events_og.sql ====
ALTER TABLE events ADD COLUMN og_title TEXT;
ALTER TABLE events ADD COLUMN og_description TEXT;
ALTER TABLE events ADD COLUMN og_image_url TEXT;
-- ==== from 044_forms_og.sql ====
ALTER TABLE forms ADD COLUMN og_title TEXT;
ALTER TABLE forms ADD COLUMN og_description TEXT;
ALTER TABLE forms ADD COLUMN og_image_url TEXT;
-- ==== from 045_menus_auto_tag.sql ====
ALTER TABLE menus ADD COLUMN auto_tag_id TEXT REFERENCES tags(id) ON DELETE SET NULL;
-- ==== from 046_affiliate_links.sql ====
ALTER TABLE affiliates ADD COLUMN friend_id TEXT REFERENCES friends(id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliates_friend ON affiliates(friend_id) WHERE friend_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS affiliate_links (
  id              TEXT PRIMARY KEY,
  affiliate_id    TEXT NOT NULL REFERENCES affiliates(id),
  ref_code        TEXT NOT NULL UNIQUE,
  label           TEXT,
  line_account_id TEXT REFERENCES line_accounts(id),
  is_active       INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  click_count     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_affiliate_links_affiliate ON affiliate_links(affiliate_id);
ALTER TABLE friends ADD COLUMN last_ref_code TEXT;
ALTER TABLE friends ADD COLUMN last_ref_at TEXT;
ALTER TABLE conversion_events ADD COLUMN affiliate_id TEXT REFERENCES affiliates(id);
ALTER TABLE conversion_events ADD COLUMN attributed_ref_code TEXT;
CREATE INDEX IF NOT EXISTS idx_ref_tracking_friend_created ON ref_tracking(friend_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ref_tracking_ref_created ON ref_tracking(ref_code, created_at);
-- ==== from 046_link_tracking_controls.sql ====
ALTER TABLE tracked_links ADD COLUMN line_account_id TEXT REFERENCES line_accounts(id) ON DELETE SET NULL;
ALTER TABLE broadcasts ADD COLUMN track_links INTEGER NOT NULL DEFAULT 1;
-- ==== from 047_affiliate_offers.sql ====
CREATE TABLE IF NOT EXISTS affiliate_offers (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  description     TEXT,
  reward_amount   INTEGER NOT NULL DEFAULT 0,   -- 円/成約（固定額）
  line_account_id TEXT REFERENCES line_accounts(id),
  tag_id          TEXT REFERENCES tags(id),
  scenario_id     TEXT REFERENCES scenarios(id),
  is_active       INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL
);
ALTER TABLE affiliate_links ADD COLUMN offer_id TEXT REFERENCES affiliate_offers(id);
CREATE INDEX IF NOT EXISTS idx_affiliate_links_offer ON affiliate_links(offer_id);
ALTER TABLE conversion_events ADD COLUMN approval_status TEXT
  CHECK (approval_status IN ('pending','approved','rejected'));
ALTER TABLE conversion_events ADD COLUMN approved_at TEXT;
UPDATE conversion_events
   SET approval_status = 'pending'
 WHERE affiliate_id IS NOT NULL
   AND approval_status IS NULL;
-- ==== from 048_chats_friend_unique.sql ====
UPDATE chats SET
  status = (
    SELECT c2.status FROM chats c2
    WHERE c2.friend_id = chats.friend_id
    ORDER BY c2.updated_at DESC, c2.rowid DESC LIMIT 1
  ),
  operator_id = (
    SELECT c2.operator_id FROM chats c2
    WHERE c2.friend_id = chats.friend_id AND c2.operator_id IS NOT NULL
    ORDER BY c2.updated_at DESC, c2.rowid DESC LIMIT 1
  ),
  notes = (
    SELECT c2.notes FROM chats c2
    WHERE c2.friend_id = chats.friend_id AND c2.notes IS NOT NULL
    ORDER BY c2.updated_at DESC, c2.rowid DESC LIMIT 1
  ),
  last_message_at = (
    SELECT MAX(c2.last_message_at) FROM chats c2
    WHERE c2.friend_id = chats.friend_id
  )
WHERE EXISTS (
  SELECT 1 FROM chats c2
  WHERE c2.friend_id = chats.friend_id AND c2.rowid != chats.rowid
);
DELETE FROM chats
WHERE EXISTS (
  SELECT 1 FROM chats c2
  WHERE c2.friend_id = chats.friend_id
    AND (c2.created_at > chats.created_at
         OR (c2.created_at = chats.created_at AND c2.rowid > chats.rowid))
);
DROP INDEX IF EXISTS idx_chats_friend;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_friend_unique ON chats (friend_id);
-- ==== from 049_tracked_links_short_code.sql ====
ALTER TABLE tracked_links ADD COLUMN short_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tracked_links_short_code
  ON tracked_links (short_code) WHERE short_code IS NOT NULL;
-- ==== from 050_ref_tracking_utm_content.sql ====
ALTER TABLE ref_tracking ADD COLUMN utm_content TEXT;
ALTER TABLE ref_tracking ADD COLUMN utm_term TEXT;
-- ==== from manual-037-actualize ====
ALTER TABLE scenarios ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'relative' CHECK (delivery_mode IN ('relative', 'elapsed', 'absolute_time'));
ALTER TABLE scenario_steps ADD COLUMN offset_days INTEGER;
ALTER TABLE scenario_steps ADD COLUMN offset_minutes INTEGER;
ALTER TABLE scenario_steps ADD COLUMN delivery_time TEXT;
