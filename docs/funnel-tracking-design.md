# マジタク マーケティングファネル トラッキング設計書

## 前提

- LINE CRMとして自社OSSの [LINE Harness](https://github.com/Shudesu/line-harness-oss) を使用
- Cloudflare Workers + D1 上で稼働
- Webhook処理、タグ管理、conversion_events、LIFFアプリを完全にコントロール可能
- **Lステップは解約しない**。スタッフがナーチャリング配信に使用中
- LINE Harness はトラッキング・分析レイヤーとして共存させる
- **ユーザーは基本スマホで操作する** — 全導線をモバイル（LIFF）ファーストで設計する
  - 集客: IG/LINE広告 → スマホブラウザ → LINE アプリ起動 → LIFF
  - ナーチャリング: LINE アプリ内でメッセージ受信 → LIFF 経由で LP 遷移
  - CV: スマホブラウザで LP 閲覧・フォーム送信
  - PC アクセスはフォールバック扱い（OAuth callback 経由）

## 1. ファネル構造と課題

```
[集客]                                   [ナーチャリング]       [コンバージョン]
 IG プロフィール(自然流入) ──┐
 IG リール広告 → LP ─────────┤→ /auth/line → LINE友だち追加 → メッセージ → LP → 有料トライアル → 契約
 LINE広告(トラフィック) ─────┘
```

**課題**: LINEを挟むと「どの集客チャネル/どのクリエイティブから来た人か」が途切れる。
友だち追加→LP申込みの間で個人の行動が繋がらない。

**追加課題**:
- LINE広告の友だち追加広告（CPF）は即友だち追加されるため、個人レベルの流入追跡ができない
  → **トラフィック広告に変更し、`/auth/line` を経由させることで解決**
- Lステップの広告連携はGoogle広告のみ対応。Meta広告・LINE広告は非対応
- Lステップのテンプレートから外部DBの値を動的にURLに埋め込むことはできない

### 集客チャネル別の導線

| チャネル | 導線 | 友だち追加ボタンのリンク先 |
|---------|------|--------------------------|
| **IG プロフィール** | プロフィールリンク → `/auth/line` | `link.magical-pass.com/line` のリダイレクト先を `/auth/line?ref=ig_profile` に変更 |
| **IG リール広告** | 広告 CTA → LP → LP 内の友だち追加ボタン → `/auth/line` | LP 内ボタンのリンク先を `/auth/line?ref=ig_reel_ad_xxx&utm_*=...` に変更。LP 側で広告パラメータを引き継ぎ |
| **IG オーガニック投稿** | 投稿リンク → `/auth/line` | 投稿ごとに短縮 URL を作成、`/auth/line?ref=ig_organic_xxx` にリダイレクト |
| **LINE 広告** | 広告タップ → `/auth/line`（トラフィック広告） | `/auth/line?ref=line_ad_xxx&utm_source=line&utm_medium=paid` を広告の遷移先に設定 |

**LINE 広告の注意**: 従来の友だち追加広告（CPF）ではなく、**トラフィック広告**として `/auth/line` に遷移させる。
ワンクッション増えるが、個人レベルのファネル追跡が可能になる。

## 2. 解決策: 既存機能の最大活用 + 最小限の拡張

### LINE Harness に既にある機能

> **注意**: 以下の「対応済」はデスクトップ OAuth callback（`/auth/callback`）経由の場合。
> モバイル導線（LIFF 直接起動）では ref/gclid/fbclid/utm_* の保存処理が未実装のため、実装 A（コア実装）で対応が必要。

| やりたいこと | 既にある機能 | 実装場所 | モバイル対応状況 |
|---|---|---|---|
| 集客チャネルからの友だち追加+パラメータ取得 | `GET /auth/line` — LINE Login OAuth + `bot_prompt=aggressive` で友だち追加+UUID取得を一発で実行。`ref`, `gclid`, `fbclid`, `utm_source`, `utm_medium`, `utm_campaign` に対応済 | `apps/worker/src/routes/liff.ts:30` | **デスクトップのみ**。モバイルは LIFF に飛ばすが、LIFF→`/api/liff/link` では ref/広告パラメータを保存しない |
| 友だち追加前のパラメータ保持 | OAuth `state` にJSON化して保持。友だち追加完了後のcallbackで復元して記録 | `liff.ts:56`, `liff.ts:89` | **デスクトップのみ**。モバイルは LIFF URL のクエリパラメータとして渡すが、LIFF 側で読み取り・保存する処理がない |
| 流入元コード別の記録 | `entry_routes` テーブル + `ref_tracking` テーブル。`friends.ref_code` にファーストタッチ記録 | `migration 003`, `entry-routes.ts` | **デスクトップのみ**（`/auth/callback` 内で処理） |
| 広告パラメータの保存 | `friends.metadata` JSON に gclid, fbclid, UTM を自動保存 | `liff.ts:240-257`, `migration 004` | **デスクトップのみ**（`/auth/callback` 内で処理） |
| 流入元コードに基づく自動タグ付与 | `entry_routes.tag_id` による自動タグ付与 | `liff.ts:229-232` | **デスクトップのみ**（`/auth/callback` 内で処理） |
| line_user_id → friend_id の解決 | `POST /api/liff/profile` — lineUserId で friend_id を返す（認証不要） | `liff.ts:275` |
| LP URL をLIFF経由に変換 | `POST /api/links/wrap` — URL を LIFF redirect 付きにラップ | `liff.ts:488` |
| LIFF 内で redirect パラメータ付きLP遷移 | LIFF の `?redirect=URL` パラメータ対応済。UUID linking 後にリダイレクト | `apps/liff/src/main.ts:209-217` |
| CV イベント記録 | `POST /api/conversions/track` — 汎用コンバージョン記録 | `conversions.ts:84` |
| 流入元コード別分析 | `GET /api/analytics/ref-summary` — ref_code 別の友だち数・クリック数 | `liff.ts:375` |
| URL クリック計測 | `tracked_links` + `link_clicks` テーブル。クリック時に自動タグ付与可能 | `tracked-links.ts`, `migration 006` |

### 基本方針

- **Lステップ**: ナーチャリング配信はスタッフが今まで通り運用。変更なし
- **LINE Harness**: 既存の `/auth/line`・LIFF・CV トラッキング機能をそのまま活用。追加開発は最小限
- **新規LIFFアプリは作らない**: 既存の1つの LIFF で集客もLP遷移ブリッジも対応可能
- **新規テーブルは作らない**: 既存の `ref_tracking` + `friends.metadata` + `conversion_events` で全データを記録

### アーキテクチャ概要

```
═══════════════════ 集客フェーズ ═══════════════════

                       既存の /auth/line をそのまま使う
                       (ref + utm_* + 広告パラメータ対応済)

 IG リール投稿 ──→ /auth/line?ref=ig_organic_spring_tips ────────────┐
                                                                      │
 IG リール広告 ──→ /auth/line?ref=ig_ad&utm_campaign={{campaign.name}} │→ 友だち追加
                   &fbclid={{fbclid}}                                 │   + UUID取得
                                                                      │   + 流入元記録
 LINE広告 ───────→ /auth/line?ref=line_ad_spring_2026 ───────────────┘
                                                                      │
                                                                      ▼
                   LINE Harness DB に自動記録:
                   ├── ref_tracking (ref_code, friend_id)
                   ├── friends.ref_code = "ig_ad" (ファーストタッチ)
                   ├── friends.metadata = {"fbclid":"xxx","utm_campaign":"spring"}
                   └── friend_tags (entry_routes で設定したタグを自動付与)

═══════════════════ ナーチャリングフェーズ ═══════════════════

LINE Platform ──→ Lステップ（既存のまま）
                     │           │
                     │ 配信運用   │ Webhook転送（月額5,500円）
                     │ スタッフ   │
                     ▼           ▼
               メッセージ配信   LINE Harness Worker /webhook
               (LP誘導リンク)   (友だち情報の同期・イベント記録)
                     │
               ※ LPリンクは既存LIFFの ?redirect= を使う
                     │
                     ▼

═══════════════════ コンバージョンフェーズ ═══════════════════

ユーザーがLINEメッセージ内リンクをタップ
    │
    ▼
既存LIFF (?redirect=https://www.magitaku.com/trial)
    │  liff.getProfile() → UUID linking（既存処理）
    │  LP訪問をconversion_eventとして記録（※拡張ポイント）
    │  friend_id をクエリパラメータに付与してリダイレクト
    ▼
LP (www.magitaku.com/trial?fid=abc-def-ghi)
    │
    │ フォーム送信（名前・電話番号 + hidden: fid）
    ▼
LINE Harness API ── POST /api/conversions/track（既存API）
                    friend_id で流入元まで遡れる
```

## 3. LIFFアプリは既存の1つをそのまま使う

### 3.1 集客用途: /auth/line をそのまま使う

`/auth/line` は以下を処理する（`apps/worker/src/routes/liff.ts:30-268`）:
- LINE Login OAuth で `bot_prompt=aggressive` → 友だち追加を強力に促す
- `ref` パラメータ → `ref_tracking` に記録、`friends.ref_code` にファーストタッチ保存
- `gclid`, `fbclid`, `utm_*` → `friends.metadata` JSON に保存
- `entry_routes` にマッチする ref_code があれば自動タグ付与（シナリオ登録は現行コードでは TODO のまま未実装。本設計のスコープ外とし、必要に応じて後続タスクで対応する）

**⚠️ 重要: 上記の保存処理はデスクトップ経由（`/auth/callback`）でのみ動作する。**

モバイル導線では `/auth/line` のランディングページが LIFF URL にリダイレクトし、
LIFF 側（`main.ts`）→ `/api/liff/link` に進むが、このパスでは以下が未実装:
- `ref` → `ref_tracking` への記録、`friends.ref_code` への保存
- `gclid`, `fbclid`, `utm_*` → `friends.metadata` への保存
- `entry_routes` に基づく自動タグ付与
- `ref` は `main.ts:201` で affiliate click API に送られるが、affiliate_code が未登録なら 404 になる

**→ 実装 A（後述）で LIFF 側にもパラメータ保存処理を追加する必要がある。**

### 3.2 LP遷移ブリッジ: 既存LIFFの ?redirect= を使う

既存LIFFアプリ（`apps/liff/src/main.ts:209-217`）は `?redirect=URL` パラメータに対応済み。
UUID linking 完了後に指定URLへリダイレクトする。

**変更点**: リダイレクト時に `friend_id` をクエリパラメータに付与する処理を追加する（後述）。

```
Lステップの配信テンプレートに貼る固定URL:
https://liff.line.me/{LIFF_ID}?redirect=https://www.magitaku.com/trial
```

処理フロー（既存 + 最小拡張）:
```
1. LIFF初期化 → liff.getProfile()（既存処理）
2. POST /api/liff/profile で friend_id を取得（既存API）
3. conversion_event として LP訪問を記録（新規: 数行追加）
4. redirect URL に ?fid=friend_id を付与してリダイレクト（新規: 数行追加）
```

**スタッフへの依頼は「配信テンプレートのLPリンクをこのURLに差し替えて」だけ。**
固定URLなので、テンプレートを一度変えればその後はずっと同じ。

LIFFが間に入るのは一瞬（リダイレクト）なので、ユーザー体験はほぼ変わらない。

## 4. Lステップ ↔ LINE Harness の共存設定

### 4.1 Webhook 転送は使わない

~~Lステップの Webhook 転送機能（月額 5,500 円）は使用しない。~~

**理由**: ファネルトラッキングに必要な「友だち追加の検知」は LIFF 側の `liff.getFriendship()` で代替できる。
Webhook 転送には以下の課題もあるため、コスト・複雑性の両面で不採用とする:
- 月額 5,500 円の追加コスト
- `X-Line-Signature` / raw body 透過の検証が必要
- 申請後 3 営業日の待ち時間

**代替方式**: LIFF の `friendFlag` による友だち状態検知

```typescript
// main.ts — 既存のコード
const { friendFlag } = await liff.getFriendship();
```

`friendFlag === true` の場合、`/api/liff/link-with-tracking` に `isFriend: true` を渡し、
**最初から `is_following = 1` で INSERT する**。仮レコード（`is_following=0`）→ Webhook で昇格の
2 段階が不要になる。

`friendFlag === false`（友だち追加前）の場合:
- 仮レコード（`is_following=0`）を作成
- LIFF の既存処理で友だち追加 UI を表示
- ユーザーが友だち追加後、`visibilitychange` イベントで `friendFlag` を再チェック（`main.ts:110-118` の既存処理）
- `friendFlag === true` になったら Worker API を呼んで `is_following = 1` に更新

**unfollow の検知**: Webhook がないためリアルタイムでは検知できない。
ファネル SQL は unfollow で CV データが消えない設計（cohort CTE）のため、集計への影響は限定的。
必要に応じて、Cron（5 分間隔の既存処理）で LINE Messaging API の
`GET /v2/bot/followers/ids` を定期チェックし、unfollow を検知する運用も可能（将来対応）。

### 4.2 Lステップとの共存方式

Webhook 転送を使わないため、LINE Harness は **Webhook を直接受信しない**。
友だち情報の同期は LIFF アクセス時にオンデマンドで行う。

### 4.3 役割分担まとめ

| 機能 | 担当 | 変更の有無 |
|------|------|-----------|
| メッセージ配信・ステップ配信 | Lステップ | 変更なし |
| リッチメニュー | Lステップ | 変更なし |
| シナリオ設計・運用 | Lステップ（スタッフ） | 変更なし |
| 配信テンプレート内のLPリンク | Lステップ | **既存LIFFのURLに差し替え（1回のみ）** |
| 友だち追加の流入元記録 | LINE Harness `/auth/line` | **既存機能をそのまま使用** |
| LP訪問記録 | LINE Harness `conversion_events` | **既存テーブルにイベント追加** |
| トライアル申込み記録 | LINE Harness `POST /api/conversions/track` | **既存APIをそのまま使用** |
| ファネル分析・ダッシュボード | LINE Harness | **新規（APIとUI）** |
| 友だち状態の同期 | LINE Harness（LIFF `friendFlag`） | **LIFF アクセス時にオンデマンド検知（Webhook 転送は不使用）** |

## 5. 実装が必要な変更（最小構成）

### 拡張 A: /auth/line に広告パラメータを追加（既存コード小修正）

現在 `ref`, `gclid`, `fbclid`, `utm_*` に対応済。
チャネル・クリエイティブ・広告ID をより構造的に扱いたい場合、`friends.metadata` への保存を拡張する。

```
/auth/line?ref=ig_reel_ad_spring
  &utm_source=instagram
  &utm_medium=paid
  &utm_campaign=spring_2026
  &utm_content=reel_spring_tips
  &fbclid={{fbclid}}
```

**ref コードの命名規則で管理するのが最もシンプル**: `{channel}_{format}_{campaign}_{creative}`
→ `entry_routes` に登録 → 自動タグ付与・分析が既存機能だけで完結する。

### 実装 A: LIFF モバイル導線でのパラメータ保存（最優先・コア実装）

**これが主導線の実装であり、「拡張」ではない。**
ユーザーの大半はスマホ経由のため、モバイル導線（`/auth/line` → LIFF → `main.ts` → `/api/liff/link`）の
パラメータ保存が動かなければ、トラッキング全体が機能しない。

**現状の問題**: モバイル流入では ref/gclid/fbclid/utm_* の保存処理が一切ない。
デスクトップの `/auth/callback` にだけある（こちらはフォールバック）。

**対応方針**: 3箇所の修正が必要。

#### (0) Worker 側（`/auth/line`）: LIFF URL に全 UTM パラメータを転送する

現在の `/auth/line` は LIFF URL に `ref/gclid/fbclid/utm_source` しか渡していない。
`utm_medium`/`utm_campaign`/`utm_content`/`utm_term` も `liffParams` に追加する:

```typescript
// liff.ts の /auth/line 内
if (utmMedium) liffParams.set('utm_medium', utmMedium);
if (utmCampaign) liffParams.set('utm_campaign', utmCampaign);
if (utmContent) liffParams.set('utm_content', utmContent);
if (utmTerm) liffParams.set('utm_term', utmTerm);
```

同様に、デスクトップ経路も対応が必要:
- `/auth/line` の OAuth `state` JSON に `utm_content`/`utm_term` を追加（encode 側）
- `/auth/callback` の `state` パース処理に `utm_content`/`utm_term` を追加（decode 側）
- `/auth/callback` の `friends.metadata` 保存処理に `utm_content`/`utm_term` を追加

#### (1) LIFF 側（`main.ts`）: クエリパラメータを読み取って `/api/liff/link` に渡す

現在の `linkAndAddFlow()` は `ref` を affiliate click API に送っているが、これは用途が異なる。
ref/gclid/fbclid/utm_* を `/api/liff/link` のリクエストボディに含めるよう修正する。
また、affiliate click API への送信（`main.ts:201-206`）は削除する（ref_tracking で代替）。

```typescript
// main.ts の linkAndAddFlow() 内
const params = new URLSearchParams(window.location.search);
const ref = params.get('ref');
const gclid = params.get('gclid');
const fbclid = params.get('fbclid');
const utmSource = params.get('utm_source');
const utmMedium = params.get('utm_medium');
const utmCampaign = params.get('utm_campaign');
const utmContent = params.get('utm_content');
const utmTerm = params.get('utm_term');

const linkPromise = apiCall('/api/liff/link', {
  method: 'POST',
  body: JSON.stringify({
    idToken: rawIdToken,
    displayName: profile.displayName,
    existingUuid: existingUuid,
    ref,
    gclid,
    fbclid,
    utmSource,
    utmMedium,
    utmCampaign,
    utmContent,
    utmTerm,
  }),
})
```

#### (2) Worker 側（`/api/liff/link`）: 受け取ったパラメータを保存する

現在の `/api/liff/link` は `idToken` と `displayName` しか処理していない。
`/auth/callback` と同等の保存処理（ref_tracking 記録、friends.ref_code 更新、
friends.metadata への広告パラメータ保存、entry_routes による自動タグ付与）を追加する。

**⚠️ 友だち未フォロー時の問題**: モバイル初回流入で友だち追加前の場合、
`/api/liff/link` は `getFriendByLineUserId()` で friend レコードが見つからず 404 を返す。
この場合、パラメータ保存処理に到達しない。

**対応策**: 仮レコード作成のアプローチは `/api/liff/link` の共通性を考慮し、
**追跡パラメータ付き導線専用の新 endpoint** を用意する。

**⚠️ `/api/liff/link` は booking/form からも呼ばれる共通 endpoint であるため、
ここに仮レコード作成を入れると、予約・フォーム用途の LIFF 訪問でも不要なレコードが増える。**

**⚠️ `upsertFriend()` の実装上の制約**: 現在の `upsertFriend()` は INSERT/UPDATE の両方で
`is_following = 1` をセットするため、仕様書の「`is_following=0` で仮登録」は
そのままでは実装できない。`upsertFriend()` を使わず、直接 INSERT する必要がある。

```
POST /api/liff/link-with-tracking
```

このエンドポイントは `/api/liff/link` の処理に加え、以下を行う:
- friend が見つからない場合、LIFF から受け取った `isFriend` フラグに基づいて INSERT する。
  `isFriend=true`（LIFF の `friendFlag` が true）なら **最初から `is_following=1`** で作成する。
  `isFriend=false` なら `is_following=0` の仮レコードを作成する。
  LIFF の再送・二重起動との競合に備え、`ON CONFLICT` で競合耐性を確保する:
  ```typescript
  const id = crypto.randomUUID();
  const now = jstNow();
  const isFollowing = body.isFriend ? 1 : 0;
  await db.prepare(
    `INSERT INTO friends (id, line_user_id, display_name, is_following, metadata, created_at, updated_at)
     VALUES (?, ?, ?, ?, '{}', ?, ?)
     ON CONFLICT(line_user_id) DO UPDATE SET
       is_following = MAX(is_following, excluded.is_following),
       updated_at = excluded.updated_at`
  ).bind(id, lineUserId, displayName, isFollowing, now, now).run();
  // INSERT 後に改めて取得（既存レコードがあった場合も正しく取得される）
  const friend = await getFriendByLineUserId(db, lineUserId);
  ```
  `MAX(is_following, excluded.is_following)` により、一度 `is_following=1` になったレコードが
  後続リクエストで `0` に戻ることを防ぐ。

- **仮レコードの昇格（Webhook なし）**: LIFF の既存処理（`main.ts:110-118`）で
  `visibilitychange` イベント時に `friendFlag` を再チェックしている。
  友だち追加後に `friendFlag=true` になったら、Worker API を呼んで `is_following=1` に更新する:
  ```typescript
  // main.ts の visibilitychange ハンドラ内（既存処理を拡張）
  if (friendFlag) {
    await apiCall('/api/liff/update-follow-status', {
      method: 'POST',
      body: JSON.stringify({ lineUserId: profile.userId, isFollowing: true }),
    });
  }
  ```
- ref/gclid/fbclid/utm_* を `ref_tracking`/`friends.ref_code`/`friends.metadata` に保存
- `entry_routes` に基づく自動タグ付与

`main.ts` の `linkAndAddFlow()` では、追跡パラメータの有無でエンドポイントを切り替える:
```typescript
const hasTrackingParams = ref || gclid || fbclid || utmSource || utmMedium || utmCampaign || utmContent || utmTerm;
const linkEndpoint = hasTrackingParams ? '/api/liff/link-with-tracking' : '/api/liff/link';
```

**⚠️ tracking params なしのモバイル初回流入**: `ref` なし・UTM なしで `/auth/line` にアクセスした場合、
`/api/liff/link` が呼ばれるが、友だち未フォロー時は `getFriendByLineUserId()` が 404 を返す。
この場合 UUID linking は失敗するが、友だち追加は LINE の `bot_prompt=aggressive` で別途進行し、
Webhook の `follow` イベントで `upsertFriend()` が正常にレコードを作成する。
UUID linking は次回の LIFF アクセス時にリトライされるため、機能上の問題はない。
ただし、初回 LIFF 画面で「リンク完了」が表示されない点はユーザー体験に影響する。
**改善案**: `/api/liff/link` 側でも friend 未発見時に仮レコードを作成する（tracking params なし版）か、
LIFF 側で 404 時に「友だち追加後に再度お試しください」のガイダンスを表示する。
→ 本設計のスコープ外とし、後続タスクで対応する。

**仮レコードの影響範囲**:
仮レコード（`is_following=0`）は以下の既存 API にそのまま含まれてしまう（`is_following` フィルタなし）:
- `/api/friends` 一覧
- `/api/friends/count`（ダッシュボードの「総友だち数」カード）
- `/api/analytics/ref-summary`（`COUNT(DISTINCT rt.friend_id)` と `COUNT(*) FROM friends`）
- `/api/analytics/ref/:refCode`（詳細 API）
- Web UI の流入経路分析ページ（`affiliates/page.tsx` の「総友だち数」「友だち数」表示）

**対応**: 以下の API/クエリに `WHERE is_following = 1`（または `AND f.is_following = 1`）を追加する:
- `getFriends()` — `packages/db/src/friends.ts`
- `getFriendCount()` — `packages/db/src/friends.ts`
- `/api/analytics/ref-summary` の `totalFriends`/`friendsWithRef` クエリ — `apps/worker/src/routes/liff.ts:381-406`
- `/api/analytics/ref/:refCode` の `f.ref_code = ?` クエリ — `apps/worker/src/routes/liff.ts:449-467`

これは仮レコード以外にも unfollow 済みユーザーを除外する効果があり、既存の指標改善にもなる。

**追加影響**: 上記に加え、以下の箇所もデフォルトで `is_following` フィルタがないため影響を受ける:
- `segment-query.ts` の `buildSegmentQuery()` — `ref_code`/`metadata`/tag ベースのセグメント抽出。
  仮レコードに自動タグが付与されるため、non-follower がセグメント配信に混入するリスクがある
- `broadcast.ts` の `getFriendsByTag()` — タグベースの配信対象取得
- `/api/analytics/ref-summary` の route 別 `friend_count`（`COUNT(DISTINCT rt.friend_id)`）— `ref_tracking` 経由のため `is_following` フィルタがない
- `/api/friends?tagId=...` のタグフィルタ付き一覧 — `getFriendsByTag()` 経由で仮レコードを含む
- その他 `FROM friends` を直接参照するクエリ全般

**対応方針**: 個別の API/クエリを一つずつ修正するのではなく、
**`getFriends()`/`getFriendCount()` および `buildSegmentQuery()` にデフォルトで `f.is_following = 1` 条件を追加する**
（`is_following` ルールを明示的に含むセグメント条件は除く）。
また、`apps/worker/src/routes/friends.ts` の `tagId` 付き total 件数クエリ（個別 `COUNT(*)` SQL）にも
`f.is_following = 1` を追加する（一覧本体と total の整合性を保つため）。
これにより、仮レコードと unfollow 済みユーザーが配信・集計から一括で除外される。

**→ 実装タスクに追加（タスク3 の一部として対応）。**

**ファネル集計との整合**: 仮レコードは `ref_tracking` には記録されるが、
ファネル集計（拡張E）では `friends.is_following = 1`（実フォロー済み）のみをカウントする。
友だち追加日は **`ref_tracking.created_at`**（フォロー日ではなく流入記録日）を使用する。
`friends.updated_at` は user link、metadata 更新、unfollow でも更新されるため
コホート日付としては使用しない（後述の拡張 E で定義）。

**工数**: 半日（/auth/line のパラメータ転送 + LIFF側 + Worker側の修正 + 動作確認）

### 拡張 B: LIFF リダイレクト時に friend_id を付与（main.ts 小修正）

`apps/liff/src/main.ts` の `linkAndAddFlow()` 内、リダイレクト処理を修正:

```typescript
// 現在のコード (main.ts:211-216)
if (redirectUrl) {
  await Promise.race([linkPromise, new Promise((r) => setTimeout(r, 500))]);
  window.location.href = redirectUrl;
  return;
}

// 変更後: friend_id をリダイレクトURLに付与 + LP訪問記録
if (redirectUrl) {
  // UUID linking を最大500msで待つ（既存と同じ）
  await Promise.race([linkPromise, new Promise((r) => setTimeout(r, 500))]);

  // redirect は https:// の絶対URL必須。相対URL、javascript:、data: 等は拒否する
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(redirectUrl);
  } catch {
    // 不正なURL — パースできない場合はリダイレクトせず完了画面を表示
    console.warn('Invalid redirect URL:', redirectUrl);
    return;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    // javascript:, data: 等の危険なスキームを拒否
    console.warn('Rejected non-http(s) redirect:', parsedUrl.protocol);
    return;
  }
  const url = parsedUrl;
  let friendId: string | null = null;

  // friend_id 取得も timeout 付き（UX を劣化させない）
  try {
    const profileRes = await Promise.race([
      apiCall('/api/liff/profile', {
        method: 'POST',
        body: JSON.stringify({ lineUserId: profile.userId }),
      }),
      new Promise<Response>((_, reject) => setTimeout(() => reject(new Error('timeout')), 800)),
    ]);
    if (profileRes.ok) {
      const data = await profileRes.json();
      friendId = data?.data?.id ?? null;
      if (friendId) {
        url.searchParams.set('fid', friendId);
      }
    }
  } catch { /* timeout or error — redirect without fid */ }

  // LP訪問を記録 (リダイレクト直前のため sendBeacon を使用)
  // 通常の fetch fire-and-forget はブラウザ遷移でリクエストが中断される可能性が高い。
  // navigator.sendBeacon はページ遷移後もリクエスト送信を保証する。
  if (friendId) {
    const trackPayload = JSON.stringify({
      conversionPointId: LP_VISIT_POINT_ID,
      friendId: friendId,
    });
    if (navigator.sendBeacon) {
      navigator.sendBeacon(
        `${API_URL}/api/conversions/public-track`,
        new Blob([trackPayload], { type: 'application/json' }),
      );
    } else {
      // fallback: keepalive を有効にして遷移後も送信を継続
      fetch(`${API_URL}/api/conversions/public-track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: trackPayload,
        keepalive: true,
      }).catch(() => {});
    }
  }

  window.location.href = url.toString();
  return;
}
```

**注意**:
- `/api/liff/profile` の取得に 800ms の timeout を設けることで、API 遅延時でもリダイレクトが止まらないようにする。取得できなかった場合は `fid` なしでリダイレクトする。
- redirect フローは友だち状態（`isFollowing`）を確認せずに LP へ遷移する設計。
  これは意図的な判断: LIFF redirect は Lステップ配信テンプレートからのみ使われるため、
  すでに友だち追加済みのユーザーしかこのフローに到達しない。

**⚠️ redirect URL バリデーションの共通化**: 上記のスキーム検証（`https:`/`http:` のみ許可）は
LIFF の正常系だけでなく、以下の全経路に適用する必要がある:
1. **LIFF エラーパス**: `main.ts` の `catch` ブロック内で `redirectUrl` にフォールバックする箇所
2. **PC フォールバック（`/auth/callback`）**: Worker 側の `c.redirect(redirect)` 呼び出し（`liff.ts:259`）
3. **`/api/links/wrap`**: `redirect` パラメータを受け取る箇所

**実装方針**: `validateRedirectUrl(url: string, allowedHosts: string[]): string | null` ヘルパー関数を共通化する。
LIFF 側（`main.ts`）と Worker 側（`liff.ts`）のそれぞれに配置し、以下を検証する:
1. `http(s)` スキームであること（`javascript:`, `data:` 等を拒否）
2. **ホスト名が許可リスト（allowlist）に含まれること**（open redirect 防止）

```typescript
const ALLOWED_REDIRECT_HOSTS = ['magical-pass.jp', 'www.magical-pass.jp'];

function validateRedirectUrl(url: string, allowedHosts: string[]): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!allowedHosts.includes(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
```

Worker 側では `ALLOWED_REDIRECT_HOSTS` を環境変数（カンマ区切り）で管理し、
LP ドメインの追加時に Worker の再デプロイなしで対応可能にする。
`null` の場合はリダイレクトをスキップし、LIFF では完了画面を表示、Worker では 400 を返す。
  LIFF URL が外部共有される可能性を考慮し、`/api/liff/profile` の `isFollowing` が `false` の場合は
  `fid` を付与せず、`lp_visit` も記録しないガード条件を入れることを推奨する:
  ```typescript
  // data は profileRes.json() の結果（上のコードで取得済み）
  const isFollowing = data?.data?.isFollowing ?? false;
  if (friendId && isFollowing) {
    url.searchParams.set('fid', friendId);
    // sendBeacon で lp_visit 記録
  }
  // isFollowing=false の場合は fid なし・記録なしでリダイレクト
  ```

### 拡張 C: LP訪問の conversion_event 記録 + 公開 CV エンドポイント

リダイレクト前に LP 訪問を `conversion_events` に記録する。
事前に `conversion_points` に「LP訪問」ポイントを登録しておく:

```bash
curl -X POST /api/conversions/points \
  -H "Authorization: Bearer $API_KEY" \
  -d '{"name": "LP訪問", "eventType": "lp_visit"}'
# → { "id": "cp_lp_visit_xxx" }
```

**⚠️ 認証の課題**: 既存の `POST /api/conversions/track` は `authMiddleware` で保護されており、
API_KEY なしではアクセスできない（`middleware/auth.ts` の公開除外リストに含まれていない）。

LIFF 内からの LP 訪問記録と LP フォーム送信後のトライアル申込み記録は、
いずれもブラウザ（フロントエンド）から送信されるため、API_KEY を露出できない。

**対応**: 公開用の CV 記録エンドポイントを新設する:

```
POST /api/conversions/public-track
```

- `authMiddleware` の公開除外リストに追加（`/api/liff/` と同様）
- リクエストボディ: `{ conversionPointId, friendId }`
- `friendId` の実在性を DB で検証し、存在しない場合は 404 を返す（不正リクエスト防止）
- **サーバー側で `conversion_points.event_type` のホワイトリスト検証を行う**:
  指定された `conversionPointId` の `event_type` が `lp_visit` であることを確認し、
  それ以外（`trial_signup`, `contract` 等）の場合は 403 を返す。
  これにより、クライアントが高信頼イベントを未認証で記録することを防ぐ。
- rate limit を検討（Cloudflare WAF or Workers KV カウンター）

LP 訪問記録は拡張 B のコード内で `friendId` 取得後に fire-and-forget で実行する（拡張 B のコード参照）。

**⚠️ セキュリティ上の注意**: `public-track` は認証なしで叩けるため、CV 捏造のリスクがある。
公開エンドポイントは **低信頼イベント（lp_visit）のみ** に限定する。

高信頼イベント（`trial_signup`, `contract`）は以下のいずれかの方法で記録する:

#### 方式 A: LP サーバーサイドから認証付き API + 署名トークンで呼ぶ（推奨）
LP のフォーム送信を LP サーバーが受け取り、サーバーサイドから既存の `POST /api/conversions/track` を API_KEY 付きで呼ぶ。
API_KEY はサーバー環境変数に保持し、ブラウザに露出しない。

**⚠️ `fid` 改ざん対策**: LP の hidden フィールドに `fid` を平文で持つだけでは、ブラウザの DevTools で
他人の `friendId` に書き換えてフォーム送信することで、他人の `trial_signup`/`contract` を記録できてしまう。

**対応**: `fid` の真正性を LP サーバー側で保証する。cvtoken のような LIFF→LP 間のワンタイムトークンではなく、
**LP サーバーが独自に `fid` の正当性を検証する方式**を採用する。

**理由**: 現行の LIFF リダイレクトはブラウザ側の直接遷移（`window.location.href = url`）であり、
Worker を経由しないため、トークン生成のための API 呼び出しが追加で必要になる。
また、`trial_signup`（LP 訪問直後）と `contract`（数日〜数週間後）で同じトークンを使い回すと
有効期限の設計が困難になる。

**方式 A-1: LP サーバーが `fid` を直接検証する（推奨・シンプル）**

LP サーバーがフォーム送信を受け取った時点で、`fid` の実在性を LINE Harness API で検証する:

```typescript
// LP サーバー側（例: Next.js Server Action / API Route）

// Step 1: fid の実在性を検証（LINE Harness の既存 API を利用）
const verifyRes = await fetch(
  `https://harness.magitaku.workers.dev/api/friends/${req.body.fid}`,
  { headers: { 'Authorization': `Bearer ${process.env.LINE_HARNESS_API_KEY}` } },
);
if (!verifyRes.ok) {
  return res.status(400).json({ error: 'Invalid friend ID' });
}

// Step 2: 検証済み fid で CV を記録
await fetch('https://harness.magitaku.workers.dev/api/conversions/track', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${process.env.LINE_HARNESS_API_KEY}`,
  },
  body: JSON.stringify({
    conversionPointId: TRIAL_SIGNUP_POINT_ID,
    friendId: req.body.fid,
  }),
});
```

**これで十分な理由**: LP サーバーは API_KEY を持っており、サーバーサイドから `/api/friends/:id` で
`fid` の実在性を検証する。ブラウザ側で `fid` を改ざんしても、存在しない UUID を送れば 404 になる。
UUIDv4 は 2^122 のエントロピーがあるため、他人の `fid` を推測することは現実的に不可能。
**→ `fid` の実在性検証 + API_KEY 認証で、高信頼イベントの真正性は十分に担保される。**

**`contract` の遅延記録**: `trial_signup` と `contract` は別のタイミングで発生する。
LP サーバーは `trial_signup` 記録時に `fid` を自身の DB/セッションに保存しておき、
後日 `contract` が確定した時点で保存済みの `fid` を使って再度 `/api/conversions/track` を呼ぶ。
LP サーバーが `fid` を保持する方法は LP 側の実装に委ねる（DB、Cookie、CRM 連携等）。

**方式 A-2: HMAC 署名トークン（LP にサーバーサイド DB がない場合の代替）**

LP サーバーに DB がなく `fid` を保持できない場合、LIFF リダイレクト時に Worker 側で
HMAC 署名付きトークンを発行し、LP の hidden フィールドに渡す方式も検討可能。
ただし、トークン発行のために **新規 Worker endpoint**（`GET /api/liff/cv-token?fid=xxx`）が必要になり、
LIFF 側から追加の API 呼び出しが発生するため、方式 A-1 を優先する。

**CV_TOKEN_SECRET** が必要な場合は Worker の環境変数に追加する（`wrangler secret put CV_TOKEN_SECRET`）。

**→ LP にサーバーサイドがある場合は方式 A を必須とする。**

### 拡張 D: Webhook転送の署名検証対応（条件付き）

Lステップが `X-Line-Signature` を含めて転送する場合 → 既存 `/webhook` がそのまま使える。
含めない場合 → 署名検証をスキップする受信エンドポイントを追加する:

```
POST /webhook/forward
```

代わりに、Lステップ側で設定する共有シークレットで HMAC 検証する。

**⚠️ authMiddleware の対応が必要**: 現在の `authMiddleware` は `path === '/webhook'` のみ
公開除外しており、`/webhook/forward` は除外されていない。そのため:
- `authMiddleware` の除外条件に `path === '/webhook/forward'` を追加する
- または `path.startsWith('/webhook')` に変更する（ただし他の `/webhook*` パスへの影響を確認）

共有シークレットの検証は `/webhook/forward` のルートハンドラ内で行い、
authMiddleware より後段で処理する。

### 拡張 E: ファネルレポート API（新規1本のみ）

```
GET /api/analytics/funnel?from=2026-03-01&to=2026-03-31
```

既存テーブルを横断するクエリ:
- `ref_tracking` → 友だち追加数（ref_code別）
- `conversion_events` JOIN `conversion_points` (event_type='lp_visit') → LP訪問数
- `conversion_events` JOIN `conversion_points` (event_type='trial_signup') → トライアル申込み数
- `conversion_events` JOIN `conversion_points` (event_type='contract') → 契約数

**注意**: `event_type` は `conversion_points` テーブル側のカラムであり、`conversion_events` には存在しない。
集計クエリでは `conversion_events JOIN conversion_points ON ce.conversion_point_id = cp.id` が必要。

**重複防止方針**: 同一 friend が LP を複数回訪問したり、フォームを再送信する可能性がある。
ファネル集計では `COUNT(DISTINCT ce.friend_id)` でユニークユーザー数を計測する。
これにより、再訪問・再送信による KPI の歪みを防ぐ。

**帰属ルール**: ファネル集計で「どの ref_code にその friend を帰属させるか」は
`friends.ref_code`（ファーストタッチ）を正とする。`ref_tracking` は複数行入り得る
（同一 friend が異なる ref_code で再流入）ため、`ref_tracking` ベースの集計では
ref_code 間で二重計上が発生する。

集計クエリは **`entry_routes` → `friends`（`friends.ref_code` = ファーストタッチ）** を主軸にする。
`ref_tracking` は期間判定のためだけにサブクエリで使用する。

**なぜ `ref_tracking` を直接 JOIN しないか**: `recordRefTracking()` は流入のたびに行を追加するため、
再流入した同一ユーザーが複数の `ref_code` / 複数月に重複計上される。
`friends.ref_code` は初回流入時にのみセットされる（`WHERE ref_code IS NULL`）ため、
ファーストタッチの帰属先として一意性が保証される。

**`friendAdds` の定義**: 「期間内に流入記録（`ref_tracking.created_at`）があり、
かつ現在フォロー中（`is_following=1`）の友だち数」を指す。
この定義では、3月流入→4月フォローのユーザーがフォロー後に3月の `friendAdds` に加算されるため、
月次KPIが後追いで変動する。これは仕様上許容する（最終的な帰属精度を優先）。
**将来的に厳密な友だち追加日が必要になった場合**: `friends` テーブルに `followed_at` カラム
（Webhook の `follow` イベント受信時にセット、`upsertFriend()` 内で更新）を追加し、
`friend_adds` の条件を `followed_at` ベースに切り替える。現時点ではスキーマ変更を最小化するため見送る。

```sql
-- first_touch: 各ユーザーの最初の ref_tracking を特定するサブクエリ
-- ref_code をまたいだグローバルなファーストタッチ日時を取得する
WITH first_touch AS (
  SELECT
    rt.friend_id,
    MIN(rt.created_at) AS first_tracked_at
  FROM ref_tracking rt
  GROUP BY rt.friend_id
),
-- cohort: 期間内にファーストタッチした友だち（ref_code 別）
-- friends JOIN を分離し、is_following は friendAdds のみに適用する
cohort AS (
  SELECT f.id AS friend_id, f.ref_code, f.is_following
  FROM friends f
  INNER JOIN first_touch ft ON ft.friend_id = f.id
  WHERE ft.first_tracked_at >= ?  -- from: JST 境界（例: '2026-03-01T00:00:00.000+09:00'）
    AND ft.first_tracked_at < ?   -- to: JST 境界（例: '2026-04-01T00:00:00.000+09:00'）
)
SELECT
  er.ref_code,
  er.name,
  -- friendAdds: 現在フォロー中のユーザーのみ（unfollow 済みは除外）
  COUNT(DISTINCT CASE WHEN c.is_following = 1 THEN c.friend_id END) as friend_adds,
  -- CV 指標: unfollow 済みでも記録済み CV は保持する（is_following に依存しない）
  COUNT(DISTINCT CASE WHEN cp.event_type = 'lp_visit' THEN ce.friend_id END) as lp_visits,
  COUNT(DISTINCT CASE WHEN cp.event_type = 'trial_signup' THEN ce.friend_id END) as trial_signups,
  COUNT(DISTINCT CASE WHEN cp.event_type = 'contract' THEN ce.friend_id END) as contracts
FROM entry_routes er
LEFT JOIN cohort c ON c.ref_code = er.ref_code
LEFT JOIN conversion_events ce ON ce.friend_id = c.friend_id
LEFT JOIN conversion_points cp ON ce.conversion_point_id = cp.id
WHERE er.is_active = 1 OR er.ref_code IN (SELECT DISTINCT ref_code FROM friends WHERE ref_code IS NOT NULL)
GROUP BY er.ref_code, er.name
```

**⚠️ `from`/`to` 省略時**: API パラメータで `from`/`to` が指定されない場合、`cohort` CTE の
`WHERE` 句を省略して全期間対象にする。実装では SQL を動的に組み立てる:
```typescript
const dateFilter = from && to
  ? 'AND ft.first_tracked_at >= ? AND ft.first_tracked_at < ?'
  : '';
const bindings = from && to ? [fromJst, toJst] : [];
```

**設計判断**:
1. **CTE `first_touch`**: `ref_code` を跨いだグローバルな `MIN(created_at)` で各ユーザーの初回流入日を特定。
2. **CTE `cohort`**: 期間フィルタを `cohort` で一元管理。`is_following` は `friend_adds` の CASE 式内でのみ参照する。
   これにより **unfollow 済みユーザーの CV（lp_visit/trial_signup/contract）は集計から消えない**。
3. **`WHERE` の `is_active` 条件緩和**: `er.is_active = 1` のみだと非アクティブ化した route の過去データが消える。
   `friends.ref_code` に紐づくデータがある route は非アクティブでも集計に含める。

**注**: D1（SQLite）ではサブクエリ/CTE のパフォーマンスが問題になる規模ではないが、
将来的にデータ量が増えた場合は `ref_tracking` にインデックス `(friend_id, created_at)` の追加を検討。

**`from`/`to` の定義と日付境界**:
- `from`/`to` は **半開区間** `[from, to)` で処理する。API パラメータの日付文字列は
  サーバー側で JST 境界に変換する（例: `from=2026-03-01` → `>= '2026-03-01T00:00:00.000+09:00'`、
  `to=2026-03-31` → `< '2026-04-01T00:00:00.000+09:00'`）。
  `BETWEEN` は使用しない（時刻付き文字列の比較で当日が除外されるため）。
- **⚠️ タイムスタンプ形式の混在に注意**: 既存の DB には `datetime('now')` 形式（`YYYY-MM-DD HH:MM:SS`）と
  `jstNow()` の `YYYY-MM-DDTHH:mm:ss.sss+09:00` が混在し得る（migration 001/003 は `datetime('now')` を使用、
  schema.sql は `strftime` + `+9 hours` を使用）。TEXT 文字列比較だけでは境界判定が壊れる可能性がある。
  **対応**: `ref_tracking` のデータは全て `jstNow()` 経由で作成されるため（`recordRefTracking` 関数）、
  `ref_tracking.created_at` に限っては形式が統一されている。ファネル API ではこの列のみを
  日付フィルタに使用し、`friends.created_at`/`updated_at` での日付フィルタは行わない。

**コホートの意味**: 「3月に流入記録された友だち」が、その後いつ LP 訪問・申込みしたかを追跡する。
仮レコード（`is_following=0`）は `ref_tracking` には記録されるが、
`friend_adds` は `f.is_following = 1` でフィルタするため、未フォローのままの仮レコードはカウントされない。
なお、`friendAdds` は後追いで変動し得る（前述の定義参照）。月次レポートでスナップショットが必要な場合は
月初にバッチで確定値を記録する運用を別途検討する。

```json
{
  "funnel": [
    {
      "refCode": "ig_reel_ad_spring",
      "name": "IG広告 春キャンペーン",
      "friendAdds": 120,
      "lpVisits": 62,
      "trialSignups": 18,
      "contracts": 8,
      "lpVisitRate": 0.517,
      "trialRate": 0.150,
      "contractRate": 0.067
    }
  ]
}
```

### 拡張 F: ファネルダッシュボード（新規ページ）

`apps/web/src/app/funnel/page.tsx` — 管理画面に新規ページを追加。
拡張 E の API を呼び出し、チャネル×クリエイティブ別のファネルテーブルを表示する。

## 6. D1スキーマ追加

**新規テーブルは不要。** 既存テーブルで全データを記録できる。

**⚠️ schema.sql の整合性**: 現在の `packages/db/schema.sql`（`pnpm db:migrate` で使用）には
`entry_routes`、`ref_tracking`、`friends.ref_code`、`friends.metadata` が含まれていない。
これらは migration 003/004 でのみ定義されている。新規環境・ローカル検証で本設計の前提が成立するよう、
**対応方針（新規環境・既存環境の両方をカバー）**:
1. **新規環境向け**: `schema.sql` に `entry_routes`/`ref_tracking` テーブル定義（`CREATE TABLE IF NOT EXISTS`）と
   `friends.ref_code`/`friends.metadata` カラムを含めた完全なテーブル定義をマージする。
   `pnpm db:migrate` 一発で全テーブル・全カラムが揃う状態にする。
2. **既存環境向け**: `CREATE TABLE IF NOT EXISTS` はテーブルが存在すればスキップされるが、
   **既存テーブルへのカラム追加（`ALTER TABLE friends ADD COLUMN ref_code`/`metadata`）は
   `schema.sql` 内の `CREATE TABLE` では適用されない**。
   既存環境では引き続き migration 003/004 を個別に実行する必要がある。
   `README` またはデプロイ手順書に「既存環境は `wrangler d1 execute --file=packages/db/migrations/003_entry_routes.sql`
   および `004_friend_metadata.sql` を先に実行すること」を明記する。
→ 実装タスク 0a の前提作業として対応。

| データ | 保存先（既存） |
|---|---|
| 流入チャネル・クリエイティブ | `friends.ref_code` + `ref_tracking.ref_code` + `entry_routes.name` |
| 広告パラメータ (gclid, fbclid, utm_*) | `friends.metadata` (JSON) |
| LP訪問 | `conversion_events` (eventType=lp_visit) |
| トライアル申込み | `conversion_events` (eventType=trial_signup) |
| 契約 | `conversion_events` (eventType=contract) |

事前に `conversion_points` に登録するもの:
```sql
-- API経由で登録（手動 or 初期化スクリプト）
-- POST /api/conversions/points
-- { "name": "LP訪問", "eventType": "lp_visit" }
-- { "name": "トライアル申込み", "eventType": "trial_signup", "value": 0 }
-- { "name": "契約", "eventType": "contract", "value": 契約金額 }
```

**ID の配布手順**: 各 conversion_point の生成された UUID を以下に設定する:
- `LP_VISIT_POINT_ID` → LIFF アプリの環境変数（`VITE_LP_VISIT_POINT_ID`）に設定
- `TRIAL_SIGNUP_POINT_ID` → LP サーバーの環境変数に設定
- `CONTRACT_POINT_ID` → LP サーバーまたは管理画面の環境変数に設定

conversion_points は頻繁に変わらないため、環境変数での管理が最もシンプル。
初回セットアップ時に API で作成し、返された ID を各環境に設定する。

事前に `entry_routes` に登録するもの:
```sql
-- API経由で登録
-- { "refCode": "ig_reel_ad_spring", "name": "IG広告 春キャンペーン", "tagId": "タグID" }
-- { "refCode": "ig_organic_spring_tips", "name": "IGオーガニック 春Tips" }
-- { "refCode": "line_ad_spring_2026", "name": "LINE広告 春キャンペーン" }
```

**⚠️ `ref_code` の不変ルール**: `friends.ref_code` と `ref_tracking.ref_code` は文字列で紐づいているため、
`entry_routes` の `ref_code` を変更すると過去データとの紐付けが切れる。以下のルールを適用する:
- **`ref_code` は作成後に変更不可**（CRUD API の update で `refCode` フィールドの更新を禁止する）
- **削除は soft delete**（`is_active = 0`）のみ。hard delete は禁止する
  （既存の `deleteEntryRoute()` が hard delete の場合、soft delete に変更する）
- ファネル集計 SQL は `is_active = 0` の route も `friends.ref_code` に紐づくデータがあれば含める（拡張 E の SQL 参照）
- 運用で ref_code を変えたい場合は、新しい ref_code で別の entry_route を作成する

## 7. 各チャネルのURL設定

全チャネル共通で既存の `/auth/line` を使う。LIFF ID の管理は不要。

**IG リール広告（Meta広告マネージャー）:**
```
https://harness.magitaku.workers.dev/auth/line
  ?ref=ig_reel_ad_spring
  &utm_source=instagram
  &utm_medium=paid
  &utm_campaign={{campaign.name}}
  &utm_content={{ad.name}}
  &fbclid={{fbclid}}
```

**IG オーガニック（投稿ごとに ref を変える）:**
```
https://harness.magitaku.workers.dev/auth/line?ref=ig_organic_spring_tips
```

**LINE広告:**
```
https://harness.magitaku.workers.dev/auth/line
  ?ref=line_ad_spring_2026
  &utm_source=line
  &utm_medium=paid
  &utm_campaign=spring_2026
```

**Lステップ配信テンプレート内のLPリンク（固定）:**
```
https://liff.line.me/{LIFF_ID}?redirect=https://www.magitaku.com/trial
```

## 8. トレースできるようになるデータ

### 個人レベル
友だちAさんの全ジャーニーが1本で見える:
```
2026/3/15 /auth/line?ref=ig_reel_ad_spring → 友だち追加
           → ref_tracking: ref_code=ig_reel_ad_spring, friend_id=abc
           → friends.metadata: {"fbclid":"xxx","utm_campaign":"spring"}
           → friend_tags: "IG広告" タグ自動付与
2026/3/17 ステップ配信1（Lステップから配信）
2026/3/20 LIFF ?redirect=LP → conversion_event(lp_visit) → LP遷移
2026/3/20 LP フォーム送信 → conversion_event(trial_signup)
2026/4/1  → conversion_event(contract)
```

### 集計レベル
ref_code 別のファネル（GET /api/analytics/funnel）:
```
                              友だち追加 → LP訪問 → トライアル → 契約
ig_reel_ad_spring                120      62 (52%)   18 (15%)   8 (6.7%)
ig_reel_ad_testimonial            80      35 (44%)    9 (11%)   4 (5.0%)
ig_organic_spring_tips            45      15 (33%)    3  (7%)   1 (2.2%)
line_ad_spring_2026              200      95 (48%)   25 (13%)  12 (6.0%)
```

## 9. 実装タスク

| # | タスク | 変更対象 | 工数目安 | 種別 |
|---|--------|---------|---------|------|
| 0a | **`schema.sql` に migration 003/004 の定義をマージ**（`entry_routes`/`ref_tracking`/`friends.ref_code`/`friends.metadata`）。新規環境で `pnpm db:migrate` だけで全テーブルが揃うようにする | packages/db/schema.sql | 1時間 | **スキーマ修正** |
| 0b | **entry_routes CRUD API を Worker に追加**（DB層の `createEntryRoute` 等は存在するが HTTP route が未公開）。**`ref_code` の更新禁止 + soft delete（`is_active=0`）** を実装する | apps/worker | 2時間 | **新規API** |
| 1 | entry_routes に ref_code を登録（タスク0b の API を使用） | LINE Harness API | 30分 | 設定 |
| 2 | conversion_points を登録 (lp_visit, trial_signup, contract) | LINE Harness API | 15分 | 設定 |
| 3 | **LIFF モバイル導線でのパラメータ保存 (実装A: コア)** — `/auth/line` の UTM 転送追加 + main.ts + 新 endpoint `POST /api/liff/link-with-tracking`（未フォロー時の仮登録含む）+ **`is_following=1` フィルタの共通化**（`getFriends`/`getFriendCount`/`buildSegmentQuery`/analytics 系クエリ） | apps/worker + apps/liff + packages/db | **半日** | **コード修正** |
| 4 | **公開用 CV 記録エンドポイント追加 (拡張C)** — `POST /api/conversions/public-track`（lp_visit のみ。trial_signup/contract は認証付き API を使用。**ホワイトリスト検証で lp_visit 以外は 403**） | apps/worker | 2時間 | **新規API** |
| 5 | LIFF リダイレクト時に friend_id 付与 + LP訪問記録 (拡張B+C) — `sendBeacon`/`keepalive` で送信。**redirect URL の絶対URL バリデーション追加** | apps/liff/src/main.ts | 2時間 | コード修正 |
| 6 | ~~Webhook転送の署名検証対応~~ | — | — | **削除**（Webhook 転送は不使用） |
| 7 | ファネルレポート API (拡張E) — CTE `first_touch` ベースのコホート集計 + `conversion_points` JOIN + `COUNT(DISTINCT friend_id)`。**非アクティブ route もデータがあれば含める** | apps/worker | 半日 | 新規API |
| 8 | ファネルダッシュボード (拡張F) | apps/web | 1日 | 新規ページ |
| 9a | LP 修正（service-page-magitaku）— CTA リンクに `?fid=xxx` を引き継ぎ。API 呼び出しなし | Vercel (LP) | 1時間 | コード修正 |
| 9b | 決済フォーム修正（magitaku/apps/order）— `/apply-trial` で fid 受け取り → Stripe metadata に保存 → `handleTrialSignup()` 内で認証付き `POST /api/conversions/track` で trial_signup/contract を記録 | Cloud Run (決済) | 半日 | コード修正 |
| 10 | ~~Lステップ Webhook転送の有効化~~ | — | — | **削除**（Webhook 転送は不使用） |
| 11 | Lステップ配信テンプレートのLPリンク差し替え | Lステップ（スタッフに依頼） | 30分 | 設定 |
| 12 | 広告リンク先URLの変更 | Meta / LINE 広告マネージャー | 1時間 | 設定 |
| 13 | IG投稿運用ルール策定（ref命名規則） | ドキュメント | 30分 | ドキュメント |

**合計: 約4日**

※ 新規テーブル 0、新規API 3本（entry_routes CRUD、public-track、funnel）、新規LIFFアプリ 0。
※ `schema.sql` のマージ（タスク0a）と `ref_code` 不変ルール（タスク0b）が追加。
※ Webhook 転送は不使用。友だち状態は LIFF の `friendFlag` でオンデマンド検知。
※ 決済フォーム（Cloud Run: magitaku/apps/order）が trial_signup/contract の CV 記録を担当。

## 10. テスト計画

### 10.1 集客フロー（/auth/line）

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | モバイル: `/auth/line?ref=test&fbclid=abc` → LIFF → 友だち追加 | `ref_tracking` に記録、`friends.ref_code` = "test"、`friends.metadata` に fbclid が保存される |
| 2 | デスクトップ: `/auth/line?ref=test&gclid=xyz&utm_source=google` → OAuth callback | 同上（既存パス） |
| 3 | `entry_routes` に登録済み ref_code でアクセス | 自動タグ付与される |
| 4 | `entry_routes` に未登録の ref_code でアクセス | タグ付与されないが、ref_tracking には記録される |
| 5 | ref パラメータなしでアクセス | 友だち追加は正常、ref_tracking は記録されない |

### 10.2 LP遷移ブリッジ（LIFF redirect）

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | LIFF `?redirect=LP` → `/api/liff/profile` 正常 | LP URL に `?fid=xxx` が付与、`conversion_events` に lp_visit 記録 |
| 2 | `/api/liff/profile` が 404（未登録ユーザー） | fid なしでリダイレクト、LP訪問記録はスキップ |
| 3 | `/api/liff/profile` が 800ms 以上タイムアウト | fid なしでリダイレクト（UX 劣化なし） |
| 4 | 同一ユーザーの LP 再訪問 | `conversion_events` に重複レコードが作成されるが、ファネル集計は `COUNT(DISTINCT friend_id)` で正しい |
| 5 | **`?redirect=javascript:alert(1)` でアクセス** | **リダイレクトされず、完了画面が表示される（非http(s)スキーム拒否）** |
| 6 | **`?redirect=相対パス` でアクセス** | **`new URL()` 失敗によりリダイレクトされない** |

### 10.3 CV 記録（公開エンドポイント + cvtoken）

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | `POST /api/conversions/public-track` — 正常な friendId + conversionPointId (lp_visit) | 201 Created |
| 2 | 存在しない friendId | 404 (不正リクエスト防止) |
| 3 | 存在しない conversionPointId | 400 |
| 4 | **`public-track` で `trial_signup` の conversionPointId を指定** | **403 Forbidden（ホワイトリスト検証）** |
| 5 | **`public-track` で `contract` の conversionPointId を指定** | **403 Forbidden** |
| 6 | LP フォーム送信 → LP サーバーが `GET /api/friends/:fid` で実在性検証 → 認証付き `POST /api/conversions/track` で trial_signup 記録 | `conversion_events` に正しく記録 |
| 7 | **LP フォーム送信 → `fid` を存在しない UUID に改ざん** | **LP サーバーの `GET /api/friends/:fid` が 404 → フォーム送信拒否** |
| 8 | **LP フォーム送信 → `fid` なし** | **LP サーバーが CV 記録をスキップ（fid が hidden フィールドにない場合）** |

### 10.4 Webhook 転送

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | Lステップ転送 — `X-Line-Signature` あり | 既存 `/webhook` で正常受信 |
| 2 | Lステップ転送 — `X-Line-Signature` なし | 署名検証失敗。`/webhook/forward` で受信（拡張D） |
| 3 | 転送イベントのフォーマットが LINE 生 Webhook と異なる場合 | パースエラーの検出・ログ記録 |

### 10.5 仮レコードのライフサイクル

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | **モバイル初回流入（tracking params あり）→ 仮レコード作成** | `is_following=0` で friends に INSERT、`ref_tracking`/`ref_code`/`metadata` が保存される |
| 2 | **仮レコード作成後 → follow Webhook 到着** | 同一 `line_user_id` の既存レコードが `is_following=1` に更新され、`ref_code`/`metadata` が保持されたまま昇格する |
| 3 | **仮レコードがセグメント配信に含まれないこと** | `buildSegmentQuery()` のデフォルト条件で `is_following=1` フィルタが適用される |
| 4 | **`/api/friends` 一覧・`/api/friends/count` に仮レコードが含まれないこと** | `is_following=1` フィルタで除外される |

### 10.6 UTM パラメータ全転送

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | **`/auth/line?ref=x&utm_source=a&utm_medium=b&utm_campaign=c&utm_content=d&utm_term=e` → モバイル** | LIFF URL に全5種の UTM パラメータが転送される |
| 2 | **上記 → LIFF → `/api/liff/link-with-tracking`** | `friends.metadata` に全 UTM パラメータが保存される |
| 3 | **同上 → デスクトップ `/auth/callback`** | `friends.metadata` に `utm_content`/`utm_term` も保存される（既存パスの拡張確認） |

### 10.7 ファネル集計

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | `GET /api/analytics/funnel?from=...&to=...` — データあり | ref_code 別にファネル数値が正しい |
| 2 | 同一ユーザーが LP を複数回訪問 | `lpVisits` が重複カウントされない（DISTINCT） |
| 3 | 期間指定なし | 全期間の集計が返る |
| 4 | データなしの ref_code（entry_routes に登録済みだが友だち 0 人） | friendAdds=0 で結果に含まれる（entry_routes を左軸にしているため） |
| 5 | **同一ユーザーが異なる ref_code で再流入** | ファーストタッチの ref_code にのみ帰属し、二重計上されない |
| 6 | **entry_route を `is_active=0` に変更後** | 過去の友だちデータがある場合は集計結果に含まれる |
| 7 | **友だち追加→LP訪問→トライアル→unfollow 後にファネル集計** | `friendAdds` は 0 に減少するが、`lpVisits`/`trialSignups` は保持される（CV は unfollow で消えない） |

### 10.8 ブラウザ差異

| # | テストケース | 検証内容 |
|---|-------------|----------|
| 1 | LINE 内ブラウザでの LIFF 動作 | liff.isInClient()=true、正常動作 |
| 2 | 外部モバイルブラウザ（Safari/Chrome）からの `/auth/line` | LINE アプリ起動 → LIFF |
| 3 | PC ブラウザからの `/auth/line` | OAuth callback フロー |

## 11. 注意事項

- `/auth/line` は外部ブラウザからのアクセスに対応済（モバイル→LINEアプリ起動、PC→LINE Login OAuth）
- LINE広告のリンク先を `/auth/line` にする場合、LINE広告の審査で否認されないか事前確認が必要
- Lステップの Webhook 転送が LINE の生 Webhook フォーマットかどうか要確認。フォーマットが異なる場合は別途パーサーが必要
- friend_id は UUIDv4（既存実装）で推測困難
- LIFF リダイレクト時は `Promise.race` で500msタイムアウト済（既存）。LP訪問記録は fire-and-forget で行うためUX影響なし
- Lステップの Webhook転送は月額5,500円のオプション。プロプラン以上が前提
- Lステップの既存の自動化ルール・シナリオには一切影響しない
- ref_code の命名規則を統一すること（推奨: `{channel}_{format}_{campaign}_{creative}`）。entry_routes への事前登録で自動タグ付与を活用する
