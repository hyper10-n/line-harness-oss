# カスタムドメイン移行ガイド

Worker の `line-crm-worker.shu-takagi.workers.dev` を `mk.magical-pass.com` に移行する手順。

---

## 前提

- Cloudflare アカウント: `shu.takagi@magical-pass.jp`
- 現在の Worker URL: `https://line-crm-worker.shu-takagi.workers.dev`
- 移行先: `https://mk.magical-pass.com`
- `magical-pass.com` は既に Cloudflare DNS 管理下（NS: `haley.ns.cloudflare.com`, `kayden.ns.cloudflare.com`）
- レジストラは Squarespace（ドメイン更新料は引き続き Squarespace で支払い）
- 既存サブドメイン: `magical-pass.com`（マジタク LP / Studio.Design）、`link.magical-pass.com`（LINE 友だち追加リンク Worker）— いずれも影響なし

---

## 影響範囲の全体像

3 リポジトリ + 外部サービスにまたがる。

| リポジトリ | 変更対象 | 種別 |
|-----------|---------|------|
| `line-mp` | env ファイル、GitHub Actions Vars、CF Pages 環境変数、docs | 環境変数 + ドキュメント |
| `service-page-magitaku` | `src/lib/lp.ts`（ハードコード）、`src/lib/utils/constants.ts`（フォールバック） | **コード変更 + デプロイ** |
| `magitaku` | Terraform tfvars（staging + production） | **インフラ変更 + terraform apply + デプロイ** |
| 外部サービス | link.magical-pass.com Worker、LINE 広告、Lステップ | 手動設定変更 |

---

## Step 1: Worker にカスタムドメインを設定

### 方法 A: wrangler.toml で設定

```toml
# apps/worker/wrangler.toml に追加
routes = [
  { pattern = "mk.magical-pass.com/*", zone_name = "magical-pass.com" }
]
```

```bash
pnpm deploy:worker
```

### 方法 B: Dashboard から設定

Cloudflare Dashboard → Workers & Pages → `line-crm-worker` → Settings → Domains & Routes → Add → Custom Domain

どちらでも結果は同じ。DNS レコード（CNAME）は自動作成される。

### 確認

```bash
curl -s "https://mk.magical-pass.com/docs" | head -5
```

---

## Step 2: line-mp リポジトリの環境変数更新

### 2a. ローカル env ファイル

| ファイル | 変数 | 変更後 |
|---------|------|--------|
| `apps/web/.env.local` | `NEXT_PUBLIC_API_URL` | `https://mk.magical-pass.com` |
| `apps/liff/.env` | `VITE_API_URL` | `https://mk.magical-pass.com` |

### 2b. GitHub Actions Variables

GitHub → `MagicAlPass/line-harness` → Settings → Secrets and variables → Actions → Variables

| Variable | 変更後 |
|----------|--------|
| `VITE_API_URL` | `https://mk.magical-pass.com` |
| `NEXT_PUBLIC_API_URL` | `https://mk.magical-pass.com` |

### 2c. Cloudflare Pages 環境変数

Dashboard → Pages → `line-harness-admin` → Settings → Environment variables

| Variable | 変更後 |
|----------|--------|
| `NEXT_PUBLIC_API_URL` | `https://mk.magical-pass.com` |

### 2d. 再デプロイ

`VITE_API_URL` と `NEXT_PUBLIC_API_URL` はビルド時に埋め込まれるため再デプロイが必須。

```bash
# CI/CD（push で自動デプロイ）を使う場合
git commit --allow-empty -m "trigger: rebuild with new domain"
git push

# 手動の場合
pnpm deploy:worker
cd apps/liff && pnpm build && npx wrangler pages deploy dist --project-name=line-harness-liff
cd apps/web && pnpm build && npx wrangler pages deploy out --project-name=line-harness-admin
```

### 2e. 変更不要なもの

| 変数 | 理由 |
|------|------|
| `LIFF_URL` | `https://liff.line.me/...` なので関係なし |
| `API_KEY` | ドメイン非依存 |
| `LINE_*` シークレット | LINE Platform 側の設定なので関係なし |
| `wrangler.toml` の `name = "line-crm-worker"` | 内部名称であり URL ではない |
| docs/wiki 内の `your-worker.your-subdomain.workers.dev` | テンプレート例なので変更不要 |

---

## Step 3: service-page-magitaku（LP）のコード変更 + デプロイ

LP サイトにハードコードされた Worker URL が 4 箇所ある。

### 3a. `src/lib/lp.ts` — LP バリアント別 CTA リンク（3 箇所）

```
L89:  ctaHref: "https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_a_line_cta"
L113: ctaHref: "https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_b_line_cta"
L138: ctaHref: "https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_c_line_cta"
```

→ `https://mk.magical-pass.com/auth/line?ref=lp_{a,b,c}_line_cta` に変更

### 3b. `src/lib/utils/constants.ts` — フォールバック値（1 箇所）

```
L24: FRIEND_ADD_URL: process.env.NEXT_PUBLIC_LINE_FRIEND_URL || 'https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_line_cta'
```

→ フォールバックを `https://mk.magical-pass.com/auth/line?ref=lp_line_cta` に変更

### 3c. `.env.local` — 変更不要

現在 `NEXT_PUBLIC_LINE_FRIEND_URL="https://lin.ee/YAwP4yE"` が設定されており、LINE 短縮 URL を使っているため影響なし。ただしフォールバック値は念のため更新しておく。

### 3d. デプロイ

```bash
cd /Users/ShuTakagi/Development/service-page-magitaku
# コード変更後
git add src/lib/lp.ts src/lib/utils/constants.ts
git commit -m "chore: update worker URL to mk.magical-pass.com"
git push  # Vercel 自動デプロイ
```

---

## Step 4: magitaku（決済フォーム）の Terraform 変更 + デプロイ

Terraform の tfvars にハードコードされた Worker URL が 2 箇所ある。
アプリコードは `env.LINE_HARNESS_API_URL` を参照しているので変更不要。

### 4a. `infra/google/terraform/envs/production/terraform.auto.tfvars`

```
L94: line_harness_api_url  = "https://line-crm-worker.shu-takagi.workers.dev"
```

→ `"https://mk.magical-pass.com"` に変更

### 4b. `infra/google/terraform/envs/staging/terraform.auto.tfvars`

```
L92: line_harness_api_url  = "https://line-crm-worker.shu-takagi.workers.dev"
```

→ `"https://mk.magical-pass.com"` に変更

### 4c. terraform apply + デプロイ

```bash
cd /Users/ShuTakagi/Development/magitaku

# Staging
cd infra/google/terraform/envs/staging
terraform plan   # LINE_HARNESS_API_URL の変更のみ確認
terraform apply

# Production
cd ../production
terraform plan
terraform apply
```

Cloud Run の環境変数が更新されると自動で新リビジョンがデプロイされる。

---

## Step 5: 外部サービスの URL 更新

### 5a. link.magical-pass.com Worker のリダイレクト先

`docs/link-worker.js` の `LINE_HARNESS_URL` を更新済み（このリポジトリ内）。
Cloudflare Dashboard → Workers → link-magical-pass-com → コードを更新・デプロイ。

```
変更前: https://line-crm-worker.shu-takagi.workers.dev
変更後: https://mk.magical-pass.com
```

### 5b. LINE 広告の遷移先 URL

**IG リール広告（Meta 広告マネージャー）**:
```
変更前: https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=...
変更後: https://mk.magical-pass.com/auth/line?ref=...
```

※ LP 経由の導線（`www.magitaku.com/trial/line?utm_*=...`）はドメイン変更の影響なし

**LINE 広告（トラフィック広告）**:
```
変更後: https://mk.magical-pass.com/auth/line?ref=line_ad&utm_source=line&utm_medium=paid&utm_campaign=...&utm_content=...
```

### 5c. Lステップ Webhook 転送先（該当する場合）

```
変更後: https://mk.magical-pass.com/webhook
```

### 5d. IG キーワード施策の DM リンク（新規）

```
https://mk.magical-pass.com/auth/line?ref=ig_keyword&utm_source=instagram&utm_medium=dm&utm_content={キーワード}
```

---

## Step 6: ドキュメントのドメイン一括置換

### line-mp 内（置換済みのものを除く）

| ファイル | 箇所 | パターン |
|---------|------|---------|
| `docs/funnel-tracking-design.md` | L621, L629, L884, L895, L900 | `harness.magitaku.workers.dev` |
| `docs/funnel-tracking-runbook.md` | L114 | `harness.magitaku.workers.dev として記載` の説明文 |

```bash
cd /Users/ShuTakagi/Development/line-mp/docs
sed -i '' 's|harness\.magitaku\.workers\.dev|mk.magical-pass.com|g' \
  funnel-tracking-design.md \
  funnel-tracking-runbook.md
```

### 変更不要なドキュメント

| ファイル | 理由 |
|---------|------|
| `docs/wiki/*.md` | `your-worker.your-subdomain.workers.dev` はテンプレート例 |
| `.env.example` | テンプレート |
| `README.md` | テンプレート |
| `packages/sdk/README.md` | テンプレート |
| `PROGRESS.md` | テンプレート |

---

## Step 7: 動作確認

```bash
NEW_DOMAIN=mk.magical-pass.com

# 1. Worker ヘルスチェック
curl -s "https://$NEW_DOMAIN/docs" | head -5

# 2. API 認証確認
curl -s -H "Authorization: Bearer $API_KEY" "https://$NEW_DOMAIN/api/entry-routes"

# 3. /auth/line リダイレクト確認（モバイルで確認推奨）
curl -sI "https://$NEW_DOMAIN/auth/line?ref=ig_keyword&utm_content=test"

# 4. 旧ドメインも引き続き動作することを確認（workers_dev = true なら並行稼働）
curl -s "https://line-crm-worker.shu-takagi.workers.dev/docs" | head -5

# 5. LP → Worker の疎通確認
curl -sI "https://www.magitaku.com/trial/line"

# 6. CV 記録の疎通確認（決済フォーム → Worker）
curl -s -X POST "https://$NEW_DOMAIN/api/conversions/public-track" \
  -H "Content-Type: application/json" -d '{}'
# → 400（バリデーションエラー = endpoint が存在する）
```

---

## チェックリスト

### Cloudflare（Step 1）
```
□ wrangler.toml に route 追加 or Dashboard でカスタムドメイン設定
□ Worker デプロイ
□ curl で mk.magical-pass.com の疎通確認
```

### line-mp（Step 2）
```
□ apps/web/.env.local の NEXT_PUBLIC_API_URL 更新
□ apps/liff/.env の VITE_API_URL 更新
□ GitHub Actions Variables 更新（VITE_API_URL, NEXT_PUBLIC_API_URL）
□ Cloudflare Pages 環境変数更新（line-harness-admin）
□ LIFF 再デプロイ
□ 管理画面 再デプロイ
```

### service-page-magitaku（Step 3）
```
□ src/lib/lp.ts の ctaHref 3 箇所を置換
□ src/lib/utils/constants.ts のフォールバック URL を置換
□ git commit + push（Vercel 自動デプロイ）
```

### magitaku（Step 4）
```
□ staging/terraform.auto.tfvars の line_harness_api_url を更新
□ production/terraform.auto.tfvars の line_harness_api_url を更新
□ terraform plan → apply（staging）
□ terraform plan → apply（production）
```

### 外部サービス（Step 5）
```
□ link.magical-pass.com Worker のリダイレクト先更新 + デプロイ
□ LINE 広告の遷移先 URL 更新
□ Lステップ Webhook 転送先更新（該当する場合）
```

### ドキュメント（Step 6）
```
□ docs/funnel-tracking-design.md の harness.magitaku.workers.dev を置換
□ docs/funnel-tracking-runbook.md の残存参照を置換
```

### 動作確認（Step 7）
```
□ Worker ヘルスチェック
□ API 認証確認
□ /auth/line リダイレクト確認（モバイル）
□ LP → Worker 疎通
□ CV 記録の疎通
□ 旧 workers.dev ドメインの並行稼働確認
```

---

## 補足: workers_dev の扱い

移行直後は `workers_dev = true` のまま並行稼働を推奨。全リンクの切り替え完了後、旧ドメインを無効化する場合:

```toml
# apps/worker/wrangler.toml
workers_dev = false
```

これで `*.workers.dev` ドメインへのアクセスが無効になる。広告やプロフィールリンク等、外部から参照されている URL が全て切り替わったことを確認してから実行すること。
