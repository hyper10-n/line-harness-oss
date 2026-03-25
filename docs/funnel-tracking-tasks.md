# ファネルトラッキング 残タスク

最終更新: 2026-03-25

---

## 完了済み

- Cloudflare D1 + Worker + LIFF + 管理画面 — 全デプロイ済み
- LINE Login チャネル作成（ID: 2009591295）+ LIFF 作成（ID: 2009591295-rjyKeZFV）+ Bot リンク済み
- Worker シークレット 7個設定済み
- conversion_points 3件 + entry_routes 3件 登録済み
- LP デプロイ済み（Vercel: fid パススルー実装）
- 決済フォーム デプロイ済み（Cloud Run: fid → Stripe → CV 記録実装）
- DB migration 済み（paid_trial_application.fid カラム追加）
- Terraform apply 済み（staging + production: 環境変数 + Secret Manager）
- IG プロフィールリンク変更済み（link.magical-pass.com/line → /auth/line?ref=ig_profile）
- E2E 検証: 集客フロー（モバイル + デスクトップ）**成功**
  - `ref_tracking` に `ig_profile` / `test_e2e` が記録されている
  - `friends.ref_code` のファーストタッチ保持が正しく動作

---

## 残タスク

### 1. Lステップ配信テンプレートのリンク差し替え

**担当**: スタッフに依頼
**作業**: LP への誘導リンクを全て以下に差し替え

```
変更前: https://www.magitaku.com/trial
変更後: https://liff.line.me/2009591295-rjyKeZFV?redirect=https://www.magitaku.com/trial
```

固定 URL なので一度変えれば完了。配信内容・タイミングの運用は変更なし。

**これにより**: Lステップ配信 → LIFF が LP に `?fid=xxx` を付けてリダイレクト → 決済フォームまで fid が引き継がれ → CV が記録される。

---

### 2. 広告リンク先 URL 変更

**担当**: 運用担当

**IG リール広告（Meta 広告マネージャー）:**
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_reel_ad_spring&utm_source=instagram&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&fbclid={{fbclid}}
```

**LINE 広告（トラフィック広告に変更）:**
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=line_ad_spring_2026&utm_source=line&utm_medium=paid&utm_campaign=spring_2026
```

---

### 3. E2E 検証: LP 遷移ブリッジ + CV 記録

**担当**: 開発者
**前提**: タスク 1（Lステップ差し替え）完了後

テスト項目:

| # | テスト | 確認ポイント |
|---|--------|-------------|
| 1 | LINE アプリで `https://liff.line.me/2009591295-rjyKeZFV?redirect=https://www.magitaku.com/trial` をタップ | LIFF → LP にリダイレクト。LP の URL に `?fid=xxx` が付いている |
| 2 | LP の CTA「55%OFFキャンペーンに申込」をタップ | 決済フォーム `/apply-trial?fid=xxx` に遷移。fid が引き継がれている |
| 3 | D1 で `lp_visit` を確認 | `conversion_events` に lp_visit が記録されている |
| 4 | 決済フォームでテストカード決済 | Stripe Checkout 完了 |
| 5 | D1 で `trial_signup` を確認 | `conversion_events` に trial_signup が friend_id 付きで記録されている |
| 6 | ファネル集計 API を確認 | ref_code 別に friendAdds / lpVisits / trialSignups が正しい |

```bash
# LP 遷移後の DB 確認
npx wrangler d1 execute line-crm -c apps/worker/wrangler.toml --remote \
  --command="SELECT ce.friend_id, cp.event_type, ce.created_at FROM conversion_events ce JOIN conversion_points cp ON ce.conversion_point_id = cp.id ORDER BY ce.created_at DESC LIMIT 5"

# ファネル集計
curl -s -H "Authorization: Bearer fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248" \
  "https://line-crm-worker.shu-takagi.workers.dev/api/analytics/funnel?from=2026-03-01&to=2026-03-31" | python3 -m json.tool
```

---

### 4. CNAME 削除 — Done

---

### 5. `/trial/line` LP の CTA リンク先を変更

**担当**: 開発者
**現状**: LINE バリアント LP（`/trial/line`, `/trial/b/line`, `/trial/c/line`）の CTA が `page.line.me/921jlozu?oat_content=url&openQrModal=true` に直リンクしている。これだと LINE Harness を経由しないため、流入追跡ができない。

**変更内容**: `src/lib/lp.ts` の LINE バリアントの `ctaHref` を `/auth/line` に変更する。
ref_code で LP バリアント別の流入を識別できるようにする:

```
lp-a-line: https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_a_line_cta
lp-b-line: https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_b_line_cta
lp-c-line: https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=lp_c_line_cta
```

**対象リポジトリ**: `service-page-magitaku`
**対象ファイル**: `src/lib/lp.ts`

---

### 6. line-mp リポジトリの Git + CI/CD 設定

**担当**: 開発者
**現状**: line-mp リポジトリはローカルで変更しただけで、リモートへの push や自動デプロイの仕組みがない。手動で `pnpm deploy:worker` / `npx wrangler pages deploy` している。

**やること**:
- GitHub リポジトリを作成（private）
- ローカルの変更をコミット & push
- CI/CD を設定:
  - Worker: GitHub Actions or Cloudflare Pages の Git 連携で `pnpm deploy:worker` を自動実行
  - LIFF: Cloudflare Pages の Git 連携（push → 自動ビルド・デプロイ）
  - 管理画面: 同上
- `.env` や シークレットは CI/CD の環境変数で管理

---

## 依存関係

```
タスク 1 (Lステップ差し替え) ─── いつでも実行可
タスク 2 (広告 URL 変更)     ─── いつでも実行可
タスク 3 (E2E 検証)          ─── タスク 1 完了後
タスク 4 (CNAME 削除)        ─── いつでも実行可
タスク 5 (LP CTA 変更)       ─── いつでも実行可
タスク 6 (Git + CI/CD)       ─── いつでも実行可（早めに推奨）
```

## 参考情報

| 項目 | 値 |
|------|-----|
| Worker URL | `https://line-crm-worker.shu-takagi.workers.dev` |
| LIFF URL | `https://liff.line.me/2009591295-rjyKeZFV` |
| LIFF Pages | `https://line-harness-liff-66d.pages.dev` |
| 管理画面 | `https://line-harness-admin-f1k.pages.dev` |
| API_KEY | `fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248` |
| LINE Login Channel ID | `2009591295` |
| LIFF ID | `2009591295-rjyKeZFV` |
| Bot Basic ID | `@921jlozu` |
| LP_VISIT_POINT_ID | `6f8ad01e-1e0b-4900-96ae-2dc8a8b19a7b` |
| TRIAL_SIGNUP_POINT_ID | `f41269a3-7a37-4f20-b490-d4a512b1c102` |
| CONTRACT_POINT_ID | `5e5f7969-d727-4525-9cc6-280cfa3281da` |
