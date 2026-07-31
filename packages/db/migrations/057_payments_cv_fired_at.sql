-- 057_payments_cv_fired_at.sql — cv_fire の at-most-once 化 (実装要件定義書 §8-2 (d) / RT-P2-3・4)
-- Additive only。ADD COLUMN で再適用可能 (bootstrap の benign "duplicate column" 許容)。
--
-- 決済 effects の (d) cv_fire は claim が at-least-once のため、stuck 回収の再走・
-- 返金ガードの再走で automation / outgoing webhook を最大 5 回再発火し得た。event-bus に
-- payment_id での受け手 dedup が無いので、発火側に「1 回だけ」を持たせる。この列を
-- CAS で claim し、勝った実行だけが fireEvent する (発火だけ at-most-once)。
-- 述語に使う時刻列なのでアプリが toJstString 形式で明示的に書く (§2 の時刻書式境界規則)。

ALTER TABLE payments ADD COLUMN cv_fired_at TEXT;
