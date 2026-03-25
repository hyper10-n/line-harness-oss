# ファネルトラッキング 運用開始ランブック

設計書（`funnel-tracking-design.md`）に基づく、Cloudflare 初期セットアップからデプロイ・検証・運用開始までの全手順。

## 前提条件

- LINE Developers Console に LINE Login チャネル + Messaging API チャネルが設定済み
- LIFF アプリが LINE Developers Console に登録済み
- Lステップがプロプラン以上で稼働中

---

## Phase 0: Cloudflare 初期セットアップ

### 0.1 Cloudflare アカウント作成

1. https://dash.cloudflare.com/sign-up でアカウント作成（Free プランで十分）
2. メール認証を完了

### 0.2 Wrangler CLI のセットアップ

```bash
# グローバルインストール（既に node_modules にある場合は npx wrangler でも可）
pnpm add -g wrangler

# Cloudflare にログイン（ブラウザが開く）
wrangler login

# ログイン確認
wrangler whoami
```

### 0.3 D1 データベースの作成

```bash
# D1 データベースを作成
wrangler d1 create line-crm
# → 出力例:
# ✅ Successfully created DB 'line-crm'
# [[d1_databases]]
# binding = "DB"
# database_name = "line-crm"
# database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

**出力された `database_id` を `apps/worker/wrangler.toml` に設定**:

```bash
cd apps/worker
# wrangler.toml の database_id を更新
```

```toml
# apps/worker/wrangler.toml
[[d1_databases]]
binding = "DB"
database_name = "line-crm"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"  # ← ここを更新
```

### 0.4 スキーマの適用

```bash
# リモート D1 にスキーマを適用
pnpm db:migrate

# 確認
npx wrangler d1 execute line-crm \
  --command="SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" | head -20
```

### 0.5 Worker のシークレット設定

LINE Developers Console から取得した値を設定:

```bash
cd apps/worker

# Messaging API
wrangler secret put LINE_CHANNEL_SECRET
# → LINE Developers Console > Messaging API > Channel secret を入力

wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
# → LINE Developers Console > Messaging API > Channel access token を入力

# LINE Login
wrangler secret put LINE_LOGIN_CHANNEL_ID
# → LINE Developers Console > LINE Login > Channel ID を入力

wrangler secret put LINE_LOGIN_CHANNEL_SECRET
# → LINE Developers Console > LINE Login > Channel secret を入力

# 管理 API 認証キー（任意の文字列。自分で生成する）
wrangler secret put API_KEY
# → openssl rand -hex 32 等で生成した値を入力

# LIFF URL（Phase 0.7 で Pages デプロイ後に設定）
# wrangler secret put LIFF_URL
```

### 0.6 Worker の初回デプロイ

```bash
pnpm --filter worker typecheck
pnpm deploy:worker

# → 出力例:
# Published line-crm-worker (x.xx sec)
#   https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev
# Current Deployment ID: xxxxxxxx
```

**Worker の URL を控える**: `https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev`
（以降のドキュメントでは `harness.magitaku.workers.dev` として記載）

動作確認:
```bash
curl -s https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev/docs | head -5
```

### 0.7 Cloudflare Pages プロジェクトの作成

**管理画面（apps/web）**:

```bash
# Pages プロジェクトを作成してデプロイ
cd apps/web
pnpm build
npx wrangler pages deploy out --project-name=line-harness-admin
# → https://line-harness-admin.pages.dev
```

環境変数を Cloudflare Dashboard > Pages > Settings > Environment variables で設定:
- `NEXT_PUBLIC_API_URL` = Worker の URL

**LIFF（apps/liff）**:

```bash
cd apps/liff

# .env を作成
cat > .env << 'EOF'
VITE_LIFF_ID=YOUR_LIFF_ID
VITE_API_URL=https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev
VITE_BOT_BASIC_ID=YOUR_BOT_BASIC_ID
EOF

pnpm build
npx wrangler pages deploy dist --project-name=line-harness-liff
# → https://line-harness-liff.pages.dev
```

### 0.8 LIFF URL の設定

1. **LINE Developers Console** > LIFF アプリ > Endpoint URL を Pages の URL に更新:
   ```
   https://line-harness-liff.pages.dev
   ```

2. **Worker に LIFF_URL を設定**:
   ```bash
   cd apps/worker
   wrangler secret put LIFF_URL
   # → https://liff.line.me/YOUR_LIFF_ID を入力
   ```

3. **Worker を再デプロイ**（LIFF_URL を反映）:
   ```bash
   pnpm deploy:worker
   ```

### 0.9 Webhook URL の設定

**Lステップが Webhook を占有している場合**、LINE Developers Console の Webhook URL は変更しない。
Lステップの Webhook 転送機能（Phase 4.1）で LINE Harness に転送する。

**Lステップを使わず LINE Harness 単体の場合**:
LINE Developers Console > Messaging API > Webhook URL:
```
https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev/webhook
```

### 0.10 初期セットアップ確認チェックリスト

| # | 項目 | 確認コマンド | 状態 |
|---|------|-------------|------|
| 1 | Cloudflare ログイン済み | `wrangler whoami` | Done (shu.takagi@magical-pass.jp) |
| 2 | D1 データベース作成済み (APAC) | `wrangler d1 list` | Done (id: 1cc4af21-a2ff-4365-91fb-0ce7e088272c) |
| 3 | wrangler.toml の database_id 設定済み | `grep database_id apps/worker/wrangler.toml` | Done |
| 4 | スキーマ適用済み（42テーブル + _cf_KV = 43） | `npx wrangler d1 execute line-crm --command="SELECT COUNT(*) FROM sqlite_master WHERE type='table'" -c apps/worker/wrangler.toml --remote` | Done |
| 5 | Worker デプロイ済み | `curl -s https://line-crm-worker.shu-takagi.workers.dev/docs \| head -1` | Done (https://line-crm-worker.shu-takagi.workers.dev) |
| 6a | シークレット: LINE_CHANNEL_SECRET | `cd apps/worker && npx wrangler secret list` | Done |
| 6b | シークレット: LINE_CHANNEL_ACCESS_TOKEN | | Done |
| 6c | シークレット: LINE_LOGIN_CHANNEL_ID | | Done |
| 6d | シークレット: LINE_LOGIN_CHANNEL_SECRET | | Done |
| 6e | シークレット: API_KEY | | Done |
| 6f | シークレット: LINE_CHANNEL_ID | | Done |
| 6g | シークレット: LIFF_URL | | Done (https://liff.line.me/2003137438-KlM8xTT7) |
| 7 | Pages（管理画面）デプロイ済み | ブラウザで管理画面にアクセス | Done (https://line-harness-admin-f1k.pages.dev) |
| 8 | Pages（LIFF）デプロイ済み | LINE アプリで LIFF URL にアクセス | Done (https://line-harness-liff-66d.pages.dev) |
| 9 | LIFF Endpoint URL 更新済み | LINE Developers Console で確認 | Done |

---

## Phase 1: ファネルトラッキング用の追加設定

### 1.1 環境変数の追加

Phase 0 の基盤に加え、ファネルトラッキング固有の環境変数:

```bash
# Worker 側: redirect allowlist（カンマ区切り）
wrangler secret put ALLOWED_REDIRECT_HOSTS
# → 入力: magical-pass.jp,www.magical-pass.jp

# 決済フォーム側（Cloud Run: magitaku/apps/order の環境変数に設定）
# LINE_HARNESS_API_KEY=<Phase 0.5 で設定した API_KEY と同じ値>
# LINE_HARNESS_API_URL=https://line-crm-worker.YOUR_SUBDOMAIN.workers.dev
# TRIAL_SIGNUP_POINT_ID=<後のステップで取得>
# CONTRACT_POINT_ID=<後のステップで取得>
```

LIFF 側の環境変数（`apps/liff/.env` に追記）:

```bash
VITE_LP_VISIT_POINT_ID=<後のステップで取得>
# ※ VITE_LIFF_ID, VITE_API_URL, VITE_BOT_BASIC_ID は Phase 0.7 で設定済み
```

### 1.2 D1 マイグレーション

**既存環境の場合**（本番・ステージング）:

```bash
# migration 003/004 が未適用の場合のみ実行
# テーブルの存在確認
npx wrangler d1 execute line-crm \
  --command="SELECT name FROM sqlite_master WHERE type='table' AND name='entry_routes'"

# entry_routes/ref_tracking が無ければ適用
npx wrangler d1 execute line-crm --file=packages/db/migrations/003_entry_routes.sql
npx wrangler d1 execute line-crm --file=packages/db/migrations/004_friend_metadata.sql
```

**ローカル開発環境の場合**:

```bash
pnpm db:migrate:local
# schema.sql にマージ済み（タスク0a）なので一発で全テーブルが揃う
```

### 1.3 schema.sql の整合性確認

タスク 0a の成果物として、`packages/db/schema.sql` に以下が含まれていることを確認:

```bash
grep -c "entry_routes\|ref_tracking\|ref_code TEXT\|metadata TEXT" packages/db/schema.sql
# 期待: 4 以上
```

---

## Phase 2: コードデプロイ

### 2.1 Worker デプロイ

```bash
# typecheck
pnpm --filter worker typecheck

# デプロイ
pnpm deploy:worker
```

デプロイ後に確認:

```bash
# ヘルスチェック
curl -s https://harness.magitaku.workers.dev/docs | head -5
# → OpenAPI ドキュメントが返ること

# 新規 API の存在確認
curl -s -H "Authorization: Bearer $API_KEY" \
  https://harness.magitaku.workers.dev/api/entry-routes
# → 200 OK（空配列でも可）

curl -s -X POST https://harness.magitaku.workers.dev/api/conversions/public-track \
  -H "Content-Type: application/json" -d '{}'
# → 400（バリデーションエラー = endpoint が存在する）
```

### 2.2 LIFF デプロイ

```bash
cd apps/liff

# .env に VITE_LP_VISIT_POINT_ID を設定してからビルド
# （Phase 3 で ID を取得するため、この時点では仮値でビルドし後で再デプロイ）
pnpm build

# LIFF のホスティング先にデプロイ（Cloudflare Pages, Vercel 等）
```

### 2.3 Web（管理画面）デプロイ

```bash
pnpm --filter web build
# ホスティング先にデプロイ
```

---

## Phase 3: マスターデータ登録 — Done

### 3.1 conversion_points — 登録済み

| name | eventType | ID | 反映先 | 状態 |
|------|-----------|-----|-------|------|
| LP訪問 | lp_visit | `6f8ad01e-1e0b-4900-96ae-2dc8a8b19a7b` | LIFF `.env` (`VITE_LP_VISIT_POINT_ID`) | Done — LIFF 再デプロイ済み |
| トライアル申込み | trial_signup | `f41269a3-7a37-4f20-b490-d4a512b1c102` | Cloud Run (`TRIAL_SIGNUP_POINT_ID`) | **未設定** — 決済フォームデプロイ時に設定 |
| 契約 | contract | `5e5f7969-d727-4525-9cc6-280cfa3281da` | Cloud Run (`CONTRACT_POINT_ID`) | **未設定** — 決済フォームデプロイ時に設定 |

### 3.2 entry_routes — 登録済み

| name | refCode | 状態 |
|------|---------|------|
| IGプロフィール | `ig_profile` | Done |
| IG広告 春キャンペーン | `ig_reel_ad_spring` | Done |
| LINE広告 春キャンペーン | `line_ad_spring_2026` | Done |

新しいキャンペーンの追加方法:
```bash
API=https://line-crm-worker.shu-takagi.workers.dev
API_KEY=fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248

curl -s -X POST "$API/api/entry-routes" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"refCode": "新しいref_code", "name": "表示名"}'
```

---

## Phase 4: 外部サービス・コード変更

### 4.1 Lステップ配信テンプレートのリンク差し替え — **未実施**

スタッフに依頼:

```
変更前: https://www.magitaku.com/trial
変更後: https://liff.line.me/2003137438-KlM8xTT7?redirect=https://www.magitaku.com/trial
```

全テンプレートで LP への誘導リンクを上記に差し替える。固定 URL なので一度変えれば完了。

### 4.2 広告リンク先 URL の変更 — **未実施**

**Meta 広告マネージャー（IG リール広告）:**

```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_reel_ad_spring&utm_source=instagram&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&fbclid={{fbclid}}
```

**LINE 広告（トラフィック広告）:**

```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=line_ad_spring_2026&utm_source=line&utm_medium=paid&utm_campaign=spring_2026
```

**IG プロフィールリンク（`link.magical-pass.com/line` のリダイレクト先を変更）:**

```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_profile
```

### 4.3 LP デプロイ（service-page-magitaku）— **未実施**

コード変更は実装済み（fid パススルー）。Vercel にデプロイが必要:
- `src/app/trial/[[...variant]]/page.tsx` — searchParams から fid 読み取り
- `src/components/lp/StickyCta.tsx` — 非LINE バリアントの CTA に ?fid=xxx 付与
- `src/components/lp/LpLandingPage.tsx` — fid prop 伝搬

### 4.4 決済フォームデプロイ（magitaku/apps/order）— **未実施**

コード変更は実装済み。Cloud Run にデプロイ + 環境変数設定が必要:

**環境変数（Cloud Run に追加）:**

| 変数名 | 値 |
|--------|-----|
| `LINE_HARNESS_API_URL` | `https://line-crm-worker.shu-takagi.workers.dev` |
| `LINE_HARNESS_API_KEY` | `fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248` |
| `TRIAL_SIGNUP_POINT_ID` | `f41269a3-7a37-4f20-b490-d4a512b1c102` |
| `CONTRACT_POINT_ID` | `5e5f7969-d727-4525-9cc6-280cfa3281da` |

**DB マイグレーション（PostgreSQL）:**
```bash
# magitaku/api/sql/schema/0174_add_fid_to_paid_trial_application.sql を適用
ALTER TABLE paid_trial_application ADD COLUMN fid TEXT;
```

---

## Phase 5: E2E 検証 — **未実施**

全導線を実際のデバイスで通しテストする。Phase 4 完了後に実施。

### 5.1 集客フロー（モバイル）

| # | 操作 | 確認 |
|---|------|------|
| 1 | スマホで `https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_reel_ad_spring&utm_source=instagram&fbclid=test123` にアクセス | LINE アプリが起動し LIFF が表示される |
| 2 | 友だち追加を完了 | 完了画面が表示される |
| 3 | DB 確認 | `ref_tracking` に記録あり、`friends.ref_code` = `ig_reel_ad_spring`、`friends.metadata` に `fbclid`/`utm_source` が保存 |

```bash
# DB 確認コマンド（-c オプション必須）
npx wrangler d1 execute line-crm -c apps/worker/wrangler.toml --remote \
  --command="SELECT id, ref_code, metadata FROM friends ORDER BY created_at DESC LIMIT 1"

npx wrangler d1 execute line-crm -c apps/worker/wrangler.toml --remote \
  --command="SELECT * FROM ref_tracking ORDER BY created_at DESC LIMIT 1"
```

### 5.2 集客フロー（デスクトップ）

| # | 操作 | 確認 |
|---|------|------|
| 1 | PC ブラウザで `https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=test_desktop&utm_source=google&gclid=xyz&utm_content=banner1` にアクセス | LINE Login 画面が表示 |
| 2 | ログイン完了 | コールバック処理後に完了ページ表示 |
| 3 | DB 確認 | `friends.metadata` に `gclid`/`utm_source`/`utm_content` が保存 |

### 5.3 LP 遷移ブリッジ

| # | 操作 | 確認 |
|---|------|------|
| 1 | LINE アプリ内で `https://liff.line.me/2003137438-KlM8xTT7?redirect=https://www.magitaku.com/trial` をタップ | LIFF が一瞬表示 → LP にリダイレクト |
| 2 | LP の URL を確認 | `?fid=xxxx-xxxx-xxxx` が付与されている |
| 3 | DB 確認 | `conversion_events` に `lp_visit` イベントが記録 |

### 5.4 LP → 決済フォーム → CV 記録

| # | 操作 | 確認 |
|---|------|------|
| 1 | LP の CTA ボタンをタップ | 決済フォーム `/apply-trial?fid=xxx` に遷移。fid が引き継がれている |
| 2 | トライアル申込フォームに情報を入力して送信 | Stripe Checkout に遷移 |
| 3 | テストカードで決済完了 | 成功画面が表示される |
| 4 | Cloud Run ログ確認 | `handleTrialSignup()` 内で LINE Harness API 呼び出しが成功 |
| 5 | D1 確認 | `conversion_events` に `trial_signup` が `friend_id` 付きで記録 |

```bash
npx wrangler d1 execute line-crm -c apps/worker/wrangler.toml --remote \
  --command="SELECT ce.*, cp.event_type FROM conversion_events ce JOIN conversion_points cp ON ce.conversion_point_id = cp.id ORDER BY ce.created_at DESC LIMIT 5"
```

### 5.5 ファネル集計

```bash
curl -s -H "Authorization: Bearer fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248" \
  "https://line-crm-worker.shu-takagi.workers.dev/api/analytics/funnel?from=2026-03-01&to=2026-03-31" | python3 -m json.tool
```

検証テスト分のデータが正しく集計されていることを確認。

---

## Phase 6: 運用開始

### 6.1 運用開始チェックリスト

| # | 項目 | 状態 |
|---|------|------|
| 1 | Worker デプロイ済み（entry-routes, public-track, link-with-tracking, funnel API） | Done |
| 2 | LIFF デプロイ済み（LP_VISIT_POINT_ID 設定済み） | Done |
| 3 | D1 マイグレーション完了（42テーブル） | Done |
| 4 | conversion_points 3 件登録済み（lp_visit, trial_signup, contract） | Done |
| 5 | entry_routes 登録済み（ig_profile, ig_reel_ad_spring, line_ad_spring_2026） | Done |
| 6 | 管理画面デプロイ済み | Done |
| 7 | Lステップ配信テンプレートのリンク差し替え済み | **未実施** |
| 8 | 広告リンク先 URL 変更済み | **未実施** |
| 9 | IG プロフィールリンク変更済み | **未実施** |
| 10 | LP デプロイ済み（fid パススルー実装） | **未実施** — コード実装済み、Vercel デプロイ待ち |
| 11 | 決済フォームデプロイ済み（fid → Stripe → CV 記録） | **未実施** — コード実装済み、Cloud Run デプロイ + 環境変数 + DB migration 待ち |
| 12 | E2E 検証（モバイル集客→LP→CV 記録）成功 | **未実施** — Phase 5 |
| 13 | ファネル集計 API が正しい値を返す | **未実施** — Phase 5 |

### 6.2 運用開始直後のモニタリング（1週間）

```bash
# Worker ログのリアルタイム監視
npx wrangler tail --format=pretty

# 毎日確認する指標
# 1. 友だち追加数（ref_tracking の行数）
npx wrangler d1 execute line-crm \
  --command="SELECT ref_code, COUNT(*) as cnt FROM ref_tracking WHERE created_at >= date('now', '-1 day') GROUP BY ref_code"

# 2. LP 訪問数
npx wrangler d1 execute line-crm \
  --command="SELECT COUNT(*) FROM conversion_events ce JOIN conversion_points cp ON ce.conversion_point_id = cp.id WHERE cp.event_type = 'lp_visit' AND ce.created_at >= date('now', '-1 day')"

# 3. 仮レコード数（問題がないか監視）
npx wrangler d1 execute line-crm \
  --command="SELECT COUNT(*) as provisional FROM friends WHERE is_following = 0"
```

---

## 日常運用

### 新しいキャンペーンの追加

1. ref_code を命名規則に従って決定: `{channel}_{format}_{campaign}_{creative}`
2. entry_routes に登録（自動タグ付与が必要なら tagId も指定）
3. 広告マネージャーまたは投稿にリンクを設定
4. **ref_code は作成後に変更不可。** 変えたい場合は新しい entry_route を作成する

### ファネルレポートの確認

- 管理画面: `https://<web-url>/funnel`
- API 直接:
  ```bash
  curl -s -H "Authorization: Bearer $API_KEY" \
    "$API/api/analytics/funnel?from=2026-03-01&to=2026-03-31" | jq '.funnel'
  ```

### 月次の確認事項

- `friendAdds` は後追いで変動し得る（流入日ベースだが is_following は現在値）
- スナップショットが必要な場合は月初に集計値を記録する運用を検討
- 仮レコード（`is_following=0`）が異常に多くないか確認

### トラブルシューティング

| 症状 | 原因の可能性 | 対応 |
|------|-------------|------|
| ref_tracking に記録されない | `/auth/line` → LIFF のパラメータ転送漏れ | Worker ログで LIFF URL のクエリパラメータを確認 |
| LP に `fid` が付かない | `/api/liff/profile` のタイムアウト or 未登録ユーザー | LIFF ログ（ブラウザ DevTools）で profile API の応答を確認 |
| CV が記録されない | Cloud Run の API_KEY 誤り / conversion_point_id 誤り / Stripe metadata に fid が入っていない | Cloud Run のログで `handleTrialSignup()` のエラーと LINE Harness API レスポンスを確認。Stripe Dashboard で session.metadata.fid を確認 |
| 仮レコードが `is_following=1` に昇格しない | LIFF の `visibilitychange` で `friendFlag` 再チェックが動いていない | ブラウザ DevTools で `/api/liff/update-follow-status` の呼び出しを確認。LINE アプリ内ブラウザの `visibilitychange` 対応状況を確認 |
| ファネル集計が 0 | entry_routes 未登録 / from-to 範囲外 | `ref_tracking` の `created_at` と API の期間指定を照合 |
| 仮レコードが増え続ける | follow Webhook が到着していない | Lステップの転送設定で「フォロー」イベントが含まれているか確認 |
