-- 054_forms_juku_columns.sql — 既存テーブルへの非破壊 ADD COLUMN (044_forms_og.sql と同型)
--
-- disable_reward_resolution: 1 のフォームでは tracked-link reward の解決を行わない。
--   既定 0 = 既存挙動不変。応募フォームは reward 経路を持たない
-- form_submissions.idempotency_key: submission の作成 INSERT 自体に冪等キーを刻む。
--   応答喪失後の復元は form_submissions WHERE idempotency_key = ? で引く。
--   既存フォームは NULL のまま = 部分 UNIQUE の対象外

ALTER TABLE forms ADD COLUMN disable_reward_resolution INTEGER NOT NULL DEFAULT 0;

ALTER TABLE form_submissions ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_form_submissions_idempotency_key
  ON form_submissions (idempotency_key) WHERE idempotency_key IS NOT NULL;
