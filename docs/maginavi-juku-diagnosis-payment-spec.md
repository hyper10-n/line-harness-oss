# 診断連携・決済フロー 要件定義書（F3 拡張 / F13）

<!-- review-status: P1_CLEARED sha=64e8fe1929aa cycle=juku-pay-20260730T002150 -->
> **📋 Review with Codex ステータス**
> - **状態**: 🟢 P1=0 達成（Round 6 / 2026-07-30。P1 推移: 87 → 30 → 9 → 18 → 4 → 3 — R5/R6 は xhigh。R6 の 3 件はユーザー裁定（軽微は裁定して終了）に基づき全件修正のうえ確定。修正部の再検査は実装要件定義書のループが兼ねる）
> - **フェーズ**: 1/2 要件定義書
> - **次のタスク**: **コードを深く精査して実装要件定義書を作成する**
> - **残課題**: P2 9 件（R1 記録 — decision log の残課題欄参照）
## 未確定事項

なし（v0.2 で全論点裁定済み。裁定の全一覧は §9 の表を正とする）。

## 文書情報

> **版**: 0.8（2026-07-30 — R6(xhigh) 裁定反映: 受講料はカード決済のみ（非同期決済と期限設計の非両立を構造で解消）・claim 競合時は決済行に触れない・§10 衝突行の整合 + 受容残余の明文化。ユーザー裁定（軽微は裁定して終了）によりこのラウンドで確定。v0.7 で R5 反映: tombstone 主体の完全統一・lineUserId 変更の全件 integrity 記録・async_payment_failed の Session 解除・繰り上げ取消補償を「未達確実時のみ」に精密化。v0.6 で R4 反映: externalId の更新 / 衝突判別・tombstone 自動処理の主体統一・resultEmail の変更範囲追加・line_user_id 一意性の精密化（再受診許容）・プレビュー境界の要約限定・Session claim の stuck 回収・繰り上げ補償の一般化・sweep 重ね取り・updatedAt 単調性契約。v0.5 で R3 反映: M3/M4 実機との整合（通知フロー 5 手順・§7 形式の表示 parser 更新・単調取り込み・tombstone 反映・externalId 衝突契約）・Session 並行発行の直列化・expired 遅着の ID 一致条件・claim 保証の表現統一。v0.4 で R2 反映: Session 自然失効と入金期限の分離（expired 二義の解消）・entitlement API を Phase A へ・繰り上げ due_at の採番順序確定・PI metadata への purpose/target 複写・購入型の並行収束契約・自動辞退の原子性・支払い方法保存の受け入れ条件化ほか。v0.3 で購入型と支払い方法保存の裁定 #15/#16 を追加。v0.2 で全裁定反映・決済基盤を汎用設計へ改稿。設計調査の全文: 決済基盤設計メモ（analyst 成果物・セッション scratchpad）。Stripe 仕様の主要な制約は一次資料で確認済み）
> **Phase 境界**: 本書は**不可逆な決定（データモデル・Stripe との契約（metadata / Idempotency-Key / Customer）・金額・状態機械・責務分担）と外部契約のみ**を確定する。可逆な実装手段（リトライ回数・バックオフ・ポーリング間隔・stuck 閾値などの調整値、SQL の書き方）は Phase 2 の実装要件定義書で確定し、本書の記載は方針例示にとどまる
> **関連**: `docs/maginavi-juku-crm-spec.md`（Phase 1・F3 / F13）/ `docs/maginavi-juku-crm-implementation.md`（Phase 2・§12-2）/ `docs/maginavi-juku-form-gap.md`（応募フォーム差分）
> **調査対象**: `MagicAlPass/school-fit-diagnosis`（2026-07-29 時点）/ `MagicAlPass/line-harness`（同）
> **前提**: 応募フォームの記載（診断はプレビュー版 / 完全版の 2 段階、受講料 98,000 円、当選 → 入金 → 受講確定）

---

## 1. 結論（3 行）

- **診断側は連携の準備がほぼ何もない**。LINE ログイン・結果の永続化・2 段階開放・外部 API がすべて未実装で、CRM 連携には診断側の新規開発が必須。
- **CRM 側は Stripe webhook の受け口だけある**。ただし欠陥が 7 件あり（§3-3）、**決済リンクを生成するコードも皆無**。さらに Stripe Checkout Session の有効期限は最大 24 時間のため、**決済リンクは CRM が所有するリダイレクタ方式が必須**（§6-1）。
- **応募フォームの約束が現状の実装と食い違っている**（プレビュー版で校名非表示と告知しているが、実装は無条件表示）。募集開始までに手当てが要る。

## 2. スコープと段階

### 2-1. 本書が扱う範囲

| 機能 | 内容 |
|---|---|
| F3 拡張 | 診断結果の CRM 取り込み、プレビュー / 完全版の 2 段階開放 |
| F13 | 当選者への個別決済リンク発行、決済完了の記録、受講確定への接続 |

### 2-2. 本書が扱わない範囲

- 診断そのもののロジック（採点・軸・学校マッチング）。診断側 PR #21 で継続改修中
- 銀行振込。**併用しない裁定済み（§9 #7）**のため、消込・振込案内を含め本書の対象外

### 2-3. 期限と段階【裁定済み: §9 #5】

運用スケジュールから逆算した段階分け:

| 段階 | 期限 | 内容 | 根拠 |
|---|---|---|---|
| **第 1 段階** | 募集開始まで | 応募フォーム（LIFF）+ 選考ボード + **診断のプレビュー / 完全版の出し分け** | 応募フォームで告知済みの内容。**校名の無条件表示は募集開始前に塞ぐ必要がある** |
| **第 2 段階** | 8/21（当選連絡）まで | 決済リンク発行 + webhook 記録 + 受講確定 | 当選通知に決済リンクを載せるため |
| **第 3 段階** | 受講確定後 | 完全版の自動開放 | 入金確認後に開く。第 2 段階が動いていれば自然に続く |

**応募 → 選考 → 当落判定までは決済なしで完結する**ため、v1（8/4 頃）に決済を含める必要はない。ただし**プレビュー版の出し分けだけは募集開始までに必要**。

---

## 3. 現状（調査結果）

### 3-1. 診断側 `school-fit-diagnosis`

Next.js 16 + Supabase（Postgres + Auth）、Vercel デプロイ。

| 項目 | 現状 |
|---|---|
| LINE 連携 | **完全に未実装**（`liff` / `line_user_id` 等の出現 0 件）。認証は Supabase Auth の email + パスワード |
| 診断結果の永続化 | **していない**。`diagnosis_submissions` に保存されるのは `answers`（生回答 jsonb）と `top_school_ids`（学校 ID 配列）のみで、**家庭像・スコア・読み解きは都度計算** |
| 外部 ID | `response_id`（UNIQUE）。生成は `r_${Date.now()}_${Math.random()}` で**衝突ハンドリングなし** |
| 本人識別 | `result_email` + `auth_user_id`（Supabase Auth） |
| 2 段階開放 | **未実装**。`SchoolCard` が学校名を無条件描画（`diagnosis-app.tsx:1748`）。paywall の CSS と `paywall_click` イベント種別は定義されているが**使う JSX が存在しない** |
| 結果 URL | **存在しない**（単一ページアプリ。共有は Web Share / テキストコピーのみ） |
| 外部 API | 個人の診断結果を外部から取得する口は**無い**。学校マスタのエクスポート（固定トークン）と本人向け履歴 API のみ |
| 決済 | Stripe Checkout あり。ただし**別商品**（「深掘り家庭像レポート」3,980 円）。unlock は `?unlock=1` の URL パラメータのみで**永続化されていない**（コード内に「後続で webhook/DB 化」と注記） |
| 進行中 | PR #21（採点精度 56.5% → 75%）。LINE 連携・認証には触れていない |
| 質問数 | **80 問**（`questions.csv` 実測） |

**結果の型**（`src/lib/family-persona.ts:51-77` / `src/lib/types.ts:252-272`）:

```ts
type FamilyPersona = {
  subtitle: string; typeName: string; illustration: string | null;
  title: string; summary: string;
  tags: FamilyPersonaTag[];        // 最大 3。実回答の根拠 evidence 付き
  tension: { title: string; body: string } | null;
  measures: PersonaMeasure[];      // 4 軸（E-S / A-G / O-Q / F-D）
};

type RankedSchool = {
  school: School; fitScore: number;
  fitLabel: { label: string; tone: "strong"|"good"|"candidate"|"review" };
  strengthTags: string[]; matchReasons: string[];
  mismatchReasons: string[]; cautionReasons: string[];
  confirmationQuestions: string[];
  axisBreakdown: AxisBreakdown[]; schoolMeasures?: SchoolMeasure[];
  commute?: CommuteResult;
};
```

回答品質フラグ: `{ answeredCount, straightLineRate, reverseContradiction, insincere }`

### 3-2. CRM 側 `line-harness`

| 項目 | 現状 |
|---|---|
| Stripe webhook 受信 | **あり**（`apps/worker/src/routes/stripe.ts`）。HMAC-SHA256 の署名検証を自前実装（ただし §3-3 の欠陥あり） |
| 冪等性 | **記録の冪等性のみ**。`stripe_events.stripe_event_id` の UNIQUE + 受信時の既存チェック。**業務反映の再実行手段が無い**（§3-3 W5） |
| 処理イベント | `payment_intent.succeeded`（スコアリング加点・タグ付与・`cv_fire` 発火）/ `customer.subscription.deleted`。**`checkout.session.completed` は未処理** |
| 決済リンク生成 | **無い**（Checkout Session / Payment Link / Payment Intent を作るコードが 0 件） |
| 決済の永続化 | `stripe_events` は**イベントログ**であって注文テーブルではない。「誰が・いくら・どのラウンドの受講料を払ったか」を追跡する構造が無い |
| friend との紐づけ | Stripe 側 metadata の `line_friend_id` を読む（**metadata を積むのは CRM の外の責務**という設計） |
| メッセージへの URL 埋め込み | 汎用メッセージは `expandVariables()` の `{{metadata.KEY}}`。当落通知（M3）は `juku-notifier` の `renderTemplate`（応募別変数）。**決済リンク専用の変数はどちらにも無い** |

### 3-3. ⚠️ 既存 webhook の欠陥 7 件（決済実装の前提修正）

`stripe.ts` には署名検証バイパス以外にも欠陥がある。W1 は PR #16 で修正済み（承認待ち）、W2〜W7 は本書 §6-5 の webhook 改修（記録/反映の分離）で根治する。

| # | 欠陥 | 影響 |
|---|---|---|
| W1 | `STRIPE_WEBHOOK_SECRET` 未設定時に署名検証をバイパス（`stripe.ts:100-103`）。同変数は `Env.Bindings` の型定義からも漏れている | **本番で未設定なら第三者が偽の決済完了イベントを投げて受講確定を偽装できる**。→ **PR #16 で fail-closed（503 拒否）+ 型追加を修正済み・承認待ち** |
| W2 | 署名比較が `===` でタイミングセーフでない | タイミング攻撃への耐性欠如。`crypto.subtle.verify`（構成上コンスタントタイム）へ置換 |
| W3 | 署名ヘッダの timestamp を検証していない | 署名付きペイロードを無期限にリプレイ可能。許容窓 ±300 秒（Stripe 公式ライブラリの既定）を導入。**timestamp は UTC epoch 秒** — 実装時に `jstNow()` を混ぜると全リクエストが 9 時間ズレて拒否される |
| W4 | `Object.fromEntries` によるヘッダ解析が複数の `v1` 署名の最後しか残さない | Stripe はシークレットローテーション中に複数署名を送るため、**ローテーション中に全 webhook が検証失敗する**。全 `v1` を順に検証する形へ |
| W5 | **イベント記録の INSERT 成功後に業務反映が例外を投げると、Stripe の再送は冪等チェックで「処理済み」を返し、業務反映が永久に実行されない** | 決済完了のサイレント欠落。§6-5 の「記録と反映の分離 + 自前リトライ」の主要動機 |
| W6 | metadata の `line_friend_id` を無検証で FK 付きの `stripe_events.friend_id` に INSERT | D1 は FK を強制する（ローカル実測済み）ため、存在しない ID を積まれると 500 → Stripe が再送し続ける。記録時は NULL 固定にし、friend 解決は反映フェーズで行う |
| W7 | 業務反映が webhook ハンドラにインラインで、`checkout.session.completed` 未処理 | 決済ポイント追加のたびにハンドラが肥大化。purpose 別ハンドラ（§6-3）へ分離 |

---

## 4. アーキテクチャ【裁定済み: §9 #1 / #2 / #11】

### 4-1. 責務分担【裁定済み: 開放判定の主体は診断側】

**「業務状態の正は CRM、コンテンツの正は診断」**で分ける。

| 持ち主 | 持つもの |
|---|---|
| **CRM**（line-harness） | 応募・選考・当落・**受講確定**・決済記録。すなわち「この人は完全版を見てよいか」の判断根拠 |
| **診断**（school-fit-diagnosis） | 診断結果そのもの。プレビュー / 完全版の**出し分け実行** |

### 4-2. 連携の向き（2 本）

```
① 診断 → CRM（結果スナップショットの引き渡し）【裁定済み: pull】
   目的: CRM 管理画面で応募者の診断内容を見て選考する
   方式: CRM の 6 時間 cron が、診断側の管理者用一覧 API を pull する

② CRM → 診断（受講確定かの問い合わせ）
   目的: 診断側が完全版を出すかどうか判定する
   方式: 診断が CRM の API を叩く。「この line_user_id は受講確定か」に真偽で答える
```

**① を push から pull に変更した理由（2026-07-30 裁定）**: M4 で実装済みの取り込み口が pull 型 adapter（`juku-diagnosis-sync.ts` の `fetchByUserId` / `listByDateRange`）で、取得窓の管理（前回成功起点 + 1 時間の重ね）・重複吸収（`external_id` の upsert）・自動突合・手動解除の尊重まで動作する状態にある。CRM 側の追加実装は adapter（一覧 API を叩く HTTP クライアント）+ **`JukuDiagnosisRecord` の拡張（`updatedAt` / `deleted` の追加とページング走査 — 現行 record 型はこれらを持たない）** + 「今すぐ同期」ボタンに収まる（差し替えポイントは M4 の resolver）。診断側（ユーザー実装）も一覧 API 1 本で済み（`lineUserId` フィルタで `fetchByUserId` も同じエンドポイントが担う — §11）、push 案で必要になる失敗時の再送キューが不要。鮮度は最大 6 時間遅れだが、選考で診断カードを見る用途には許容範囲。**即時性が要る場面のために `/juku/links` に「今すぐ同期」ボタンを追加する（本書スコープ — 同期 cron と同じ処理の手動起動）**。

**CRM 取り込み側の追加契約（M4 実装との差分 — いずれも変更範囲に含める）**:

1. **表示の §7 対応**: 現行 M4 の診断カードは persona 項目を payload 直下の文字列配列として読むため、**§7 のネスト形式（`persona.tags` のオブジェクト配列等）に合わせて表示側の parser を更新する**（I/F 未開通でデータ 0 件のため後方互換は不要）
2. **単調な取り込み**: record の `updatedAt` を行に保存し、**保存済みより新しいときだけ内容を更新する**（現行 upsert は無条件上書き — cron と「今すぐ同期」の並行で古い応答が新しい訂正・tombstone を巻き戻すのを防ぐ。ダッシュボード仕様書 §6-4 要件 B と同型）
3. **tombstone の反映（自動）**: `deleted: true` を受けたら、CRM は**自動で**「（紐づけ済みなら）紐づけ解除 + アーカイブ + payload 消去 + integrity 記録」まで行う — 削除処理の主体は **tombstone 配信を受けた CRM の同期**であり、§11 の「連絡」は tombstone を配信できない例外時の手動依頼にすぎない。現行の archive は未突合行にしか適用できず、現在診断の取得も archived を除外しないため、**archive 機構の拡張が変更範囲に入る**
4. **externalId 更新と衝突の判別**: 同一 `externalId` の受信は**原則として通常の更新**（LINE ID の補完（null → 値）・訂正・内容更新を含む — 増分同期の前提）。**`lineUserId` が別の値へ変わる受信はすべて integrity に記録**したうえで、**紐づけ済み（`application_id` あり）の結果は上書きせずスキップ**（選考が参照中の本人性を黙って差し替えない — 人が判断）、**未紐づけ結果は受け入れて**自動紐づけを再評価する。真の衝突（別人の別回答が同一 externalId で届く — legacy ID の再利用等）の発生源は D5 の一意化で断ち、疑い例は integrity 記録から人が検出する（§5 D5・§10 もこの契約に従う）

5. **手動突合への `resultEmail` 供給**: 現行の未突合プール API と `/juku/links` 画面は email を返却・表示しないため、**候補提示列としての追加が変更範囲に入る**（§4-3 の移行期照合の受け皿を実際に機能させる）

**この分担にする理由**: 完全版の出し分けはコンテンツ表示の問題なので診断側が実行するのが自然。一方で「受講確定」は選考・決済の結果として CRM にしか存在しない。逆に CRM が完全版データを持って出し分けようとすると、診断のレンダリングを CRM 側に持つことになり破綻する。

### 4-3. 突合キー【裁定済み: `line_user_id` 一本】

**`line_user_id` を正とする**（§9 #2）。理由:

- 応募（LIFF）は ID トークン検証で `line_user_id` を確定している。CRM 側の `friends` も同キー
- 診断が LINE ログインを入れれば、両者が同じキーで一意に結びつく
- email はユーザーが打ち間違える。実際 CRM の応募フォームと診断で別アドレスを入れる可能性がある

ただし**移行期**（LINE ログイン導入前に受診済みのデータ）は `result_email` でしか照合できない。M4 実装済みの手動突合画面（`/juku/links`）がその受け皿になる。

**決定事項**: 自動突合は `line_user_id` の一致のみで行う。email 一致は**候補の提示**に留め、自動では紐づけない（別人の同名・同アドレス共有のリスク）。

---

## 5. 診断側に必要な実装

| # | 内容 | 必須度 | 備考 |
|---|---|---|---|
| D1 | **LINE ログイン**（LIFF または LINE Login）で `line_user_id` を取得し `diagnosis_submissions` に保存。**ID トークンはサーバー側で署名・iss・aud・nonce を検証**（maginavi・CRM LIFF と同水準）。**1 つの `line_user_id` は 1 つの診断アカウントにのみ対応**させ（多重アカウントへの紐付け禁止。`diagnosis_submissions` は同一 `line_user_id` で複数あり得る — 再受診は正常）、既存 Supabase アカウントへの紐付けは**検証済みトークンの sub のみ**で行う（email 一致での自動紐付けは禁止 — 別人合体の防止）。紐付け後、そのアカウントの既存診断履歴は当該 `line_user_id` に帰属する。**Login チャネルは CRM と同一プロバイダー配下に開設**し、導入時に CRM の `friends.line_user_id` と実照合するスモーク確認を 1 件通す | 必須 | 突合の前提。userId はプロバイダースコープのため配置を誤ると全突合が壊れる |
| D2 | **2 段階開放**: 完全版の判定結果に応じて、候補校の**校名・詳細レポート・学校別検討材料**を出し分け。**出し分けはサーバー側で行い、非権利者のクライアントには完全版データ自体を送らない**（描画上伏せるだけでは開発者ツールで閲覧できる） | **最優先** | 募集開始までに必要。現状は無条件表示。プレビューの公開項目の確定は連携仕様書（§11）で行う |
| D3 | **CRM への受講確定問い合わせ**: `line_user_id` を渡し真偽を得る。結果は短時間キャッシュ可。**CRM 不達・エラー・タイムアウト時はプレビュー表示に閉じる（fail-closed）**。確定済みの正の結果のみキャッシュ再利用してよい | 必須 | §6-9 の API を叩く |
| D4 | **結果スナップショットの保存**: 計算結果（`FamilyPersona` + `RankedSchool[]` の要約 + 回答品質）を JSON で永続化 | 必須 | CRM が選考時に参照するため。**採点ロジック改修でスナップショットが古くなる**ため、保存時に**ロジックのバージョン**も持つ |
| D5 | **外部 ID の一意化**: 新規の `response_id` を衝突耐性のある一意 ID（UUID 相当）に変更。**既存 ID（`r_<timestamp>_<random>` 形式）はそのまま `externalId` として有効**（CRM は形式を解釈しない。同一 externalId の受信の扱いは §4-2 取り込み契約 4 に従う — 通常は更新、紐づけ済み結果の本人性変更のみスキップ + integrity） | 必須 | CRM の `external_id` に UNIQUE で入る。現行の `Math.random()` 由来は衝突ハンドリングが無い |
| D6 | **CRM 向け一覧取得 API の公開**（裁定済み: pull。**更新日時範囲での列挙**（§11 と同一契約）+ 管理者トークン認証。§7 の payload 契約で返す） | 必須 | CRM の adapter（M4 実装済み）が 6h 間隔で叩く |
| D7 | 結果 URL の発行（`/result/{id}` など） | 任意 | CRM 管理画面から「診断結果を開く」導線を作るなら必要。無くても CRM 側のスナップショット表示で代替可 |

**D2 の補足**: 応募フォームの告知に従い、**校名・詳細レポート・学校別検討材料（校名と結び付く形の情報一式）は完全版のみ**。プレビューで見せてよいのは家庭の型・一部の読み解きと、**校名と結び付かない形の要約**に限る（どの項目をどこまで出すかの列挙は §11 3-2 の合意で確定 — 校名を推測できないことが受け入れ条件）。

---

## 6. CRM 側に必要な実装

**設計原則（ユーザー方針の反映）**: 決済ポイントは ¥98,000 に留まらず今後も増えるため、juku 専用に作り込まず**汎用の決済基盤**として実装する。重視するのは (1) **冪等性** — 二重課金・二重遷移・二重通知が構造的に起きないこと、(2) **障害耐性** — webhook の欠落・遅延・順序逆転・Stripe API 障害・CRM 側の失敗のいずれでも整合が壊れず、自動または管理画面から復旧できること。

### 6-1. 決済リンク【裁定済み: CRM リダイレクタ方式】

**Stripe Checkout Session の有効期限は作成から 30 分〜24 時間（既定 24 時間）が仕様上の上限**（API リファレンスで確認済み）。Session の URL を直接 LINE で送ると翌日に失効し、入金締切（当選 8/26 / 繰り上げ 48 時間）と桁が合わない。そこで **LINE で送る URL は CRM が所有する**:

```
{{payment_url}} = https://<worker>/pay/{token}   ← 期限のない不透明トークン（128bit 以上の乱数）

/pay/{token}（LIFF ページ・本人認証あり・レート制限あり）
  0. LIFF の ID トークン検証で開いた本人の line_user_id を確定し、
     決済対象の friend と一致することを検証する（不一致は「このリンクはご本人専用です」）
  1. payment_links から (purpose, target_id) を解決。revoked なら案内ページ
  2. payments の有効行（status IN ('pending','paid')）を引く
       無い → 「お申込み期限を過ぎています」 / paid → 「お支払い済みです」
       due_at 超過 → 「期限切れ」（cron 到達前でも即座に締める）
  3. 生きている Session（発行済み・失効前）があれば Stripe へ遷移
  4. 無ければ旧 Session を失効させたうえで Checkout Session を発行（§6-3 の手順）し、Stripe へ遷移
```

- **本人認証を必須にする理由（裁定 #16 との相互作用）**: Customer 紐づけ + 保存カードのプリフィルを入れる以上、決済ページの入口は「URL を知っている人」ではなく「本人」に限定しなければならない。無認証だとトークン漏洩時に第三者が本人の保存カードで決済を完了できてしまう（本人に ¥98,000 の意図しない請求）。応募フォームと同じ LIFF ID トークン検証（`verifyCallerLineUserId` 相当）を使う。リンクは LINE トークで本人に届くため、LINE 内で開けば追加の操作は発生しない
- **入金期限の正は CRM の `payments.due_at`**。Stripe 側の 24 時間は「1 クリック分の寿命」に格下げされる。**Session の `expires_at` は `min(作成 + 24h, due_at)` にクランプ**する（期限直前に開いた Session が期限を大きく踏み越えて支払えないように。残り 30 分未満なら Session を発行せず期限切れ扱い — Stripe の下限 30 分のため）
- **同時に有効な Session は常に 1 本**: 新しい Session を発行する前に、記録済みの旧 Session を `POST /v1/checkout/sessions/{id}/expire` で失効させる（複数 Session からの二重決済の防止）。**決済の取消（`canceled` 化）・リンク無効化などの管理操作も、既知の生きた Session を失効させてから状態を変える**（取消後に旧 URL から支払える穴を塞ぐ）。同一決済行での Session 再発行は §6-3 の発行連番で Idempotency-Key を分ける。**発行の直列化**: 同一決済行への同時アクセス（複数タブ・連打）では、発行者を 1 人に限定する（`session_seq` の条件付きインクリメントに成功した要求だけが Stripe を呼び、他は確定した Session へ遷移する — 並行発行で「常に 1 本」が破れないため）。**発行 claim が確定に至らないまま停止した場合は時限で回収して再発行可能に戻す**（stuck 回収 — 判定と機構は Phase 2）
- 期限延長は `due_at` の UPDATE だけで済み、**既送信メッセージの URL はそのまま生きる**（トークンは応募に紐づき、決済行を作り直しても不変）。未クリック分の Session はそもそも作られない
- **Session は必ず friend 対応の Stripe Customer に紐づけて作成する**（裁定 #16。§6-3 の `stripe_customers` で get-or-create）。**受け入れ条件は「2 回目以降の Checkout でカード情報の再入力なしに決済できること」**。そのために (a) `payment_intent_data[setup_future_usage]=on_session` による保存（Checkout が保存の通知を表示し、支払い方法を Customer にアタッチ — Stripe API リファレンスで確認済み）(b) **保存カードが後続 Checkout で再表示・プリフィルされる設定**（`allow_redisplay` / `saved_payment_method_options` の適合組は Phase 2 で Stripe 仕様に対して検証・確定）(c) 保存の同意表示、の 3 点を要件とする。カード情報は Stripe 側にのみ保存され、CRM は customer id しか持たない
- **発行の前提は friend 紐づけ済みであること**: friend 未紐づけの応募には決済を発行できない（発行 API がガードし、選考ボードは先に友だち紐づけを促す）。friend の紐づけ解除・付け替えが起きた決済は `integrity_error` に記録して人が判断する（Customer の自動付け替えはしない）
- 金額は 98,000 円（税込）。**繰り上げ当選者も同額**。JPY は zero-decimal 通貨のため `unit_amount` は 98000 をそのまま渡す（**100 倍すると ¥9,800,000 になる。テストで金額を必ず目視確認**）
- **決済手段はカードのみ**（`juku_tuition` の purpose 契約 — §6-3-2）。コンビニ払い等の**非同期決済は Session の失効と無関係に数日間支払えてしまい、`due_at`（入金期限）と自動辞退の設計と両立しない**ため今回は使わない。非同期イベント（§6-4）は将来の purpose 向けの基盤契約として残す

### 6-2. 決済リンクの送付

M3 の通知テンプレートに載せる。**当落通知の変数展開は `juku-notifier.ts` の `renderTemplate`（応募別変数）が担っており**、ここに**応募別の自動変数 `{{payment_url}}` を追加**して通知実行時に応募ごとの `/pay/{token}` へ展開する。3 hash ゲートとの関係: `payment_url` は**応募別の自動変数**であり、M3 実装済みの自動変数群と同じく **variables hash（手入力変数）の対象外**。テンプレート本文に `{{payment_url}}` を置くこと自体は template_content hash が固定するため、テスト送信と本送信の本文一致は既存ゲートが担保する。

**発行と送信の順序（部分失敗の補償）**: M3 実機の送信フロー（本文を確定してから宛先 claim に `rendered_content` を保存 → push）に合わせ、**決済行 + トークンの確定は本文レンダリングより前**に行う（`決済発行 → 本文レンダリング（payment_url 展開）→ 宛先 claim（rendered_content 保存）→ push → resolve` の 5 手）。push が失敗した宛先の決済行は残してよい（`due_at` の起点が暦日の当選者は影響なし）。**繰り上げの `due_at` は決済発行時（push 直前）に「発行時刻 + 48 時間」の暫定値で設定**し（`due_at` は NOT NULL のため送信結果を待てない）、push 成功の resolve で **`promotion_deadline`（送信成功時刻 + 48h — M2）と同値へ更新して揃える**。resolve の更新に失敗した場合は暫定値が残るが、送信成功より数秒〜数分早いだけで安全側（期限が長くなる方向には壊れない）。**繰り上げ決済行の取消補償は「この送信フローで新規に発行し、かつリンクが本人に届いていないことが確実な行」に限る**: 発行は既存の live 決済行があれば再利用する（部分 UNIQUE — 過去の送信フローが発行済みなら新規発行は起きない）ため、取消の対象になるのは新規発行行だけ。そのうち push に到達しなかった失敗（レンダリング失敗）と push の失敗確定では `canceled` に戻して再送時に再発行する。**claim 不成立（= 既存通知が存在する競合）は既に別フローがリンクを所有している状態なので、決済行には触れない**。**push 成功後に resolve のみ失敗した行は残す**（暫定 `due_at` が残る — 数分早いだけの安全側。既送付リンクを無効化しない）。push の**結果不明**（`sending` 残留）は自動処理せず、既存 juku 通知と同じく人の確認に回して確認結果に応じて取消か確定を行う。当選（期限が暦日固定）の決済行は失敗段階を問わず残してよい。期限延長時は `due_at` と `promotion_deadline` の両方を更新する。

### 6-3. データモデル【裁定済み: 汎用 payments】

`stripe_events` はイベントログなので、業務用の決済状態を別に持つ。juku 専用の `juku_payments` ではなく**汎用 `payments`** とし、ドメインへは `(purpose, target_id)` で接続する（受講料なら `purpose='juku_tuition'` / `target_id=juku_applications.id`）。汎用化の追加コストは今なら実質 2 列だが、後回しにすると webhook・cron・障害復旧という一番壊れやすいコードが決済ポイントごとに複製される。

#### 6-3-1. テーブル定義

```
payment_purposes                 -- 決済ポイントのマスタ。CHECK 制約にしない理由:
  code TEXT PK                   --   SQLite は CHECK を ALTER できず、「決済ポイントは増える」
  name / default_amount          --   という前提と両立しない。マスタなら追加は INSERT 1 行
  currency                       -- default_amount の通貨（既定 'jpy'。金額と通貨は常に対で持つ）
  kind                           -- 'issued'(発行型) / 'self_serve'(購入型)。§6-3-2 の purpose 契約
  is_active
  初期データ: ('juku_tuition', '志望校選び塾 受講料', 98000, 'jpy', 'issued')

payments
  id                    TEXT PK
  purpose               TEXT NOT NULL REFERENCES payment_purposes(code)
  target_id             TEXT NOT NULL        -- purpose ごとの業務キー。polymorphic のため FK なし
                                             --   (孤児はリコンシリエーションが検出する。
                                             --    NULL 可にすると部分 UNIQUE が素通しになるため NOT NULL)
  line_account_id       TEXT NOT NULL REFERENCES line_accounts(id)
  friend_id             TEXT REFERENCES friends(id)
  amount                INTEGER NOT NULL CHECK (amount > 0)   -- 最小通貨単位の整数
  currency              TEXT NOT NULL DEFAULT 'jpy'
  status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','paid','expired','canceled','failed','refunded'))
  due_at                TEXT NOT NULL        -- 入金期限の正（Stripe の Session 失効とは別物）
  stripe_session_id     TEXT UNIQUE          -- 現に有効な Session（常に 1 本 — §6-1）
  stripe_session_url    TEXT
  session_expires_at    TEXT                 -- 発行済み Session の失効時刻。再利用可否の判定用
  session_seq           INTEGER NOT NULL DEFAULT 0   -- 同一行での Session 発行連番（下記キー契約）
  stripe_payment_intent TEXT UNIQUE
  stripe_charge_id      TEXT
  paid_at / refunded_at / refunded_amount
  effects_status        TEXT NOT NULL DEFAULT 'pending'       -- 後続作用の永続 claim (§6-4)
                          CHECK (effects_status IN ('pending','running','done','failed'))
  effects_attempts / effects_error
  integrity_error       TEXT                 -- 人の判断が要る不整合 (JSON)
  rev                   TEXT NOT NULL        -- 楽観制御。管理画面の操作にのみ適用する
                                             --   (webhook 由来の書き込みは rev ではなく状態を条件にする —
                                             --    Stripe で起きた事実を人間の編集と競合させて弾いてはならない)
  created_at / updated_at

  ★ UNIQUE INDEX (purpose, target_id) WHERE status IN ('pending','paid')
      -- 「1 対象 = 有効な決済 1 本」の DB 保証

payment_links                    -- §6-1 のトークン。決済行ではなく (purpose, target_id) に紐づける
  token TEXT PK                  --   → 決済行を作り直しても既送信 URL が生き続ける
  purpose / target_id / revoked / open_count / last_open_at
  UNIQUE (purpose, target_id)

payment_notifications            -- 決済に伴う LINE 通知の 1 回性 claim (§6-4)
  id PK / payment_id FK
  kind   CHECK ('link','reminder','paid','expired')
  result CHECK ('sending','success','failed','unknown')
  sent_friend_id / sent_line_user_id / rendered_content / messages_log_id / failure_reason / rev
  UNIQUE (payment_id, kind)      -- 「1 決済 × 1 種別 = 1 回」を DB で保証（juku_notifications と同型）

stripe_customers                 -- friend ↔ Stripe Customer の対応 (裁定 #16)。Session 作成時に
  friend_id          TEXT PK REFERENCES friends(id)   -- get-or-create。カード情報は Stripe 側にのみ
  stripe_customer_id TEXT NOT NULL UNIQUE             -- 保存され、CRM は customer id しか持たない
  created_at
```

- **部分 UNIQUE が設計の要**: 「期限切れ → 再発行」の複数レコード共存と「同時 2 本の有効決済の禁止」が 1 本の index で両立する（SQLite で実行検証済み）。`refunded` は index の外 = 返金後の再発行が可能（裁定済み）
- **Idempotency-Key の契約**: 行を先に INSERT（ここで部分 UNIQUE が二重発行を拒否）→ `payment_session:{payments.id}:{session_seq}` を Idempotency-Key に Session 作成 → 確定 UPDATE。途中失敗のリトライは同じキーで同じ Session を取り戻す（claim → 外部呼び出し → 確定の既存 3 手パターンと同型）。**同一決済行で Session を作り直すとき（前の Session が失効した後の再クリック等）は `session_seq` を進めて新しいキーにする**（Stripe のキー retention 24 時間内に同一キーで別内容を送らないため）。決済行そのものの再発行（期限切れ → 新しい行）は新しい `payments.id` = 新しいキー
- **metadata 契約**: `metadata.payment_id` を第一キーとし、`purpose` / `target_id` / `line_friend_id`（既存慣習の互換）を併記。**`payment_intent_data[metadata]` にも `payment_id` / `purpose` / `target_id` を複写する** — `payment_intent.*` / `charge.*` 系イベントは Session の metadata を持たないため、複写しないと返金・失敗イベントから決済行に辿れず、§6-4 の整合照合（purpose / target_id 一致）も通らない
- Stripe API は素 fetch の薄いクライアントで叩く（使うのは Session 作成 / 取得・Customer 作成・events・refunds。`@line-crm/line-sdk` の「薄い自前ラッパ」慣習に合わせ、公式 SDK の同梱はしない。REST は form-urlencoded 形式）

#### 6-3-2. purpose 契約 — 発行型と購入型【裁定 #15】

決済ポイント追加で設計が崩れないための統制は、**purpose ごとに次の 5 点を定義する契約**に固定する。追加 = この契約 1 行 + 後続作用 handler 1 エントリ（§6-5 の `Record<purpose, handler>`）で完結し、webhook・リトライ cron・障害復旧の共通部には手を入れない。

| 契約項目 | 発行型（`kind='issued'`）例: `juku_tuition` | 購入型（`kind='self_serve'`）例: 個別相談・願書添削チケット（将来） |
|---|---|---|
| `target_id` の意味 | 既存業務行の id（`juku_applications.id`） | **購入ごとに採番する注文 id**（既存行を指さない） |
| live 一意性 | 部分 UNIQUE が「1 対象 = 有効 1 本」を保証（二重発行防止が仕様） | target が購入ごとに一意なので UNIQUE は干渉しない = **同一人物の繰り返し購入が仕様として成立**。裏返しに二重注文を DB では防げないため、**「同一 (friend, purpose) に未払いの注文があれば新規採番せず再利用し、並行した購入開始要求も 1 本に収束させる」ことを購入開始 API の契約とする**（連打・戻る・並行タブの対策。収束の機構は Phase 2 — 例: `status='pending'` 限定の部分 UNIQUE、または claim 行方式） |
| 開始経路 | 管理側が発行し `{{payment_url}}` で送付 | 本人起点（リッチメニュー → LIFF → 購入開始 API → §6-1 のリダイレクタ機構に合流） |
| 決済手段 | **カードのみ**（非同期決済は期限設計と両立しないため — §6-1） | purpose ごとに定義（非同期手段を許す場合は期限との整合を purpose 契約で定める） |
| 後続作用 | 状態遷移 + タグ + 通知 + cv_fire（§6-4） | **entitlement（権限・チケット残数）の付与** + タグ + 通知 + cv_fire |
| 権限の照会 | §6-9 の受講確定 API（entitlement 照会の第 1 号） | 将来の `entitlements` テーブル + 照会 API（Phase C。今は作らない） |

部分 UNIQUE の意味は「テーブルの普遍則」ではなく **purpose の target 設計で決まる**、が要点。発行型では二重発行防止として効き、購入型では購入ごとの一意な target により干渉しない。

### 6-4. 決済完了 → 受講確定【裁定済み: 自動】+ 後続作用の冪等化

決済完了の判定は `checkout.session.completed` に限定せず、**`payment_intent.succeeded` / `checkout.session.async_payment_succeeded` も同じ「paid 遷移」に集約**する。イベントの到着順を再構成せず、**状態側を単調に**設計する:

```
UPDATE payments
   SET status='paid', paid_at=COALESCE(paid_at, ?), stripe_payment_intent=COALESCE(...), ...
 WHERE id = ? AND status IN ('pending','expired','failed','canceled')
```

**paid 遷移の前提検証（誤入金・偽装の排除）**: paid にする前に、イベントの内容とローカル行を照合する —
①`checkout.session.completed` は `payment_status='paid'` のときだけ paid 扱い（コンビニ等の非同期決済は `async_payment_succeeded` を待つ）②イベント側の金額・通貨がローカルの `amount` / `currency` と一致 ③`metadata.payment_id` の指す行の `purpose` / `target_id` がイベントの metadata と一致 ④行に `stripe_session_id` / `stripe_payment_intent` が記録済みの場合はイベント側の id とも一致 ⑤`livemode` を記録（照合の分岐には使わない — 署名検証が環境分離の正）。不一致は paid にせず `integrity_error` に記録して管理画面へ（「¥100 の別決済で受講確定」を構造的に排除する）。

- どのイベントが先に来ても結果が同じで、2 回目以降は 0 行 UPDATE の no-op（冪等）
- **`checkout.session.expired` は `payments.status` を変えない**（Session 欄のクリアのみ。**クリアはイベントの session id が行の `stripe_session_id` と一致する場合に限る** — 旧 Session の失効イベントが再発行後に遅着しても新しい Session の記録を消さない）。リダイレクタ方式では Session の自然失効（最大 24 時間）は日常イベントであり、これで行を閉じると**入金期限内なのに再発行できない決済行**ができてしまう。**行の `expired` 化は `due_at` 超過の cron だけ**が行う（§6-7）。paid はどの経路とも競合しない（「paid が expired に負ける」逆転は構造的に起きない）
- **paid 後の補完**: 先着イベントに無かった `stripe_charge_id` 等は、`status='paid'` の行に対して **NULL 列のみを埋める補完 UPDATE** で後着イベントから取り込む（状態は変えない。`paid_at` は先着値を保持）
- `expired → paid` を許すことで、**webhook 遅延・Stripe 障害明けの入金を期限切れ判定後でも救済**する。ただし再発行済みの新しい pending 行が既にある場合は部分 UNIQUE に弾かれる — このときは旧行を expired のまま両行に `integrity_error`（「paid イベント受領済み・未反映」）を記録し、当該イベントを未処理一覧に残す（**事実は stripe_events + integrity が保持**し台帳から消えない）。解消は人の操作: 新 pending を取消して旧行を paid 化するか、返金する（管理画面の整合エラー解消に含める）
- `payment_intent.payment_failed` は `pending` のまま記録のみ（本人が Checkout 上で再試行できる。`failed` に落とすと有効枠が空き、再試行前に 2 本目の発行余地が生まれる）
- **`checkout.session.async_payment_failed`**（コンビニ等の非同期決済の失敗。`juku_tuition` はカードのみのため発生しない — 将来の purpose 向け基盤契約）も行は `pending` のまま。当該 Session の欄を（id 一致時のみ）クリアし、**再クリックで新しい Session を発行できる状態へ戻す**（失敗した Session が居座って再決済を塞がないため）

**後続作用**（(a) 受講確定遷移 (b) タグ付与 (c) LINE 通知 (d) event-bus 発火）は、`effects_status` の**永続 claim**（`pending|failed → running`。既存 `confirmation_status` と同型）で**「同時多重実行の防止 + at-least-once の完遂」**を保証したうえで（正確に 1 回の実行保証ではない — 部分失敗のリトライで再走があり得る）、部分失敗のリトライに備えて各ステップも個別に冪等化する:

| 作用 | 冪等化 |
|---|---|
| (a) `accepted/promoted → confirmed` 遷移 | 既存状態機械（`juku-state.ts`）をそのまま通す（`effectsFor` は配席引き継ぎで追加作用なし）。楽観 rev は**読み直して最大 3 回リトライ** — rev 競合は「他の操作が割り込んだ」だけで決済の無効を意味しない。既に `confirmed` なら成功扱い（先行実行の再走）。それ以外の状態なら遷移せず `integrity_error` に記録（裁定どおり）。actor はシステム actor（053 の擬似 staff 慣習） |
| (b) タグ `塾<期>_入金済み` の付与 | **ダッシュボード仕様書 §5-2 の契約 1〜3（冪等・完了保証・適用範囲）に従う**。タグ体系と付与契約の正は同書（機構は Phase 2 — M1 の「タグ実在の 3 値判定」の踏襲を既定とする） |
| (c) 決済完了通知 | `payment_notifications` の `UNIQUE(payment_id, kind)` で claim → push → resolve の 3 手。`sending` 残留は**自動再送せず**管理画面へ（LINE push は取消不能のため。既存 juku 通知と同じ運用） |
| (d) `cv_fire` 発火 | claim の内側でのみ呼ぶ。**保証は at-least-once**（claim の stuck 回収による再走で再発火があり得る）。payload に `payment_id` を含め、受け手側の dedup を可能にする |

- **定員超過ガードは設けない**（裁定どおり。選考・配席の時点で定員内に収める運用）
- `running` のまま 10 分超の行は `failed` に戻してリトライ対象にする（stuck 回収）
- **手動 confirm との関係**: 管理者による `accepted/promoted → confirmed` の手動遷移は**未入金でも従来どおり許す**（運営判断の override — 例外運用の受け皿。選考ボードは未入金の確定に警告表示を添える）。完全版の開放（§6-9）は入金の有無ではなく `confirmed` に従う — 「確定 = 開放」の一貫性を守り、例外は管理者の意思決定として記録に残す
- **期限競合の帰結**: webhook 遅延で「期限切れ → 自動辞退（withdrawn）」の後に paid イベントが届いた場合、決済は paid として記録されるが応募は `withdrawn` のままとなり、**遷移せず `integrity_error` に記録**する（入金済み・席なしの状態 = 席の再配置か返金かは人が決める。§6-7 の自動辞退と §6-4 の遅延救済が競合したときの明示的な合流点）
- **cv_fire の保証水準**: `effects_status='done'` が保証するのは「cv_fire の発火を at-least-once で行った」ことまで（正確に 1 回ではない — stuck 回収の再走で再発火があり得るため、受け手側 dedup の材料として payload に `payment_id` を含める）。event-bus の下流（スコアリング・automation・outgoing webhook）は既存設計どおり best-effort であり、決済基盤はそれを変えない。payload の `payment_id` は受け手側 dedup の材料（保証ではない）
- **タグ付与の完了保証**: タグ行の付与とその副作用（`tag_change` 発火・シナリオ登録）は**それぞれ独立に完了が保証される**こと（ダッシュボード仕様書 §5-2 契約 2 に従う — 2026-07-30 に同書と整合）。素の `attachTagAndFireSideEffects` はタグ INSERT 成功後の副作用失敗をリトライで再実行できないため、そのままでは契約を満たさない。機構は Phase 2 で確定し、M1 の juku-intake が実装済みの「タグ実在の 3 値判定」の踏襲を既定とする

上の (a)〜(d) は発行型 `juku_tuition` の handler の中身であり、**purpose が変われば (a) が入れ替わる**。購入型（`kind='self_serve'`）の標準形は (a) が「**entitlement の付与** — 買ったものを使える状態にする」になり、(b)〜(d) はそのまま流用する（§6-3-2）。claim・リトライ・stuck 回収の枠組みは purpose に依らず共通で、handler だけが差し替わる。チケット残数・利用記録を持つ `entitlements` テーブルは**今は作らない**（購入型の決済ポイントを実際に足す Phase C で設計する。§6-10）。

### 6-5. webhook パイプライン【W5〜W7 の根治: 記録と反映の分離】

```
受信 → 署名検証（fail-closed / timing-safe / ±300 秒 / 複数 v1 対応。§3-3）
     → stripe_events に payload ごと記録（INSERT OR IGNORE。friend_id は NULL 固定 — W6 対策）
     → 200 応答（= Stripe への ack。以後の業務反映を保証するのは自前のリトライ）
     → waitUntil で即時反映を試行 + 毎分 cron が未反映分をリトライ
```

- `stripe_events` に処理状態（`process_status: pending/processing/done/failed/ignored`・`attempts`・`next_attempt_at`・`last_error`）と **`payload`（生 JSON）**・**`stripe_created`（event.created の UTC epoch 秒 — 順序監査と §6-6 層 2 のカーソル）**・`api_version`・`livemode`・`payment_id` を追加する。payload の永続化が「記録済み・未反映」の再処理を成立させる。別 outbox テーブルは作らない — `stripe_event_id` UNIQUE が既に記録の exactly-once を担っており、行を分けると「イベントはあるが outbox が無い」という新しい不整合クラスを生むだけ
- **既存行の移行**: payload を持たない既存の `stripe_events` 行は migration で `process_status='ignored'` に落とす（再処理できない過去イベントをリトライ cron が拾い続けないため）
- **旧経路の互換**: `metadata.payment_id` を持たないイベント（既存の `payment_intent.succeeded` 汎用フロー・`customer.subscription.deleted`）は、従来の `metadata.line_friend_id` ベースの処理を**新パイプラインの互換 handler として移設**し、挙動を維持する（friend の実在検証を挟む点だけ W6 対応で変わる）
- 反映の claim は条件付き UPDATE（`pending|failed → processing`）で行い、成功で `done`、失敗は指数バックオフ付きで `failed`。**10 回超は自動リトライを止めて管理画面の「未処理イベント」一覧へ**（人に渡す）。`processing` 放置は stuck 回収で `pending` に戻す
- リトライ cron は**毎分 tick** に載せる（wrangler.toml の実設定は毎分 + 6 時間の 2 系統。CLAUDE.md の「5 分毎」は誤記 — 別途修正予定）
- 反映フェーズは「Stripe API 呼び出しを挟まない純 DB 更新」に限定し（D1 の batch トランザクションに収まる）、外部呼び出し（LINE push）を含む後続作用は §6-4 の claim に切り出す
- purpose 別の処理は `Record<purpose, handler>` の 1 か所に集約する（2 個目の決済ポイントはエントリ追加のみで済む）
- 既存の `payment_intent.succeeded` 処理（スコアリング・`purchased_{productId}` タグ・`cv_fire`）は新パイプラインに移設し、挙動を維持する

### 6-6. 障害復旧（リコンシリエーション）

| 層 | 内容 | 導入時期 |
|---|---|---|
| **層 1: ローカル駆動ポーリング** | `status='pending'` かつ Session 発行済みで 15 分以上更新の無い行、**および直近 7 日以内に `expired` へ落ちた Session 発行済みの行**を `GET /v1/checkout/sessions/{id}` で照会し、`payment_status='paid'` なら paid 遷移、Session が失効していれば Session 欄をクリアして再発行可能に戻す（行の `expired` 化は `due_at` 超過の cron のみ — §6-4）（expired 行も対象にするのは、期限直前の入金 webhook が完全に欠落したケースを §6-4 の `expired → paid` 救済に繋ぐため）。対象を「自分が把握している行」に限定するため、対象数は当選者数で頭打ちになり Workers のサブリクエスト予算に収まる（全件スイープ方式は既存 cron が予算超過で撤去された前例があり採らない） | 8/26 まで（Phase B） |
| **層 2: イベント sweep** | `GET /v1/events` で取り漏らしを `stripe_events` に補充（走査窓は前回位置から**重ね取り**する — `created` は秒精度で同秒に複数イベントがあり得るため、境界を 1 秒以上戻して取得し、重複は `stripe_event_id` UNIQUE が吸収する）。**Stripe は webhook を最長 3 日間自動再送する**ため、3 日超の全損時のみ必要 | 後日（Phase C） |

**管理画面**は既存の整合エラー一覧を拡張して 3 セクション: ①未処理イベント（`process_status='failed'` で上限到達 + 「再処理」）②決済の整合エラー（`integrity_error IS NOT NULL` + 「解消済みにする」）③滞留（`pending` かつ `due_at` 超過 = cron 停止の兆候 / `effects_status='running'` 10 分超 = stuck / **`expired` なのに対象応募が `accepted/promoted` のまま = 自動辞退の未完了 — 再試行対象**）。

**障害シナリオ別の復旧**: webhook 欠落 → 層 1 が 15 分以内に補正 / Stripe API 障害 → `/pay/:token` は「時間をおいて再度お試しください」を表示。行は pending のまま残るので再クリックで復帰（`due_at` の延長は管理者判断）/ CRM デプロイ失敗・5xx 期間 → Stripe の 3 日間自動再送が吸収 / 反映ロジックのバグ → 修正デプロイ後に管理画面から再処理。

### 6-7. 入金期限・リマインド・枠開放・繰り上げ【CRM 側の責務】

決済リンクを送って終わりにせず、**期限切れによる枠の回収と繰り上げ案内までを CRM で回す**。

| # | 処理 | 内容 |
|---|---|---|
| 1 | **期限設定** | 決済発行時に `payments.due_at` を設定。当選 = 入金締切（8/26）、繰り上げ = 連絡から 48 時間（`promotion_deadline` と同値）。Stripe Session の失効はクリック時発行の最大 24 時間で別管理（§6-1） |
| 2 | **リマインド** | 期限 24 時間前に未決済者へ通知。`payment_notifications.kind='reminder'` の claim で 1 回性を保証 |
| 3 | **期限切れ判定** | 毎分 cron で `status='pending' AND due_at < now` を検出し `expired` へ |
| 4 | **自動辞退 → 枠開放**【裁定済み: 第 2 段階に含める】 | 期限切れの応募を `withdrawn` へ自動遷移し、配席を解放する（応募フォームに「期限までに入金が確認できない場合は自動辞退」と明記済み）。M2 の状態機械に `expire` 相当の遷移を足す。**expired 化と withdraw 遷移は 1 つの処理単位**として扱い、withdraw が未完了の expired 行は検出・再試行の対象とする（§6-6 滞留③ — 配席が永久に解放されない事態を防ぐ） |
| 5 | **繰り上げ案内** | 枠が空いたら補欠順位の上位者へ `promoted` 遷移 + 通知。**繰り上げの実行は管理者の操作**（誰を繰り上げるかは運用判断が入るため自動化しない）。CRM は「空席が出た」ことを整合バッジで知らせる |
| 6 | **繰り上げ後の期限** | `promotion_deadline`（M2 実装済み）を連絡時点 +48 時間で設定し、同じく期限切れで自動辞退 → 次点へ |

**既存資産との対応**: 4 の自動辞退は M2 の状態機械への追加。5 の繰り上げ通知は M3 の通知ウィザード（`promoted` 種別）が実装済み。6 の `promotion_deadline` も M2/M3 で実装済みなので、**新規に要るのは 1〜4 の決済・期限まわり**。

### 6-8. 返金・チャージバック【裁定済み: 自動で選考状態を戻さない】

`charge.refunded` / `charge.dispute.created` を受けたら: ①全額返金なら `payments.status='refunded'`（部分返金は `paid` のまま `refunded_amount` の記録のみ）②`juku_applications` の状態は変更しない ③`integrity_error` に記録して管理画面へ ④LINE 通知はしない（返金は運営が個別に連絡する事象）。

**決済行の解決**: Dispute オブジェクトは PaymentIntent の metadata を継承しないため、`metadata.payment_id` に頼らず **`charge` / `payment_intent` の id → `payments.stripe_charge_id` / `stripe_payment_intent`** で行を引く（返金系イベントの共通解決順: metadata.payment_id → payment_intent id → charge id。どれでも解決できなければイベントを `failed` にして未処理一覧へ）。

理由: 返金の理由（本人都合の辞退 / 運営都合 / チャージバック / 部分返金）で正しい後始末が違い、機械には決められない。席の解放と繰り上げ連鎖を webhook 起点で走らせない — 繰り上げを管理者操作とした §6-7 と同じ論理。`refunded` は有効枠の外なので、必要なら同じ応募へ再発行できる。実装は後日で可（それまでの返金は Stripe ダッシュボードで実行し、CRM 側は記録のみ）。

### 6-9. 診断向け「受講確定か」API（新設）

```
GET /api/juku/entitlement?lineUserId=U...
→ { confirmed: boolean, cohort?: string }
```

- **意味論**: `confirmed` = 「募集設定が存在する**最新の期**に、この `line_user_id` に紐づく `status='confirmed'` の応募があるか」。`cohort` はその期コード。期を跨いだ過去の確定は現行期の開放に影響しない（将来、複数期の照会が要る場合は `cohort` クエリパラメータを足す — 契約の後方互換な拡張）
- 認証: 診断側に発行する**固定トークン**（既存の `admin-export` と同じ Bearer 方式）。CRM の管理 API キーは渡さない
- **トークンの運用契約**: サーバー間通信専用（診断側のブラウザコードに埋めない — 露出したら CRM 側で無効化 + 再発行するローテーション手順を持つ）。CRM はアクセスをログに残すがトークン値はログに書かない
- 返すのは**真偽と期のみ**。応募内容・選考状態・個人情報は返さない（診断側に不要な情報を渡さない）
- レート制限: 既存の `rateLimitMiddleware` を適用
- **位置づけ**: これは purpose 契約 (e)「権限の照会方法」の第 1 号（§6-3-2）。発行型 `juku_tuition` の権限を「受講確定か」の真偽で表現している。購入型を足すときは同じ形で照会口を増やし、実体は `entitlements` テーブルに寄せる（Phase C）

### 6-10. 段階導入（§2-3 の期限との対応）

| Phase | 期限 | 決済まわりの内容 |
|---|---|---|
| **A**（第 2 段階の中核） | 8/21 | 署名検証の書き直し（W2〜W4。W1 は PR #16）→ migration（§6-3 の 5 テーブル + `stripe_events` 拡張）→ Stripe Customer の get-or-create + Session への紐づけ（§6-1・裁定 #16）→ Session 生成 + `/pay/:token` → 記録/反映の分離（§6-5）→ 後続作用（§6-4）→ 期限切れ + 自動辞退 cron（§6-7）→ `{{payment_url}}` 変数 → **entitlement API + 診断向けトークン発行（§6-9 — 入金は 8/21 の当選通知直後から発生し得るため、完全版の自動開放も 8/21 に間に合わせる）** → 選考ボードに決済状態列 + 整合エラー一覧の拡張 |
| **B**（入金締切までの安全網） | 8/26 | リコンシリエーション層 1・入金リマインド・期限延長 / リンク再発行 / 決済取消の管理操作・繰り上げ当選者への発行 |
| **C**（後日） | — | 返金記録（§6-8）・イベント sweep（層 2）・決済一覧 / 商品マスタ UI・購入型（`self_serve`）の購入開始入口と `entitlements` テーブル（裁定 #15） |

**実装前の運用前提**: 本番シークレット `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` を GitHub Secrets SSOT 経由で投入してからデプロイする（fail-closed 化後に未設定だと webhook が全滅するため、**シークレット投入 → デプロイの順**を守る）。

---

## 7. データ契約（診断 → CRM の payload）

M4 実装済みの `juku_diagnosis_results` に入る `payload` の形。**診断側の型をそのまま使うのではなく、CRM が表示に必要な範囲へ絞る**（診断のリファクタで壊れないため）。

```jsonc
{
  "schemaVersion": 1,
  "logicVersion": "2026-07-29-w-d-v2",   // 採点ロジックのバージョン（D4）
  "persona": {
    "typeName": "…タイプ",
    "title": "…", "subtitle": "…", "summary": "…",
    "tags": [{ "tag": "…", "essence": "…", "fit": "…", "watch": "…" }],
    "tension": { "title": "…", "body": "…" },
    "measures": [
      { "label": "学び方", "leftLabel": "…", "rightLabel": "…",
        "readout": "…", "position": 0.35 }   // position は 0〜1 に正規化
    ]
  },
  "topSchools": [                          // 完全版の内容。CRM は運営用に全件保持
    { "name": "…", "fitLabel": "とても合う",
      "matchReasons": ["…"], "mismatchReasons": ["…"], "cautionReasons": ["…"],
      "confirmationQuestions": ["…"] }
  ],
  "answerQuality": {
    "answeredCount": 78, "totalCount": 80,
    "straightLineRate": 0.08, "reverseContradiction": 0, "insincere": false
  },
  "resultEmail": "…",                      // 任意。手動突合（/juku/links）の候補提示にのみ使う（§4-3）
  "resultUrl": "https://…/result/…"        // D7 を実装する場合のみ
}
```

**合意が必要な点**:
- `measures[].position` を **0〜1 に正規化して渡す**（CRM 側 M4 実装は「0〜1 のときのみバー描画、それ以外は readout のみ」という防御になっている）
- `topSchools` は**上位 5 件**（応募フォームの「候補 5 校」に合わせる）
- CRM 管理画面には**常に完全版を表示**する（運営は選考のため全情報が要る）。応募者向けの出し分けは診断側の責務
- **`resultEmail` は移行期の手動突合の候補提示専用**（§4-3 — 自動突合には使わない）。LINE ログイン導入後の受診分では省略してよい
- **保存と削除の要件**: CRM 側スナップショットの閲覧は認証済み staff のみ（既存 juku 権限に従う）。保存期間は応募データと同一ライフサイクルとし、本人からの削除依頼は診断側で受け、**tombstone 配信により CRM 同期が自動で**（紐づけ済みなら解除 +）アーカイブ + payload 消去する（§4-2 取り込み契約 3）。連絡ベースの手動消去は tombstone を配信できない例外時のみ

---

## 8. 全体フロー（確定後の姿）

```
① 応募（LIFF・LINE ID トークン検証）
      → juku_applications 作成（friend 紐づけ）
② 診断案内（応募完了メッセージ内のリンク）
      → 診断受診（LINE ログイン → line_user_id 取得）
      → 結果確定：診断側がスナップショットを保存 → CRM の 6h cron が pull（§4-2）
      → 本人にはプレビュー版を表示（校名は伏せる）
③ 選考（CRM の選考ボード。診断カードを見ながら判断）
      → 当選（accepted）
④ 当選通知（M3 の通知ウィザード）
      → 本文に {{payment_url}}（= CRM の /pay/{token}・期限なしトークン）を展開して送付
      → クリック時: LIFF 本人認証 → Checkout Session を発行して Stripe へ（§6-1）
      → 入金期限は payments.due_at で管理
⑤ 決済完了
      → Stripe webhook（completed / succeeded 系のどれが先着しても同じ）
      → stripe_events に記録 → 反映（単調な paid 遷移。§6-4/§6-5）
      → 後続作用: 受講確定（confirmed）へ自動遷移 + タグ付与 + 完了通知 + cv_fire
      → 遷移できない状態なら integrity_error に記録して警告
⑥ 完全版の開放
      → 診断側が CRM の entitlement API で受講確定を確認
      → 候補 5 校の校名・詳細レポートを開放（アクセスコード不要）
```

---

## 9. 裁定の記録（全論点確定済み）

| # | 論点 | 裁定 | 日付 |
|---|---|---|---|
| 1 | 開放判定の主体 | **診断側**が判定・実行（CRM は entitlement API で真偽のみ返す。§4-1） | 2026-07-30 |
| 2 | 突合キー | **`line_user_id` 一本**。email は候補提示のみで自動では紐づけない（§4-3） | 2026-07-30 |
| 3 | 決済完了 → 受講確定 | **自動**。超過ガードは設けず、遷移不能時は整合エラー記録（§6-4） | 2026-07-29 |
| 4 | 診断側の開発担当 | **ユーザー本人**。診断リポジトリ向け連携仕様書を別 PR で提出（§11） | 2026-07-29 |
| 5 | スコープと期限 | D2（2 段階開放）は募集開始まで、決済は 8/21 まで（§2-3） | 2026-07-29 |
| 6 | 繰り上げ当選者の金額 | **同額**（¥98,000。§6-1） | 2026-07-30 |
| 7 | 銀行振込の併用 | **なし。Stripe のみ** | 2026-07-29 |
| 8 | 決済リンクの方式 | **CRM リダイレクタ**（§6-1。Session 24h 制約のため） | 2026-07-30 |
| 9 | データモデル | **汎用 `payments` + `payment_purposes`**（§6-3） | 2026-07-30 |
| 10 | 期限切れの自動辞退 | **第 2 段階（8/21）に含める**（§6-7） | 2026-07-30 |
| 11 | 診断 → CRM の方式 | **pull**（M4 adapter 開通。§4-2） | 2026-07-30 |
| 12 | 返金の扱い | **自動で選考状態を戻さない**（§6-8）。返金後の再発行は可 | 2026-07-30 |
| 13 | 入金実績の記録先 | **タグ `塾<期>_入金済み` を friend に付与**（§6-4）。タグ体系はダッシュボード仕様書 §5-2 が正 | 2026-07-30 |
| 14 | 入金期限・リマインド・枠開放・繰り上げ案内の責務 | **CRM 側**（§6-7） | 2026-07-29 |
| 15 | 購入型（チケット類）の前提化 | **発行型 / 購入型の 2 類型を purpose 契約として定義**（§6-3-2）。購入型は target = 注文 id で繰り返し購入を許容。購入後の権限付与は handler の標準パターン（entitlements は Phase C） | 2026-07-30 |
| 16 | 支払い方法の保存 | **friend ↔ Stripe Customer を対応表で紐づけ、初回決済から `setup_future_usage` で保存**（§6-1 / §6-3 `stripe_customers`）。2 個目以降の決済ポイントでカード再入力を不要にする。Phase A に含める | 2026-07-30 |

## 10. リスク

| リスク | 影響 | 対応 |
|---|---|---|
| **webhook の欠陥 7 件**（§3-3） | 偽装・リプレイ・サイレント欠落 | W1 は PR #16 で修正済み（マージ待ち）。W2〜W7 は Phase A の冒頭で修正（§6-5） |
| ack 先行 + 反映非同期のため、cron が止まると決済が反映されない | 受講確定が起きない | 層 1 ポーリングが二重の網（§6-6）。管理画面の「滞留」セクションで可視化 |
| **Phase A の実装量が L** | 8/21 の当選連絡に間に合わない可能性 | 退避先: リダイレクタを捨て 24h Session を通知直前に一括発行 + **入金締切を通知翌日に短縮する運用変更**（発動時は再裁定） |
| `/pay/{token}` のトークン漏洩 | 第三者がリンクを開こうとする | **LIFF 本人認証で遮断**（§6-1 — 保存カードのプリフィルを導入する以上、URL 秘匿性に頼らない）。128bit 乱数 + レート制限は多層防御 |
| fail-closed 化後にシークレット未投入でデプロイ | webhook が全滅 | シークレット投入 → デプロイの順を固定（§6-10） |
| **プレビュー版の校名露出**（§3-1 D2） | 応募フォームの告知と実装が食い違う。完全版の価値が失われる | 募集開始までに診断側で出し分けを実装 |
| 採点ロジックの改修（PR #21）でスナップショットが陳腐化 | 選考時に見た内容と本人が見る内容がズレる | `logicVersion` を保存し、差異が出たら管理画面に表示 |
| `response_id` の衝突 | 本人性の食い違う行が同一 externalId で届く | 発生源は D5 の一意化で断つ。lineUserId 変更は全件 integrity 記録（紐づけ済み = スキップ / 未紐づけ = 受け入れ + 再評価 — §4-2 取り込み契約 4）。**未紐づけ行の真の衝突は上書きが起き得るが、integrity 記録から人が検出する（受容残余 — 選考前データのため影響は限定的）** |
| 診断側の LINE ログイン導入前に受診したデータ | 自動突合できない | `/juku/links` の手動突合で吸収（M4 実装済み） |

## 11. 診断リポジトリへの引き渡し（別 PR で提出する連携仕様書の骨子）

診断側の実装はユーザー本人が担当（裁定済み）。`school-fit-diagnosis` 側へ PR で提出する連携仕様書には以下を含める:

1. **§5 の D1〜D7**（LINE ログイン / 2 段階開放 / entitlement 問い合わせ / スナップショット保存 / UUID 化 / CRM 向け一覧 API / 結果 URL）
2. **CRM 向け一覧 API の契約**（pull 裁定を反映）:
   - クエリ: `updatedFrom` / `updatedTo`（**更新時刻ベースの窓** — 実施日時ベースだと後日の再採点・LINE ID 補完・訂正を再取得できない）+ 任意の `lineUserId` フィルタ（adapter の `fetchByUserId` も同一エンドポイントが担う）。省略時は全量（初回同期用）
   - 認証: 管理者トークンとは**別に発行する専用 Bearer トークン**
   - 1 件の形: `{ externalId, lineUserId, takenAt, updatedAt, deleted, payload }`。`payload` は §7 の JSON（`resultEmail` 任意）。**削除・無効化された結果は `deleted: true` の tombstone として返す**（CRM 側は取り込み時にアーカイブへ倒す — 消えた結果に気づけないと選考が古い情報で走る）
   - 並び順とページング【確定】: `updatedAt` 昇順（同時刻は `externalId` 昇順で決定的に）。**窓の境界は inclusive**（`updatedFrom <= updatedAt <= updatedTo`）。**1 レスポンス上限は 500 件**。続きがある場合のみ不透明 `next` カーソルを返す（**カーソルはクエリ条件を内包**し、後続要求はカーソル単独で送る。他パラメータ併送時はカーソル優先）。CRM は `next` が尽きるまで辿る（初回同期は全期間）
   - エラー応答: 401（トークン不正）/ 400（パラメータ不正・無効カーソル。CRM はカーソルを捨てて `updatedFrom` から取り直す）を JSON で返す。5xx のとき CRM は前回成功時刻を据え置いて次回再取得（M4 実装済みの規則）
3. **entitlement API の使い方**（§6-9）: `GET /api/juku/entitlement?lineUserId=U...` + 固定トークン。**サーバー間通信専用**（ブラウザに露出させない）。CRM 不達時は fail-closed（D3）。結果は短時間キャッシュ可（正の結果のみ）
3-2. **プレビュー公開項目の確定【連携仕様書の必須合意項目】**: プレビュー版で見せる項目と件数（persona のどこまで / `strengthTags`・`matchReasons` の件数）を列挙で確定し、**受け入れ条件として「校名を推測できないこと」**（並び順・偏差値帯・所在地等の属性の組み合わせから上位校を特定できない）を含める。本書 §5 D2 は境界（校名・詳細レポート・学校別検討材料は完全版のみ）だけを確定し、項目列挙は連携仕様書で行う
4. **時刻・ID の規約**: `takenAt` / `updatedAt` は ISO 8601（タイムゾーン明示）。`externalId` は新規分 UUID・既存形式もそのまま有効（D5）
4-2. **`updatedAt` の単調性【契約】**: 返却フィールドのいずれか（`lineUserId` / `takenAt` / `deleted` / `payload` の内容）が変わったら `updatedAt` は**必ず前進**する。tombstone 化（`deleted: true`）も前進の対象。前進しない実装は増分同期が訂正・削除を**永久に見逃す**ため契約違反（ダッシュボード仕様書 §5-3 ④ と同型）
5. **削除依頼の運用**: 本人からの削除依頼を診断側で受けたら **tombstone 配信（上記 2）だけで CRM 側は自動消去される**（§4-2 取り込み契約 3）。CRM への連絡は tombstone を配信できない例外時の手動依頼にのみ使う
