# ファネルトラッキング インフラ構成

## 全体構成図

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           Cloudflare                                    │
│                                                                         │
│  ┌─────────────────────┐  ┌──────────────────┐  ┌───────────────────┐  │
│  │  Workers             │  │  D1 (SQLite)     │  │  Pages            │  │
│  │                      │  │                  │  │                   │  │
│  │  line-crm-worker     │──│  line-crm        │  │  管理画面 (web)   │  │
│  │  ├ /auth/line        │  │  ├ friends       │  │  Next.js 15       │  │
│  │  ├ /webhook          │  │  ├ ref_tracking  │  │  port: 3001       │  │
│  │  ├ /api/liff/*       │  │  ├ entry_routes  │  │                   │  │
│  │  ├ /api/conversions/*│  │  ├ conversion_*  │  ├───────────────────┤  │
│  │  ├ /api/analytics/*  │  │  └ (42 tables)   │  │  LIFF (liff)     │  │
│  │  └ /api/entry-routes │  │                  │  │  Vite SPA         │  │
│  │                      │  │                  │  │  port: 3002       │  │
│  │  Cron: */5 * * * *   │  │                  │  │                   │  │
│  └──────────┬───────────┘  └──────────────────┘  └───────────────────┘  │
│             │                                                           │
└─────────────┼───────────────────────────────────────────────────────────┘
              │
              │ Webhook転送
              │ (月額 5,500円)
┌─────────────┼──────────────────────────────────────────────┐
│  Lステップ  │                LINE Platform                  │
│  (既存)     ▼                                               │
│  ├ メッセージ配信    ◄─── LINE Messaging API                │
│  ├ ステップ配信            Webhook Events                   │
│  └ リッチメニュー          (follow, unfollow, message)      │
└────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────┐
│  Vercel                                │
│                                        │
│  LP (magical-pass.jp)                  │
│  service-page-magitaku                 │
│  Next.js 16 + App Router              │
│  ├ /trial/line       — トライアル LP   │
│  ├ /trial/b/line     — LP バリアント   │
│  └ /trial/c/line     — LP バリアント   │
│                                        │
│  ※ LP は集客ページのみ。              │
│  ※ CTA は決済フォームへのリンク。     │
│  ※ LP 自体にフォーム送信ロジックなし。│
└────────────┬───────────────────────────┘
             │ CTA リンク（?fid=xxx を引き継ぎ）
             ▼
┌────────────────────────────────────────┐
│  Google Cloud Run                      │
│                                        │
│  決済フォーム (magitaku/apps/order)     │
│  Next.js + Prisma + Stripe             │
│  ├ /apply-trial      — トライアル申込  │
│  ├ /api/payment/trial-checkout         │
│  │   → Stripe Checkout Session 作成    │
│  ├ /api/payment/webhook                │
│  │   → Stripe Webhook → trial-signup   │──→ LINE Harness API
│  │   → appUser + subscription 作成     │    POST /api/conversions/track
│  ├ Prisma (PostgreSQL) — ユーザー管理  │
│  ├ Stripe     — 決済                   │
│  └ Resend     — 確認メール             │
└────────────────────────────────────────┘
```

## サービス別の役割

| サービス | ホスティング | リポジトリ | ドメイン | 役割 |
|----------|-------------|-----------|---------|------|
| **LINE Harness Worker** | Cloudflare Workers | `line-mp` | `line-crm-worker.{subdomain}.workers.dev` | API / Webhook / LIFF OAuth / トラッキング |
| **LINE Harness DB** | Cloudflare D1 | `line-mp` | — | 全データ永続化（42テーブル） |
| **管理画面** | Cloudflare Pages | `line-mp` (apps/web) | 未定 | CRM 管理 UI / ファネルダッシュボード |
| **LIFF** | Cloudflare Pages | `line-mp` (apps/liff) | 未定 | LINE アプリ内ミニページ（友だち追加 / LP ブリッジ） |
| **LP** | Vercel | `service-page-magitaku` | `magical-pass.jp` | 集客 LP（/trial/line 等）。CTA で決済フォームへ誘導 |
| **決済フォーム** | Cloud Run | `magitaku` (apps/order) | 未定 | Stripe 決済 + トライアル申込 + CV 記録 |
| **Lステップ** | SaaS | — | — | ナーチャリング配信（既存運用のまま） |

## データフロー

### 集客フロー（IG/LINE 広告 → 友だち追加）

```
ユーザー (スマホ)
  │
  │ IG広告/LINE広告タップ
  ▼
Cloudflare Workers: GET /auth/line?ref=xxx&utm_*=yyy
  │
  │ モバイル判定 → LIFF URL にパラメータ転送
  ▼
Cloudflare Pages (LIFF): liff.line.me/{LIFF_ID}?ref=xxx&utm_*=yyy
  │
  │ LINE Login + liff.getProfile()
  │ POST /api/liff/link-with-tracking（パラメータ付き）
  ▼
Cloudflare Workers → D1:
  ├ friends INSERT (is_following=0, 仮レコード)
  ├ ref_tracking INSERT
  ├ friends.ref_code UPDATE
  ├ friends.metadata UPDATE (gclid/fbclid/utm_*)
  └ friend_tags INSERT (entry_routes 自動タグ)
  │
  │ ユーザーが友だち追加
  ▼
LINE Platform → Lステップ → Webhook 転送 → Cloudflare Workers: POST /webhook
  └ upsertFriend() → is_following = 1 に昇格
```

### LP 遷移 + CV 記録フロー

```
ユーザー (LINE アプリ内)
  │
  │ Lステップ配信テンプレートのリンクをタップ
  ▼
Cloudflare Pages (LIFF): ?redirect=https://www.magitaku.com/trial/line
  │
  │ liff.getProfile() → POST /api/liff/profile → friend_id 取得
  │ sendBeacon → POST /api/conversions/public-track (lp_visit 記録)
  │ redirect URL に ?fid=xxx を付与
  ▼
Vercel (LP): www.magitaku.com/trial/line?fid=xxx
  │
  │ ユーザーが LP を閲覧
  │ CTA ボタン「無料トライアルに申し込む」をタップ
  │ → fid をクエリパラメータまたは Cookie で引き継ぎ
  ▼
Cloud Run (決済フォーム): /apply-trial?fid=xxx
  │
  │ フォーム入力 → 送信
  ▼
Cloud Run: POST /api/payment/trial-checkout
  │ → Stripe Checkout Session 作成
  │ → metadata に fid を含める
  ▼
Stripe Checkout: 決済完了
  │
  │ Stripe Webhook
  ▼
Cloud Run: POST /api/payment/webhook
  │ → handleTrialSignup()
  │   ├ appUser + subscription 作成 (Prisma)
  │   ├ 確認メール送信 (Resend)
  │   └ LINE Harness に CV 記録 ← ★ 追加ポイント
  │     POST /api/conversions/track (trial_signup)
  │     friendId = session.metadata.fid
  ▼
Cloudflare Workers → D1: conversion_events INSERT
```

### contract（本契約）記録フロー

```
Stripe Webhook: invoice.payment_succeeded / subscription.updated
  │
  ▼
Cloud Run: POST /api/payment/webhook
  │ → 課金開始を検知
  │ → LINE Harness に CV 記録
  │   POST /api/conversions/track (contract)
  │   friendId = subscription.metadata.fid (trial-signup 時に保存済み)
  ▼
Cloudflare Workers → D1: conversion_events INSERT
```

## CV 記録の実装箇所

| CV イベント | 記録元 | 記録先 | 実装箇所 |
|------------|--------|--------|---------|
| **lp_visit** | LIFF（ブラウザ） | `public-track`（認証なし） | `apps/liff/src/main.ts` の sendBeacon |
| **trial_signup** | 決済フォーム（サーバー） | `/api/conversions/track`（API_KEY 認証） | `magitaku/apps/order` の Stripe Webhook handler |
| **contract** | 決済フォーム（サーバー） | `/api/conversions/track`（API_KEY 認証） | `magitaku/apps/order` の Stripe Webhook handler |

**重要**: `trial_signup` と `contract` は LP（Vercel）ではなく、
決済フォーム（Cloud Run）の Stripe Webhook handler 内で記録する。
Stripe の `checkout.session.completed` → `handleTrialSignup()` に追加するのが最もクリーンな実装。

## fid の受け渡し経路

```
LIFF → LP (Vercel) → 決済フォーム (Cloud Run) → Stripe → Webhook → LINE Harness

[1] LIFF redirect: ?fid=xxx を LP URL に付与
[2] LP → 決済フォーム: CTA リンクに ?fid=xxx を引き継ぎ
[3] 決済フォーム → Stripe: trial-checkout で session.metadata.fid に保存
[4] Stripe → Webhook: checkout.session.completed の metadata から fid を取得
[5] Webhook → LINE Harness: POST /api/conversions/track に friendId として送信
```

LP（Vercel）は fid をパススルーするだけで、API 呼び出しは不要。
決済フォーム（Cloud Run）が Stripe metadata 経由で fid を保持し、CV を記録する。

## 環境変数マップ

### Cloudflare Workers（`wrangler secret put`）

| 変数名 | 用途 | 設定タイミング |
|--------|------|---------------|
| `LINE_CHANNEL_SECRET` | Webhook 署名検証 | 初期構築時 |
| `LINE_CHANNEL_ACCESS_TOKEN` | Messaging API | 初期構築時 |
| `API_KEY` | 管理 API 認証（Bearer token） | 初期構築時 |
| `LINE_LOGIN_CHANNEL_ID` | LINE Login OAuth | 初期構築時 |
| `LINE_LOGIN_CHANNEL_SECRET` | LINE Login OAuth | 初期構築時 |
| `LIFF_URL` | LIFF ベース URL | 初期構築時 |
| `ALLOWED_REDIRECT_HOSTS` | redirect allowlist（カンマ区切り） | **ファネル構築時に追加** |

### Cloudflare Pages — LIFF（ビルド時環境変数）

| 変数名 | 用途 | 設定タイミング |
|--------|------|---------------|
| `VITE_LIFF_ID` | LIFF アプリ ID | 初期構築時 |
| `VITE_API_URL` | Worker の URL | 初期構築時 |
| `VITE_BOT_BASIC_ID` | LINE Bot basic ID | 初期構築時 |
| `VITE_LP_VISIT_POINT_ID` | LP 訪問 conversion_point の UUID | **ファネル構築時に追加** |

### Cloud Run — 決済フォーム（環境変数）

| 変数名 | 用途 | 設定タイミング |
|--------|------|---------------|
| `STRIPE_SECRET_KEY` | Stripe API | 既存 |
| `STRIPE_WEBHOOK_SECRET` | Stripe Webhook 検証 | 既存 |
| `DATABASE_URL` | Prisma (PostgreSQL) | 既存 |
| `RESEND_API_KEY` | メール送信 | 既存 |
| `LINE_HARNESS_API_KEY` | LINE Harness API 認証 | **ファネル構築時に追加** |
| `LINE_HARNESS_API_URL` | Worker の URL | **ファネル構築時に追加** |
| `TRIAL_SIGNUP_POINT_ID` | トライアル申込 conversion_point の UUID | **ファネル構築時に追加** |
| `CONTRACT_POINT_ID` | 契約 conversion_point の UUID | **ファネル構築時に追加** |

### Vercel — LP

| 変数名 | 用途 | 設定タイミング |
|--------|------|---------------|
| 既存のみ | LP には LINE Harness 連携の環境変数は不要 | — |

**LP は fid をクエリパラメータで次の画面に渡すだけ。API 呼び出しなし。**

## ネットワークフロー

```
                    ┌─────────┐
           ┌───────►│  LINE   │◄────────┐
           │        │Platform │         │
           │        └────┬────┘         │
           │             │Webhook       │ Messaging API
           │             ▼              │
  ┌────────┴──┐   ┌──────────┐   ┌─────┴─────┐
  │ ユーザー  │──►│ Lステップ │──►│ Cloudflare │
  │ (スマホ)  │   │  (SaaS)  │   │  Workers   │◄──── Cloudflare Pages (管理画面)
  │           │   └──────────┘   │            │
  │           │                  │     ▲      │
  │           │──────────────────┤     │D1    │
  │           │  /auth/line      │  ┌──────┐  │
  │           │  LIFF (Pages)    │  │line- │  │
  │           │                  │  │crm DB│  │
  └─────┬─────┘                  │  └──────┘  │
        │                        └──▲────▲────┘
        │ LP 閲覧                   │    │
        ▼                           │    │
  ┌───────────┐  fid パススルー     │    │ API_KEY 認証
  │  Vercel   │─────────────────┐   │    │ POST /api/conversions/track
  │  (LP)     │                 │   │    │
  └───────────┘                 ▼   │    │
                          ┌─────────┴────┴──┐
                          │  Cloud Run       │
                          │  (決済フォーム)  │──→ Stripe
                          │  apps/order      │──→ Resend
                          │                  │──→ PostgreSQL (Prisma)
                          └──────────────────┘
```

**通信はすべて HTTPS。内部ネットワーク接続はない。**

## コスト概算

| サービス | プラン | 月額 | ファネル追加による変化 |
|----------|--------|------|---------------------|
| Cloudflare Workers | Free | $0 | 変化なし |
| Cloudflare D1 | Free | $0 | 変化なし |
| Cloudflare Pages | Free | $0 | 変化なし |
| Vercel | Pro（既存契約） | $20 | 変化なし |
| Cloud Run | 既存契約 | 既存 | Webhook handler に数行追加のみ |
| Lステップ | プロプラン | 既存 | 変化なし（Webhook 転送は不使用） |
| LINE Messaging API | 既存プラン | 既存 | 変化なし |

**ファネルトラッキング追加によるインフラコスト増: ¥0**。Webhook 転送は不使用（LIFF の friendFlag で代替）。
