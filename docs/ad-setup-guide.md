# 広告チャネル別 URL 設定ガイド

各広告チャネルでどの URL を設定するかのまとめ。

## 流入経路の登録

新しい広告や投稿を出す前に、管理画面で流入経路（entry_route）を登録する。

**管理画面**: https://line-harness-admin-f1k.pages.dev/affiliates
→ 「+ 流入経路を追加」ボタンから ref コードと表示名を登録

登録すると、ファネル集計や流入経路分析に表示される。

---

## IG リール広告（Meta 広告マネージャー）

**導線**: 広告タップ → LP (`/trial/line`) → LP 内の「公式LINE友だち追加」ボタン → `/auth/line` → LINE 友だち追加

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

## LINE 広告（トラフィック広告）

**導線**: トークリスト広告タップ → `/auth/line` → LINE 友だち追加

**広告の遷移先 URL**:
```
https://line-crm-worker.shu-takagi.workers.dev/auth/line?ref=line_ad&utm_source=line&utm_medium=paid&utm_campaign=キャンペーン名&utm_content=クリエイティブID
```

**LINE 広告マネージャーでの設定**:
- キャンペーンの目的: **ウェブサイトへのアクセス**（友だち追加ではない）
- ランディングページ URL: 上記の URL
- `ref=line_ad` は固定。クリエイティブの区別は `utm_content` で行う
- ※ 友だち追加広告（CPF）だと `/auth/line` を経由しないため追跡不可

**例**:
```
春キャンペーン クリエイティブA:
  ?ref=line_ad&utm_source=line&utm_medium=paid&utm_campaign=spring_2026&utm_content=creative_a

春キャンペーン クリエイティブB:
  ?ref=line_ad&utm_source=line&utm_medium=paid&utm_campaign=spring_2026&utm_content=creative_b
```

**分析**: ファネルダッシュボードで `line_ad` の行をクリック → クリエイティブ別（`utm_content`）の内訳が展開される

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

**手順**:
1. 管理画面（https://line-harness-admin-f1k.pages.dev/affiliates）で流入経路を登録
   - ref コード: `ig_organic_summer_tips`（命名規則: `ig_organic_{投稿の識別子}`）
   - 表示名: `IG 夏Tips投稿`
2. 表示された URL をコピーして投稿のリンクに設定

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

| ref_code | 用途 | 備考 |
|----------|------|------|
| ig_profile | IG プロフィールリンク | link.magical-pass.com/line 経由 |
| lp_line_cta | LP `/trial/line` の友だち追加ボタン | IG広告 → LP 経由の流入はここに集約。クリエイティブ別は `utm_content` で分析 |
| line_ad | LINE 広告 | クリエイティブ別は `utm_content` で分析 |

※ 新しい流入経路は管理画面から追加可能
