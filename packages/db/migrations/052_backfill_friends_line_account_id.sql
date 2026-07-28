-- friends.line_account_id の既存行バックフィル。
--
-- 経緯: upstream統合(2026-07-27 PR #3)でマルチアカウント対応が入り、管理画面は
-- ほぼ全ページが選択中アカウントの lineAccountId= で API を絞り込むようになった
-- (apps/web/src/contexts/account-context.tsx が先頭アカウントを自動選択)。
-- しかし列追加は既存行を紐付けないため、統合前からの友だちは
-- line_account_id = NULL のままどのアカウントにも一致せず、友だち一覧・
-- ダッシュボードの友だち数が 0 件表示になっていた(データ自体は消えていない)。
-- inbound イベントを起こした友だちは webhook 側
-- (apps/worker/src/routes/webhook.ts ensureFriendFromWebhookUser)が紐付け直す
-- ため自然回復するが、統合以降 1 度も反応していない沈黙友だちは NULL のまま
-- 残り続ける。それを一括で救うのがこの backfill。
--
-- 単一アカウント運用の環境に限り、NULL 行を唯一の line_accounts 行へ紐付ける。
-- is_active は問わない(1 行しかない環境では唯一の帰属先のため)。
-- 複数アカウント環境ではどのアカウントの友だちか判別できないため何もしない
-- (誤紐付け防止。その場合は運用側で個別に紐付ける)。line_accounts が空の
-- 新規インストールでも同様に no-op。
UPDATE friends
SET line_account_id = (SELECT id FROM line_accounts ORDER BY created_at ASC LIMIT 1)
WHERE line_account_id IS NULL
  AND (SELECT COUNT(*) FROM line_accounts) = 1;
