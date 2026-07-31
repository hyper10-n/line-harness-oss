-- 056_payments.sql — 決済・診断連携 (F13) の物理化 (実装要件定義書 §2)
-- Additive only (既存テーブルの再構築なし)。IF NOT EXISTS / ADD COLUMN で再適用可能。
--
-- 共通規則は 053_juku_selection.sql と同じ (TEXT ID・JST TEXT 時刻・INTEGER bool・FK)。
--
-- 時刻書式の境界規則 (§2 冒頭): DDL の DEFAULT (strftime(...)) はサフィックス無し書式で、
-- アプリ書き込み (jstNow() / toJstString = +09:00 付き) と別書式になる。DEFAULT で埋まる列
-- (created_at / updated_at) は表示・監査専用とし、述語・ORDER BY・epoch 変換に使わない。
-- 述語に使う時刻列 (due_at / expired_at / canceled_at / *_claimed_at / session_checked_at 等) は
-- 必ずアプリが toJstString 形式で明示的に書く。

-- ============================================================
-- 決済目的マスタ (発行型 / 購入型)
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_purposes (
  code           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  default_amount INTEGER NOT NULL CHECK (default_amount > 0),
  currency       TEXT NOT NULL DEFAULT 'jpy',
  kind           TEXT NOT NULL CHECK (kind IN ('issued', 'self_serve')),
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

-- JPY は zero-decimal。98000 = ¥98,000 (100 倍しない)
INSERT OR IGNORE INTO payment_purposes (code, name, default_amount, currency, kind)
  VALUES ('juku_tuition', '志望校選び塾 受講料', 98000, 'jpy', 'issued');

-- ============================================================
-- 決済行 (1 対象 = 有効な決済 1 本)
--
-- target_id は polymorphic (purpose ごとに解決先が変わる) なので FK を張らない。
-- 孤児の検出は §12-2 ③ の整合一覧が担う。
-- ============================================================
CREATE TABLE IF NOT EXISTS payments (
  id                    TEXT PRIMARY KEY,
  purpose               TEXT NOT NULL REFERENCES payment_purposes (code),
  target_id             TEXT NOT NULL,
  line_account_id       TEXT NOT NULL REFERENCES line_accounts (id),
  friend_id             TEXT REFERENCES friends (id),
  amount                INTEGER NOT NULL CHECK (amount > 0),
  currency              TEXT NOT NULL DEFAULT 'jpy',
  status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','paid','expired','canceled','failed','refunded')),
  due_at                TEXT NOT NULL,
  stripe_session_id     TEXT UNIQUE,
  stripe_session_url    TEXT,
  session_expires_at    TEXT,
  session_seq           INTEGER NOT NULL DEFAULT 0,
  session_claimed_at    TEXT,
  -- 未確定 claim が残した Session 作成パラメータのスナップショット (同キー再送用 — §6-2)
  session_request       TEXT,
  -- そのスナップショットが属する seq (回収キーを「現 seq−1」と推定しない — §6-2)
  session_request_seq   INTEGER,
  stripe_payment_intent TEXT UNIQUE,
  stripe_charge_id      TEXT,
  livemode              INTEGER,
  paid_at               TEXT,
  refunded_at           TEXT,
  refunded_amount       INTEGER,
  -- 層 1 ポーリングの照会時刻 (再選択の飢餓防止 — §12-5。updated_at の意味を流用しない)
  session_checked_at    TEXT,
  -- expired 化の時刻 (自動辞退の猶予窓の起点 — §9-2。updated_at は他の書き込みで動く)
  expired_at            TEXT,
  -- canceled 化の時刻 (層 1 の「直近 7 日」判定 — §12-5。expired_at と同じ理由)
  canceled_at           TEXT,
  -- 'held' = 人の裁定待ち (canceled→paid 救済 — §5-4)。cron の自動 claim 対象外
  effects_status        TEXT NOT NULL DEFAULT 'pending'
                          CHECK (effects_status IN ('pending','running','done','failed','held')),
  effects_claimed_at    TEXT,
  effects_attempts      INTEGER NOT NULL DEFAULT 0,
  effects_error         TEXT,
  integrity_error       TEXT,
  rev                   TEXT NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

-- 設計の要: 「1 対象 = 有効な決済 1 本」の DB 保証 (refunded は index 外 = 返金後の再発行可)
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_live ON payments (purpose, target_id)
  WHERE status IN ('pending', 'paid');
CREATE INDEX IF NOT EXISTS idx_payments_due ON payments (status, due_at);
CREATE INDEX IF NOT EXISTS idx_payments_effects ON payments (effects_status)
  WHERE effects_status IN ('pending', 'failed', 'running');

-- ============================================================
-- 決済リンク (トークンは応募に紐づき決済行を作り直しても不変 — §6-1)
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_links (
  -- 128bit 乱数の base64url (§6-1)
  token        TEXT PRIMARY KEY,
  purpose      TEXT NOT NULL REFERENCES payment_purposes (code),
  target_id    TEXT NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  open_count   INTEGER NOT NULL DEFAULT 0,
  last_open_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (purpose, target_id)
);

-- ============================================================
-- 決済まわりの LINE 通知 (juku_notifications と同型の 1 回性台帳)
--
-- UNIQUE(payment_id, kind) が「1 決済 × 1 種別は 1 回まで」を DB で保証する。
-- 「存在確認 → INSERT」の 2 手は競合するので採らない (INSERT 自体が claim)。
-- ============================================================
CREATE TABLE IF NOT EXISTS payment_notifications (
  id                TEXT PRIMARY KEY,
  payment_id        TEXT NOT NULL REFERENCES payments (id),
  kind              TEXT NOT NULL CHECK (kind IN ('link','reminder','paid','expired')),
  result            TEXT NOT NULL DEFAULT 'sending'
                      CHECK (result IN ('sending','success','failed','unknown')),
  sent_friend_id    TEXT,
  sent_line_user_id TEXT,
  rendered_content  TEXT,
  messages_log_id   TEXT,
  failure_reason    TEXT,
  rev               TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (payment_id, kind)
);

-- ============================================================
-- Stripe Customer 対応 (保存カードの引き継ぎ — §6-4)
--
-- PK が (friend_id, livemode) の複合なのは test / live の Customer 対応を同時に
-- 保持するため。片方向 UPDATE 方式では live→test→live の往復で live の Customer が
-- 失われ、保存カード引き継ぎ (裁定 #16 の受け入れ条件) が破れる。
-- ============================================================
CREATE TABLE IF NOT EXISTS stripe_customers (
  friend_id          TEXT NOT NULL REFERENCES friends (id),
  livemode           INTEGER NOT NULL,
  stripe_customer_id TEXT NOT NULL UNIQUE,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (friend_id, livemode)
);

-- ============================================================
-- 受講資格喪失の裁定記録 (§10-2)
--
-- juku_activity_log の kind CHECK 拡張 (= テーブル再構築) は採らない: migration が
-- DROP 後に停止すると活動ログが失われ reachedStatusesOf (entitlement 判定・資格喪失
-- ガードの根拠) が縮退する不可逆リスクが、CHECK 1 値の追加という目的に釣り合わない。
-- ============================================================
CREATE TABLE IF NOT EXISTS juku_entitlement_adjudications (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES juku_applications (id),
  action         TEXT NOT NULL CHECK (action IN ('revoke', 'restore')),
  reason         TEXT NOT NULL,
  actor_staff_id TEXT,
  actor_name     TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);

CREATE INDEX IF NOT EXISTS idx_juku_entitlement_adjudications_app
  ON juku_entitlement_adjudications (application_id);

-- ============================================================
-- stripe_events の拡張 (§5 の記録 / 反映分離)
-- ============================================================

-- DEFAULT は 'ignored': migration 適用〜新 Worker 配備の間に旧 Worker が INSERT した行
-- (payload NULL・旧コードがインラインで業務処理済み) を新パイプラインが拾わないため。
-- 新パイプラインの記録 INSERT は process_status='pending' を明示的に書く (§5-2)
ALTER TABLE stripe_events ADD COLUMN process_status TEXT NOT NULL DEFAULT 'ignored'
  CHECK (process_status IN ('pending','processing','done','failed','ignored'));
ALTER TABLE stripe_events ADD COLUMN attempts        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stripe_events ADD COLUMN next_attempt_at TEXT;
-- claim 時刻 (stuck 判定の根拠 — §5-3)
ALTER TABLE stripe_events ADD COLUMN processing_at   TEXT;
ALTER TABLE stripe_events ADD COLUMN last_error      TEXT;
-- 生 JSON (再処理の成立条件)。900KB 超は保存せず NULL + process_status='failed' +
-- attempts=10 + last_error='payload_too_large' 固定 — 切り詰め JSON は parse 不能で
-- 再処理も不能なため「再処理」操作の対象外にする安全弁 (§2-2)
ALTER TABLE stripe_events ADD COLUMN payload         TEXT;
-- event.created (UTC epoch 秒)。DB の JST TEXT 時刻とは別系統 — 混ぜない (§17)
ALTER TABLE stripe_events ADD COLUMN stripe_created  INTEGER;
ALTER TABLE stripe_events ADD COLUMN api_version     TEXT;
ALTER TABLE stripe_events ADD COLUMN livemode        INTEGER;
-- FK なし (legacy イベントは NULL)
ALTER TABLE stripe_events ADD COLUMN payment_id      TEXT;
-- 互換 handler の at-most-once マーカー (§5-3)。attempts は「再処理」で 0 に戻るため
-- 判定に使えない
ALTER TABLE stripe_events ADD COLUMN legacy_applied  INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_stripe_events_retry
  ON stripe_events (process_status, next_attempt_at);

-- ============================================================
-- juku_diagnosis_results の拡張 (§11・封筒メタデータ)
-- ============================================================

ALTER TABLE juku_diagnosis_results ADD COLUMN cohort                  TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN schema_version          INTEGER;
ALTER TABLE juku_diagnosis_results ADD COLUMN engine_version          TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN dataset_version         TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN respondent_display_name TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN child_gender            TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url              TEXT;
-- 封筒の jukuApplicationId 原文 (監査・契約 6 の照合)
ALTER TABLE juku_diagnosis_results ADD COLUMN envelope_application_id TEXT;

-- C6a の 1 回性 claim (§11-6): claim = (state IS NULL OR state='failed') AND attempts<5 →
-- 'sending' + claimed_at + attempts+1 の CAS。push のエラー応答受領 (= 未達確実) のみ
-- 'failed' (自動再試行対象)。'sending' かつ claimed_at 10 分超 (= 結果不明。push 成功後の
-- 停止があり得る) は自動 failed 化しない — §12-2 の「結果不明」一覧に出し、人が sent /
-- failed を確定する (LINE push 取消不能・二重送信防止優先)。
-- 完遂保証は毎分 runner が担う: 対象 = 「state IS NULL かつ application_id 非 NULL かつ
-- result_url 非 NULL かつ superseded=0 かつ archived=0」+「state='failed' かつ attempts<5」
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_send_state    TEXT
  CHECK (result_url_send_state IS NULL OR result_url_send_state IN ('sending','sent','failed'));
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_sent_at       TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_send_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_claimed_at    TEXT;
-- 診断取り込みの整合記録 (生文字列保持・CAS 解消 — seminar の rawError と同じ規則)
ALTER TABLE juku_diagnosis_results ADD COLUMN integrity_error          TEXT;

-- 行を作れない異常 (externalId 欠落・封筒検証エラー等) の永続記録 (§11-6)。
-- 行が無いと juku_diagnosis_results.integrity_error に書けず異常が消失する
CREATE TABLE IF NOT EXISTS juku_diagnosis_intake_errors (
  id               TEXT PRIMARY KEY,
  received_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  -- 検証失敗の事由 (生文字列・CAS 解消)
  reason           TEXT NOT NULL,
  -- マスク済み要約 (externalId 有無・jukuApplicationId 等。payload 本文は入れない)
  envelope_summary TEXT,
  resolved         INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_juku_diagnosis_intake_errors_open
  ON juku_diagnosis_intake_errors (resolved, received_at);

-- ============================================================
-- juku_applications の拡張 (§10-2・資格喪失の裁定)
-- ============================================================

ALTER TABLE juku_applications ADD COLUMN entitlement_revoked_at     TEXT;
ALTER TABLE juku_applications ADD COLUMN entitlement_revoked_reason TEXT;
