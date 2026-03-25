# ファネルトラッキング タスク状況

最終更新: 2026-03-25

---

## 完了済み

- Cloudflare D1 + Worker + LIFF + 管理画面 — 全デプロイ済み、CI/CD 設定済み
- LINE Login チャネル作成（ID: 2009591295）+ LIFF 作成（ID: 2009591295-rjyKeZFV）+ Bot リンク済み
- Worker シークレット 7個設定済み
- conversion_points 3件（lp_visit, trial_signup, contract）登録済み
- entry_routes 登録済み（ig_profile, lp_line_cta, line_ad）
- LP デプロイ済み（Vercel: fid パススルー + UTM 引き継ぎ実装）
- 決済フォーム デプロイ済み（Cloud Run: fid → Stripe → CV 記録実装）
- DB migration 済み（paid_trial_application.fid カラム追加）
- Terraform apply 済み（staging + production: 環境変数 + Secret Manager）
- IG プロフィールリンク変更済み（link.magical-pass.com/line → /auth/line?ref=ig_profile）
- `/trial/line` LP の CTA リンク先を `/auth/line?ref=lp_line_cta` に変更済み（UTM パラメータ引き継ぎ対応）
- CNAME（line.magitaku.com）削除済み
- Git + CI/CD 設定済み（MagicAlPass/line-harness → GitHub Actions → Cloudflare）
- ファネルダッシュボード実装済み（`/funnel` — ステップ型ファネル + チャネル別テーブル + クリエイティブ別展開）
- is_following 同期実装済み（LIFF getFriendship → link-with-tracking で自動更新）
- E2E 検証: 集客フロー（モバイル + デスクトップ）**成功**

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

---

### 2. 広告リンク先 URL 変更

**担当**: 運用担当
**詳細**: `docs/ad-setup-guide.md` 参照

**IG リール広告** — LP 経由:
```
https://www.magitaku.com/trial/line?utm_source=instagram&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&fbclid={{fbclid}}
```

**LINE 広告** — 直行:
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=line_ad&utm_source=line&utm_medium=paid&utm_campaign=キャンペーン名&utm_content=クリエイティブID
```

---

### 3. E2E 検証: LP 遷移ブリッジ + CV 記録

**担当**: 開発者
**前提**: タスク 1（Lステップ差し替え）完了後

| # | テスト | 確認ポイント |
|---|--------|-------------|
| 1 | LINE アプリで LIFF redirect URL をタップ | LP に `?fid=xxx` が付いてリダイレクト |
| 2 | LP の CTA をタップ | 決済フォームに `?fid=xxx` が引き継がれている |
| 3 | D1 確認 | `conversion_events` に lp_visit が記録 |
| 4 | テストカード決済 | Stripe Checkout 完了 |
| 5 | D1 確認 | `conversion_events` に trial_signup が記録 |
| 6 | ファネルダッシュボード確認 | チャネル別の数値が正しい |

---

## 依存関係

```
タスク 1 (Lステップ差し替え) ─── いつでも実行可
タスク 2 (広告 URL 変更)     ─── いつでも実行可
タスク 3 (E2E 検証)          ─── タスク 1 完了後
```

---

## 参考情報

| 項目 | 値 |
|------|-----|
| Worker URL | `https://line-crm-worker.shu-takagi.workers.dev` |
| LIFF URL | `https://liff.line.me/2009591295-rjyKeZFV` |
| LIFF Pages | `https://line-harness-liff-66d.pages.dev` |
| 管理画面 | `https://line-harness-admin-f1k.pages.dev` |
| ファネルダッシュボード | `https://line-harness-admin-f1k.pages.dev/funnel` |
| 流入経路管理 | `https://line-harness-admin-f1k.pages.dev/affiliates` |
| API_KEY | `fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248` |
| LINE Login Channel ID | `2009591295` |
| LIFF ID | `2009591295-rjyKeZFV` |
| Bot Basic ID | `@921jlozu` |
| LP_VISIT_POINT_ID | `6f8ad01e-1e0b-4900-96ae-2dc8a8b19a7b` |
| TRIAL_SIGNUP_POINT_ID | `f41269a3-7a37-4f20-b490-d4a512b1c102` |
| CONTRACT_POINT_ID | `5e5f7969-d727-4525-9cc6-280cfa3281da` |
| GitHub | `https://github.com/MagicAlPass/line-harness` (private) |
| upstream (OSS) | `https://github.com/Shudesu/line-harness-oss` |
