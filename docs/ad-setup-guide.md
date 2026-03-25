# 広告チャネル別 URL 設定ガイド

各広告チャネルでどの URL を設定するかのまとめ。

---

## IG リール広告（Meta 広告マネージャー）

**導線**: 広告タップ → LP → LP 内の「公式LINE友だち追加」ボタン → `/auth/line` → LINE 友だち追加

**広告の CTA リンク先**:
```
https://www.magitaku.com/trial/line?utm_source=instagram&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&fbclid={{fbclid}}
```

**Meta 広告マネージャーでの設定**:
- 目的: トラフィック（ウェブサイト）
- リンク先 URL: 上記の URL
- `{{campaign.name}}`, `{{ad.name}}`, `{{fbclid}}` は Meta の動的パラメータ。自動置換される

**トラッキングの仕組み**:
1. ユーザーが広告をタップ → LP に `?utm_source=instagram&utm_content=リール動画A` 等が付く
2. LP 内の「公式LINE友だち追加」ボタンが UTM パラメータを `/auth/line` に引き継ぐ（実装済み）
3. `/auth/line?ref=lp_line_cta&utm_source=instagram&utm_content=リール動画A` で友だち追加
4. `friends.metadata` に `{"utm_source":"instagram","utm_campaign":"春キャンペーン","utm_content":"リール動画A","fbclid":"xxx"}` が保存される

**分析**:
- ファネル API では `ref=lp_line_cta` として集計される（LP 経由の友だち追加は全てここ）
- **クリエイティブ別の分析** は `friends.metadata` の `utm_content` で絞り込む:
  ```bash
  npx wrangler d1 execute line-crm -c apps/worker/wrangler.toml --remote \
    --command="SELECT display_name, ref_code, json_extract(metadata, '$.utm_content') as creative FROM friends WHERE ref_code = 'lp_line_cta'"
  ```

---

## IG リール広告 → 友だち追加直行（LP を経由しない場合）

**導線**: 広告タップ → `/auth/line` → LINE 友だち追加

**広告の CTA リンク先**:
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_reel_ad_spring&utm_source=instagram&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&fbclid={{fbclid}}
```

**Meta 広告マネージャーでの設定**:
- 目的: トラフィック（ウェブサイト）
- リンク先 URL: 上記の URL
- `{{campaign.name}}`, `{{ad.name}}`, `{{fbclid}}` は Meta の動的パラメータ。自動置換される

---

## LINE 広告（トラフィック広告）

**導線**: トークリスト広告タップ → `/auth/line` → LINE 友だち追加

**広告の遷移先 URL**:
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=line_ad_spring_2026&utm_source=line&utm_medium=paid&utm_campaign=spring_2026
```

**LINE 広告マネージャーでの設定**:
- キャンペーンの目的: **ウェブサイトへのアクセス**（友だち追加ではない）
- ランディングページ URL: 上記の URL
- ※ 友だち追加広告（CPF）だと `/auth/line` を経由しないため追跡不可

---

## IG プロフィールリンク

**導線**: プロフィール → `link.magical-pass.com/line` → `/auth/line` → LINE 友だち追加

**IG プロフィールに貼る URL**: 変更不要
```
https://link.magical-pass.com/line
```

`link.magical-pass.com` の Cloudflare Worker が自動で `/auth/line?ref=ig_profile` にリダイレクトする（設定済み）。

---

## IG オーガニック投稿

**導線**: 投稿のリンク → `/auth/line` → LINE 友だち追加

投稿ごとに異なる ref_code を使うことで、どの投稿からの流入か識別できる。

**投稿に貼る URL**:
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=ig_organic_春tips
```

**ref_code 命名規則**: `ig_organic_{投稿の識別子}`

**新しい投稿を出すたびに**:
1. ref_code を決める（例: `ig_organic_summer_tips`）
2. entry_routes に登録:
   ```bash
   curl -s -X POST "https://line-crm-worker.shu-takagi.workers.dev/api/entry-routes" \
     -H "Authorization: Bearer fdc7b2266b6039815de0ec10e0380fafa54579f5aed9b551fab4f4b787efc248" \
     -H "Content-Type: application/json" \
     -d '{"refCode": "ig_organic_summer_tips", "name": "IG 夏Tips投稿"}'
   ```
3. 投稿のリンクに `/auth/line?ref=ig_organic_summer_tips` を設定

---

## Lステップ配信テンプレート

**導線**: Lステップ配信 → LIFF → LP（`?fid=xxx` 付き）→ 決済フォーム → CV 記録

**テンプレートに貼る URL**:
```
https://liff.line.me/2009591295-rjyKeZFV?redirect=https://www.magitaku.com/trial
```

※ このリンクは LIFF を経由して LP に `?fid=xxx` を付与する。
  ユーザーは一瞬 LIFF が表示された後、LP にリダイレクトされる。

---

## ref_code 一覧（登録済み）

| ref_code | 用途 | entry_route 名 |
|----------|------|---------------|
| ig_profile | IG プロフィールリンク | IGプロフィール |
| ig_reel_ad_spring | IG リール広告 春キャンペーン | IG広告 春キャンペーン |
| line_ad_spring_2026 | LINE 広告 春キャンペーン | LINE広告 春キャンペーン |
| lp_a_line_cta | LP-A LINE バリアント CTA | LP LINE CTA (lp_a_line_cta) |
| lp_b_line_cta | LP-B LINE バリアント CTA | LP LINE CTA (lp_b_line_cta) |
| lp_c_line_cta | LP-C LINE バリアント CTA | LP LINE CTA (lp_c_line_cta) |
