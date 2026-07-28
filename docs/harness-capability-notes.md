# LINE Harness 機能調査ノート

- 目的: Lステップ移行の検討で出た「Harness でこれはできるか」への回答を、コード根拠付きで記録する
- 形式: 1 つの質問につき 1 節。結論、仕組み、注意点、必要なら改修候補の順で書く
- 関連: `docs/lstep-migration-plan.md`（移行計画本体）

---

## リッチメニューの条件表示（タグ別の出し分け）

- 調査日: 2026-07-27
- 結論: **できる**。ただし「追加でもう 1 枚見える」は LINE の仕様上作れないため、実現形はタブ数の違うメニューグループへの切替になる

### 仕組み

出し分けは 2 段構えで組む。

1. **既存の該当者への一括適用**
   リッチメニューグループの apply-to-tag API（`apps/worker/src/routes/rich-menu-groups.ts:944`）で、公開済みメニューを「このタグが付いている友だち全員」に一括リンクできる。
   `tagId: null` を渡すとアカウント内の全フォロワーに適用される（実質デフォルトメニュー化）。
   実行時点のスナップショットに対する一回きりの適用である。

2. **今後タグが付く人への自動切替**
   オートメーション（IF-THEN）で、トリガー `tag_change`、条件 `tag_id = 対象タグ`、アクション `switch_rich_menu`（`apps/worker/src/services/event-bus.ts:346`）を組むと、タグが付いた友だちのメニューが自動で切り替わる。
   `remove_rich_menu`（同 :358）で剥がす方向もある。
   1 と 2 をセットで設定するのが実運用の形（1 で既存分、2 で今後の分）。

### LINE 仕様の制約

LINE プラットフォームは、1 ユーザーに同時表示できるリッチメニューを 1 枚に制限している（Lステップでも同じ制約）。
「このタグの人はこのメニューに**も**アクセスできる」は、物理的には「タブが 1 個多いメニューグループに切り替える」で実現する。
Harness のリッチメニューグループは複数ページ（タブ切替式）に対応しているため、「通常メニュー（3 タブ）」と「特典タグ保有者用メニュー（同じ 3 タブ + 特典タブ）」の 2 グループを作り、タグで切り替える設計になる。

### 注意点: タグを外したときも発火する

`tag_change` イベントの payload は `action: 'add' | 'remove'` を持つ（`apps/worker/src/routes/friends.ts:449,467`）が、オートメーションの条件マッチは `tag_id` しか見ない（`apps/worker/src/services/event-bus.ts:203-206`）。
そのため「タグが付いたら切替」のつもりで組んだオートメーションは、**タグを外したときにも発火する**。
対象タグを付け外ししない運用なら実害はない。
「タグを外したら通常メニューに戻す」を組みたくなった時点で、この仕様が壁になる。

### 改修候補

`matchConditions` に `tag_action` 条件（`'add' | 'remove'` の一致チェック）を足す。
数行の改修で、upstream への PR 候補でもある。

---

## Claude Code からのシナリオ作成と Flex メッセージ生成

- 調査日: 2026-07-27
- 結論: **両方できる**。シナリオは MCP ツールまたは REST API で作成でき、Flex は素材画像のアップロードから保存、テスト送信までのパイプラインが揃っている

### シナリオ作成

MCP サーバー（`packages/mcp-server/src/tools/`）に次のツールがある。

- **create_scenario**: ステップ配列（各ステップは text / flex、delay 付き）を渡して一括作成。トリガーは friend_add、タグ追加、手動登録から指定
- **manage_scenarios**: シナリオの CRUD
- **enroll_scenario**: 友だちの個別登録

MCP の create_scenario は delay（経過時間）ベースのみ対応。
「N 日後の HH:MM」型（absolute_time）は REST API で作る。
`apps/worker/src/routes/scenarios.ts` が `delivery_mode` / `offset_days` / `delivery_time` を検証付き（`validateStepSchedule`、同 :123）で受けるため、Claude Code から curl で叩けば同じことができる。

### Flex メッセージの素材からの生成

パイプラインは次の 5 段。

1. 素材画像のアップロード: MCP の **upload_image**（base64 を受けて R2 に保存し公開 URL を返す。`apps/worker/src/routes/images.ts`）
2. Flex JSON の生成: Claude が指示文から組む
3. 保存: MCP の **manage_message_templates**（messageType: flex、Flex JSON 文字列を受ける）
4. 目視確認: 管理画面テンプレート作成画面の Flex プレビュー（本フォークで追加。カルーセルの contents 構造検証が保存時に効く）
5. 実機確認: `POST /api/broadcasts/:id/test-send`（`apps/worker/src/routes/broadcasts.ts:808`）が account_settings の `test_recipients` 宛に【テスト配信】ラベル付きで送信

### 運用上の期待値

- Flex のデザインは一発では狙い通りにならず、プレビューと実機で 2〜3 往復する想定を置く
- 「同じレイアウトで文言と画像だけ違う」定型パターンは、型が決まれば量産できる。移行計画の最大工数（現役テンプレ約 100 本の Flex 再作成）はこの方法で省力化する前提にできる
- MCP サーバーは `claude mcp add` で Worker URL と API キーを登録して接続する（`@line-harness/mcp-server`）

### 参考: MCP ツールの全体像

シナリオとテンプレート以外に、broadcast、send_message、manage_tags、manage_friends、create_form、manage_auto_replies、create_rich_menu、create_tracked_link、list_conversations、account_summary など約 30 ツールがある（`packages/mcp-server/src/tools/` 参照）。
CRM 操作の大半は自然言語から実行できる。
詳細は次節「MCP サーバーの構成」を参照。

---

## MCP サーバーの構成

- 調査日: 2026-07-27
- 結論: Worker の REST API を AI エージェント向けに翻訳する薄いラッパー。ツール 29 個 + リソース 3 本で、予約システムと BAN 監視以外の CRM 操作をほぼ全域カバーする

### 仕組み

`@line-harness/mcp-server`（npm 公開、リポ内バージョン 0.18.0、bin 名 `line-harness-mcp`）。
構造は 3 層で、MCP ツール → 公式 TypeScript SDK（`@line-harness/sdk`）→ Worker REST API（Bearer 認証）と流れる（`packages/mcp-server/src/client.ts`）。
stdio transport で動くため Claude Code と Claude Desktop のどちらからも使える。
設定は環境変数 3 つ。

- `LINE_HARNESS_API_URL`: Worker の URL
- `LINE_HARNESS_API_KEY`: API キー
- `LINE_HARNESS_ACCOUNT_ID`（任意）: マルチアカウント運用時に対象アカウントを固定する

### ツール一覧（29 個）

| グループ | ツール |
|---|---|
| 送信 | send_message（個別）、broadcast（一斉） |
| シナリオ | create_scenario、manage_scenarios、enroll_scenario |
| コンテンツ | manage_message_templates、upload_image、create_rich_menu、manage_rich_menus |
| 友だちとタグ | list_friends、get_friend_detail、manage_friends、manage_tags |
| 会話 | list_conversations、get_conversation |
| フォーム | create_form、manage_forms、get_form_submissions |
| 計測 | create_tracked_link、manage_tracked_links、get_link_clicks、get_conversion_logs、auto_track_urls |
| 運用 | account_summary、list_crm_objects、manage_auto_replies、manage_ad_platforms、manage_staff、manage_traffic_pools |

### リソース（3 本）

`packages/mcp-server/src/resources/index.ts` で、エージェントがツール実行前に文脈として読める要約を公開している。

- `line-harness://account/summary`: アカウント概況
- `line-harness://scenarios/active`: 稼働中シナリオ
- `line-harness://tags/list`: タグ一覧

---

## アンケートフォームの作成

- 調査日: 2026-07-28
- 結論: **できる**。フォーム機能は一式そろっており、Claude Code（MCP / API）から会話で作成できる

### 機能の範囲

- **作成**: MCP の create_form / manage_forms、または REST API。フィールド型は text、textarea、select、radio、checkbox、date、email、tel、number に対応（`packages/mcp-server/src/tools/create-form.ts`）
- **回答体験**: フォームは公開 URL で配信され、LINE 内（LIFF）で開ける。認証済みの友だちと回答が自動で紐づく
- **記録**: 回答は form_submissions に保存され、友だちの metadata にも反映される。開封計測（form_opens）と部分入力の保存（partial）にも対応（`apps/worker/src/routes/forms.ts`）
- **閲覧**: 管理画面の「フォーム回答」ページ、または get_form_submissions ツール

### Lステップの回答フォームとの差分

- スプレッドシート連携は無い。ただしフォーム単位の送信 Webhook（`onSubmitWebhookUrl` / `onSubmitWebhookHeaders`、`apps/worker/src/routes/forms.ts:110`）があるため、GAS の Web アプリ URL を直接指定すれば回答ごとの Sheets 追記は event-bus を経由せず実現できる。想定より小さいギャップ
- Lステップで現役のフォームは 1 本（志望校塾 案内希望、86 回答）なので、移行の実作業は小さい

### デモフォーム作成（2026-07-28）

Claude Code から REST API で実際に 1 本作成した。

- フォーム ID: `98de8967-d85d-429b-9fb3-a948273c740f`（【デモ】家庭学習についてのアンケート、5 問）
- 公開 URL 形式: `https://liff.line.me/{VITE_LIFF_ID}?page=form&id={フォームID}`（LIFF ID は GitHub repo variables の `VITE_LIFF_ID`）
- 注意: docs/wiki/11-Forms-and-LIFF.md にある `?formId=` 形式は古い。`page` パラメータ無しの URL は友だち追加フロー（`linkAndAddFlow`、`apps/worker/src/client/main.ts:600`）に落ちて「LIFF not initialized or id_token not available」エラーになる（実地で踏んだ）
- 不要になったら `DELETE /api/forms/:id` で削除できる

### LIFF トポロジの実態と、フォーム表示に必要な追加設定（2026-07-28 判明）

このフォークの本番 LIFF は実質 1 本しかない。

- LIFF `2009591295-rjyKeZFV` のエンドポイントは `https://liff.magical-pass.com`（React アプリ）。担当は友だち追加ランディング、予約、イベント、アフィリエイト。/r/:ref の QR もこの LIFF を使っている（実測）
- upstream 式のフォーム表示クライアント（`apps/worker/src/client/form.ts`、mk.magical-pass.com がサーブ）を向いた LIFF は**存在しない**。そのためフォームは現状表示手段が無い

解決策: **フォーム専用 LIFF を 1 本追加**する（既存ファネルに無影響）。
→ **実施済み（2026-07-28）**: LINE Login チャネル「株式会社MagicAl Pass」（ID 2009591295）に LIFF アプリ **MP_Harness_form（`2009591295-SktTgUDP`）** を作成した。サイズ Full、エンドポイント `https://mk.magical-pass.com/?liffId=2009591295-SktTgUDP`、scope は openid + profile、友だち追加オプション Off。

- フォーム URL 形式: `https://liff.line.me/2009591295-SktTgUDP?page=form&id={フォームID}`
- クライアントは `?liffId=` を最優先で読む（`main.ts:37` detectLiffId）ため、ビルド焼き込みの VITE_LIFF_ID（旧 LIFF）を変えずに共存できる
- `line_accounts.liff_id` と `LIFF_URL` secret は**変更しない**こと。/r/:ref ランディングと send-form-link の解決に使われており、変更すると広告ファネルの向き先が変わる（send-form-link にフォーム用 LIFF を使わせたい場合は、この制約を踏まえた設計変更が別途必要）

### 注意: 送信ガードはサーバー側に無い

send_message と broadcast に確認ステップや送信制限は実装されていない（コード確認済み）。
README の「要ユーザー確認」はエージェント側（Claude の許可モデル）に期待する記述で、MCP サーバー自体は API キーの権限のまま即送信する。
実運用の推奨は次の 2 つ。

1. Claude Code の許可設定で送信系ツール（send_message、broadcast）を常に確認にする
   → **実施済み（2026-07-27）**: `.claude/settings.local.json` の `permissions.ask` に送信 6 ツール（send_message、broadcast、manage_broadcasts、enroll_in_scenario、create_scenario、manage_scenarios）を登録し、あわせて curl による送信系エンドポイント直叩きにも確認を挟む PreToolUse フックを追加（発火テスト済み）
2. `account_settings` の `test_recipients` を設定し、本番送信の前にテスト送信を挟む運用を固定する
   → **完了（2026-07-27）**: LINE アカウント登録（`line_accounts` id: `be0fec17-5c88-4429-b41d-b1157138432c`、チャネル ID 1657898203、トークンは LINE API の verify で検証済み）のうえで、本人の友だちレコード（表示名 Shu、friendId: `0cc8f0a8-3e15-4398-a14d-dcac98a34856`、実メッセージ受信で本人確認）をテスト配信先に設定し、GET で読み返し検証した。なお設定当初は本番 Worker が upstream 統合前の旧版で該当 API が 404 だったが、同日中にカットオーバー（PR #3 マージ + Deploy 成功）が完了して解消した。初回 Deploy は CI の Cloudflare API トークンに D1 権限が無く失敗した（error 7403）点は運用知識として残す。

スタッフ別 API キー発行機能があるため、閲覧系だけ許可したキーを AI 用に分けられるかは確認の価値がある（ロール別の API 制限が効くかは未確認）。

### テスト配信の実機検証と発見バグ（2026-07-28）

テスト配信を実機で検証した。
下書きブロードキャスト作成 → `POST /api/broadcasts/:id/test-send` → テスト配信先（Shu）の LINE に【テスト配信】付きメッセージが届くことを確認。
配信フロー自体は末端まで機能している。

ただしレスポンスが `sent: 1, failed: 1` となる。
調査の結果、**upstream 由来のバグ**を確定した。

- test-send は送信成功後に `messages_log` へ `delivery_type='test'` の行を書く（`apps/worker/src/routes/broadcasts.ts:867`）
- しかし本番 D1 の `messages_log.delivery_type` は `CHECK (delivery_type IN ('push', 'reply'))` のままで `'test'` を許可していない（sqlite_master を直接読んで確認）
- migration `026_delivery_type_test.sql` は「D1 は既存カラムの CHECK を INSERT 時に強制しない」という前提の意図的 no-op だが、この前提が誤り。D1 は CHECK を強制する
- 影響: メッセージは届くがログ行が残らず、テスト配信が個別トーク履歴に出ない。failed カウントも常に 1 以上になり紛らわしい

修正はテーブル再構築のマイグレーション（CHECK に 'test' を追加）を CI ランナー経由で適用する。
upstream への報告・PR 候補でもある。

### 実動作確認（2026-07-27）

本番 Worker（mk.magical-pass.com）に対し、stdio の MCP クライアントから実対話で確認した。

- initialize → tools/list: 29 ツールが応答（ツール名は登録名で `enroll_in_scenario` など一部ファイル名と異なる）
- resources/list: 3 リソースが応答
- account_summary: friends 529 件、シナリオ 0、タグ 0、フォーム 0 を返した
- list_friends: ページネーション付きで実データを返した（displayName、lineUserId、タグ、metadata を含む）
- リソース `line-harness://scenarios/active`: 空配列を返した（未設定のため正常）

account_summary は「DB の friends 件数と LINE 公式のフォロワーインサイトが乖離していたら webhook 同期かトークンの異常を疑え」という自己診断メモを応答に含む。
perAccount が空だったため、line_accounts テーブルは未登録で env の既定トークンで動いていると推定される（マルチアカウント設定は未使用）。
