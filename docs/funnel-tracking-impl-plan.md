# ファネルトラッキング 実装計画書

設計書（`funnel-tracking-design.md`）、インフラ構成（`funnel-tracking-infra.md`）、
ランブック（`funnel-tracking-runbook.md`）に基づく実装計画。

## 対象リポジトリ

| リポジトリ | パス | 役割 |
|-----------|------|------|
| `line-mp` | `/Users/ShuTakagi/Development/line-mp` | LINE Harness（Worker + LIFF + 管理画面） |
| `service-page-magitaku` | `/Users/ShuTakagi/Development/service-page-magitaku` | LP（Vercel） |
| `magitaku` | `/Users/ShuTakagi/Development/magitaku` | 決済フォーム（Cloud Run: `apps/order`） |

---

## 実装タスク一覧

### Group A: LINE Harness Worker（`line-mp/apps/worker`）

#### A0. entry_routes CRUD API を Worker に公開

- **変更対象**: `apps/worker/src/routes/` に新規ファイル `entry-routes.ts` を作成
- **内容**: DB層の `createEntryRoute`, `getEntryRoutes`, `updateEntryRoute`, `deleteEntryRoute` を HTTP route として公開
- **エンドポイント**:
  - `GET /api/entry-routes` — 一覧
  - `POST /api/entry-routes` — 作成
  - `PUT /api/entry-routes/:id` — 更新
  - `DELETE /api/entry-routes/:id` — 削除
- **認証**: API_KEY 必須（既存の authMiddleware で保護）
- **`apps/worker/src/index.ts`**: route を import & mount

#### A1. `/api/liff/link-with-tracking` — モバイル導線パラメータ保存（実装 A: コア）

- **変更対象**: `apps/worker/src/routes/liff.ts`
- **内容**: 新 endpoint。`/api/liff/link` の処理 + ref/utm/広告パラメータの保存
- **処理フロー**:
  1. ID token 検証 → lineUserId 取得
  2. `getFriendByLineUserId()` → friend が無ければ直接 INSERT（`is_following=0`）
  3. `friends.ref_code` を UPDATE（first-touch: `WHERE ref_code IS NULL`）
  4. `friends.metadata` に gclid/fbclid/utm_* を merge 保存
  5. `recordRefTracking()` で ref_tracking に記録
  6. `getEntryRouteByRefCode()` → マッチすれば `addTagToFriend()`
  7. user link 処理（既存 `/api/liff/link` と同じ）
- **authMiddleware**: `/api/liff/` prefix で既に公開除外済み

#### A2. `/auth/line` の LIFF URL に全 UTM パラメータを転送

- **変更対象**: `apps/worker/src/routes/liff.ts` の `GET /auth/line`
- **内容**: `liffParams` に `utm_medium`, `utm_campaign`, `utm_content`, `utm_term` を追加
- **同時に**: `/auth/callback` の保存処理にも `utm_content`, `utm_term` を追加

#### A3. `POST /api/conversions/public-track` — 公開 CV 記録エンドポイント

- **変更対象**: `apps/worker/src/routes/conversions.ts`
- **内容**: 認証なしで lp_visit のみ記録可能な公開エンドポイント
- **バリデーション**:
  - `friendId` の実在性を DB で検証
  - `conversionPointId` の `event_type` が `lp_visit` であることをホワイトリスト検証
  - それ以外は 403
- **authMiddleware**: 公開除外リストに追加（`middleware/auth.ts`）

#### A5. `GET /api/analytics/funnel` — ファネルレポート API

- **変更対象**: `apps/worker/src/routes/liff.ts`（既存の analytics routes の近く）
- **内容**: 設計書の CTE クエリを実装
- **パラメータ**: `from`, `to`（省略時は全期間）
- **レスポンス**: ref_code 別の friendAdds / lpVisits / trialSignups / contracts + 各率

#### A6. 既存 API の `is_following` フィルタ追加

- **変更対象**:
  - `packages/db/src/friends.ts` — `getFriends()`, `getFriendCount()`
  - `apps/worker/src/routes/liff.ts` — `/api/analytics/ref-summary`, `/api/analytics/ref/:refCode`
- **内容**: 仮レコード（`is_following=0`）が既存指標を汚さないようフィルタ追加

---

### Group B: LINE Harness LIFF（`line-mp/apps/liff`）

#### B1. `main.ts` — 追跡パラメータ付き link endpoint の呼び分け

- **変更対象**: `apps/liff/src/main.ts` の `linkAndAddFlow()`
- **内容**:
  - URL からref/gclid/fbclid/utm_* を読み取り
  - 追跡パラメータがあれば `/api/liff/link-with-tracking` を呼ぶ
  - なければ従来の `/api/liff/link` を呼ぶ
  - affiliate click API への送信（L201-206）は削除（ref_tracking で代替）

#### B2. `main.ts` — redirect フローに friend_id 付与 + LP 訪問記録

- **変更対象**: `apps/liff/src/main.ts` の redirect 処理ブロック
- **内容**:
  - `/api/liff/profile` を timeout 付き（800ms）で呼び、friend_id を取得
  - `isFollowing` ガード: false なら fid 付与・記録をスキップ
  - redirect URL に `?fid=xxx` を付与
  - `navigator.sendBeacon` で `public-track` に lp_visit を記録（keepalive fallback付き）
  - `VITE_LP_VISIT_POINT_ID` 環境変数から conversion_point_id を取得

---

### Group C: LP（`service-page-magitaku`）

#### C1. LP ページで fid をクエリパラメータから受け取り、CTA に引き継ぎ

- **変更対象**: `src/app/lp-a-line/page.tsx`（+ 他の line バリアント: lp-b-line, lp-c-line）
- **内容**:
  - URL の `fid` パラメータを読み取り
  - CTA ボタン（決済フォームへのリンク）に `?fid=xxx` を付与
  - 広告パラメータ（utm_*, fbclid, gclid）も引き継ぎ（友だち追加ボタンのリンクに載せる）

---

### Group D: 決済フォーム（`magitaku/apps/order`）

#### D1. `/apply-trial` で fid を受け取り、Stripe metadata に保存

- **変更対象**: `apps/order/src/app/apply-trial/` 周辺
- **内容**:
  - URL パラメータ `fid` を読み取り、フォームの hidden state に保持
  - `POST /api/payment/trial-checkout` で Stripe Checkout Session 作成時に `metadata.fid` を含める

#### D2. Stripe Webhook handler で CV を記録

- **変更対象**: `apps/order/src/app/api/payment/webhook/` 周辺
- **内容**:
  - `checkout.session.completed` の handler（`handleTrialSignup()` 等）に追加
  - `session.metadata.fid` を取得
  - fid があれば LINE Harness API に `POST /api/conversions/track` を送信（API_KEY 認証）
  - trial_signup / contract の conversionPointId は環境変数から取得
- **環境変数追加**: `LINE_HARNESS_API_KEY`, `LINE_HARNESS_API_URL`, `TRIAL_SIGNUP_POINT_ID`, `CONTRACT_POINT_ID`

---

---

## 実装順序

依存関係を考慮した推奨順序:

```
Phase 1: Worker API 基盤 (line-mp)
  A0 (entry_routes CRUD)
  A2 (/auth/line UTM 転送)
  A3 (public-track)
  A6 (is_following フィルタ)

Phase 2: モバイル導線コア (line-mp)
  A1 (link-with-tracking)
  B1 (LIFF link 呼び分け)
  B2 (LIFF redirect + fid + lp_visit)

Phase 3: LP + 決済フォーム連携 (service-page-magitaku + magitaku)
  C1 (LP fid パススルー)
  D1 (決済フォーム fid → Stripe metadata)
  D2 (Stripe Webhook → CV 記録)

Phase 4: 分析 API (line-mp)
  A5 (ファネル API)
```

## 実装完了

全タスク実装済み。追加で以下も実装:
- ファネルダッシュボード（`apps/web/src/app/funnel/page.tsx`）
- クリエイティブ別内訳 API（`GET /api/analytics/funnel/:refCode/creatives`）
- entry_routes 管理 UI（流入経路分析ページに追加・削除ボタン）
- is_following の LIFF 同期（Webhook 不要で友だち状態を更新）
- LP の UTM パラメータ引き継ぎ（`/trial/line` → `/auth/line`）
