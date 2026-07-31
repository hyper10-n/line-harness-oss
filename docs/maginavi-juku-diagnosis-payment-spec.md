# 診断連携・決済フロー 要件定義書（F3 拡張 / F13）

<!-- review-status: P1_CLEARED sha=d2bf211150c0 cycle=juku-pay-20260730T002150 -->
> **📋 Review with Codex ステータス**
> - **状態**: 🟢 P1=0 達成（Round 6 / 2026-07-30。P1 推移: 87 → 30 → 9 → 18 → 4 → 3 — R5/R6 は xhigh。R6 の 3 件はユーザー裁定（軽微は裁定して終了）に基づき全件修正のうえ確定。修正部の再検査は実装要件定義書のループが兼ねる）。**docs/50 v3 の C1〜C8 伝播（v0.9）は差分検査 R1〜R3（xhigh・13 → 2 → 0 = NO_ISSUES_FOUND）で P1=0 確認・sha 更新済み（2026-07-30）**
> - **フェーズ**: 1/2 要件定義書
> - **次のタスク**: **コードを深く精査して実装要件定義書を作成する**
> - **残課題**: P2 9 件（R1 記録 — decision log の残課題欄参照）
## 未確定事項

なし（v0.2 で全論点裁定済み。裁定の全一覧は §9 の表を正とする）。

## 文書情報

> **版**: 0.9（2026-07-30 — 診断側要件定義書 docs/50 v3（school-fit-diagnosis・P1_CLEARED sha=2ae23e8a1de1・創業者承認 2026-07-30）の C1〜C8 伝播: entitlement API を `externalId` キー・3 値 status+basis 契約へ更改（§6-9・C1）、資格喪失の裁定操作を追加（§6-8・C1）、取り込み・データ契約を結果提供 API 契約（不変スナップショット・`jukuApplicationId` 紐づけ・全量 payload）へ更改（§4-2 / §4-3 / §7・C4）、D1〜D7 の失効（§5・C7）、決済完了通知への結果 URL 同梱（§6-4・C6）。契約値（キー・応答形・意味論・期限）の正本は docs/50 — 裁定 #17。v0.8 で R6(xhigh) 裁定反映: 受講料はカード決済のみ（非同期決済と期限設計の非両立を構造で解消）・claim 競合時は決済行に触れない・§10 衝突行の整合 + 受容残余の明文化。ユーザー裁定（軽微は裁定して終了）によりこのラウンドで確定。v0.7 で R5 反映: tombstone 主体の完全統一・lineUserId 変更の全件 integrity 記録・async_payment_failed の Session 解除・繰り上げ取消補償を「未達確実時のみ」に精密化。v0.6 で R4 反映: externalId の更新 / 衝突判別・tombstone 自動処理の主体統一・resultEmail の変更範囲追加・line_user_id 一意性の精密化（再受診許容）・プレビュー境界の要約限定・Session claim の stuck 回収・繰り上げ補償の一般化・sweep 重ね取り・updatedAt 単調性契約。v0.5 で R3 反映: M3/M4 実機との整合（通知フロー 5 手順・§7 形式の表示 parser 更新・単調取り込み・tombstone 反映・externalId 衝突契約）・Session 並行発行の直列化・expired 遅着の ID 一致条件・claim 保証の表現統一。v0.4 で R2 反映: Session 自然失効と入金期限の分離（expired 二義の解消）・entitlement API を Phase A へ・繰り上げ due_at の採番順序確定・PI metadata への purpose/target 複写・購入型の並行収束契約・自動辞退の原子性・支払い方法保存の受け入れ条件化ほか。v0.3 で購入型と支払い方法保存の裁定 #15/#16 を追加。v0.2 で全裁定反映・決済基盤を汎用設計へ改稿。設計調査の全文: 決済基盤設計メモ（analyst 成果物・セッション scratchpad）。Stripe 仕様の主要な制約は一次資料で確認済み）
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
| **第 1 段階** | 募集開始まで | 応募フォーム（LIFF）+ 選考ボード + **診断のプレビュー / 完全版の出し分け**（出し分けの実装は診断側 docs/48 U2 — CRM 側の作業はない。docs/50 §9） | 応募フォームで告知済みの内容。**校名の無条件表示は募集開始前に塞ぐ必要がある** |
| **第 2 段階** | 8/21（当選連絡）まで | 決済リンク発行 + webhook 記録 + 受講確定 + **entitlement API・診断向けトークン発行・診断側との結合検証**（§6-10 Phase A — docs/50 §9 の前倒し） | 当選通知に決済リンクを載せるため。入金は 8/21 直後から発生し得るため、完全版の自動開放の CRM 側前提もここまでに揃える |
| **第 3 段階** | 受講確定後（事象トリガー — 固有の実装期限はない） | 完全版の自動開放（開放の実行は診断側。CRM 側の実装は第 2 段階までに完了済み） | 入金確認後に開く。第 2 段階が動いていれば自然に続く |

**応募 → 選考 → 当落判定までは決済なしで完結する**ため、v1（8/4 頃）に決済を含める必要はない。ただし**プレビュー版の出し分けは診断の公開までに必要**（校名の無条件表示を公開状態に載せない）。診断の公開が募集開始に間に合わない場合は、**応募受付と診断公開を分離して運用できる**（docs/50 §9 — CRM は診断なし縮退で応募受付を開始し、診断公開後に応募済みの全員へ案内を送る。crm-spec §11）。

---

## 3. 現状（調査結果）

### 3-1. 診断側 `school-fit-diagnosis`

Next.js 16 + Supabase（Postgres + Auth）、Vercel デプロイ。
（本表は 2026-07-29 調査時点の記録。以降、診断側は docs/47 / docs/48 / docs/50 で LINE Login・スナップショット保存・結果 URL・結果提供 API の実装が確定し進行中 — §5）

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
   方式: CRM の 6 時間 cron が診断側の結果提供 API（§7）を pull する
         + 選考ビューの表示・手動更新でのオンデマンド個別照会（取り込み契約 4）

② CRM → 診断（開放可否の問い合わせ = entitlement）
   目的: 診断側が完全版を出すかどうか判定する
   方式: 診断が CRM の entitlement API（§6-9）を叩く。キーは externalId（+ jukuApplicationId・lineUserId）、
         応答は 3 値 status（none / confirmed / revoked）+ basis（docs/50 §5-3 契約）
```

**① を push から pull に変更した理由（2026-07-30 裁定）**: M4 で実装済みの取り込み口が pull 型 adapter（`juku-diagnosis-sync.ts` の `fetchByUserId` / `listByDateRange`）で、取得窓の管理・重複吸収（`external_id` の upsert）・自動突合・手動解除の尊重まで動作する状態にある。診断側も一覧 API 1 本で済み（`lineUserId` フィルタで個別照会も同じエンドポイントが担う — §7）、push 案で必要になる失敗時の再送キューが不要（pull は取りこぼしても次回の照会で自然に回復する）。定期取得の鮮度は最大 6 時間遅れだが docs/50 §12 の期限（操作なしで 7 時間以内の選考ビュー表示）を満たし、即時性が要る場面はオンデマンド個別照会（取り込み契約 4。`/juku/links`・選考ビューの「今すぐ同期」）が担う。**契約は docs/50 v3 承認（2026-07-30）で更改された**: 旧案の `updatedAt` 窓・tombstone・`JukuDiagnosisRecord` への `updatedAt` / `deleted` 追加は失効し、作成時刻窓 + 不変スナップショット契約（§7）に置き換わった。adapter の適合改修の具体は Phase 2 で確定する。

**CRM 取り込み側の契約（docs/50 §5-1・C4 で更改 — M4 実装との差分はいずれも変更範囲に含める）**:

1. **表示の §7 対応**: 現行 M4 の診断カードは旧 persona 形（payload 直下の文字列配列）を読むため、**§7 の新 payload（schemaVersion 2 — reading 各カード・synthesis・tension・candidates）に合わせて表示側の parser を更新する**（I/F 未開通でデータ 0 件のため後方互換は不要）
2. **自動紐づけは `jukuApplicationId` の完全一致**: 一致先の応募が存在しない、または応募の現在の `line_user_id` と結果の `lineUserId` が食い違う場合は**自動紐づけせず、未突合プール + integrity 記録**（本人一致検証（docs/50 §4-3）があるため通常は発生しない — 発生自体が異常の信号）。一致先に既存の現在結果がある場合（再受診）は**新結果への自動差し替え**（旧結果は応募参照を維持したまま過去受診へ降格）。手動解除の尊重（解除済みの結果を自動で再紐づけしない）は維持する。紐づけ解除は**現在結果・過去受診の双方**に適用できること
3. **不変スナップショット**: 同一 `externalId` の再受信で**保存内容を変えない**。内容差分を検出した場合は integrity 記録に残す（スナップショット不変契約（§7）の違反シグナル — 人が検出する）。旧契約の「原則更新」「`updatedAt` 単調性」「tombstone 自動処理」は失効（削除の伝播は運用手順 — §7 の保存と削除）
4. **オンデマンド個別照会**: 選考ビューの表示・手動更新の操作で、対象者の最新結果を `lineUserId` 指定の個別照会で取得し反映できること（定期バッチのタイムラグを選考作業に持ち込まない）
5. **封筒メタデータの保存**: `cohort`・`schemaVersion`・`engineVersion`・`datasetVersion`・`respondentDisplayName`・`childGender`・`resultUrl` を保存する（表示・監査・本人への LINE 配信（C6）に使う。`resultUrl` の閲覧は本人の LINE ログイン認可のため staff の閲覧導線には使わない — 運営の閲覧は保存 payload の表示で行う）
6. **応募の `line_user_id` 訂正時**: 紐づけ済み結果の `lineUserId` との不一致を integrity 記録に出す（後始末（解除・差し替え）は運営判断 — docs/50 §4-4）
7. **連携状態の記録**: 取得の成功・失敗を記録し、連携停止を検知できること
8. **定期取得は重なり照会**: `from` は前回の `to` − 5 分、`to` は now − 60 秒以前とする（診断側の作成トランザクションのコミット遅延による取りこぼしを構造的に防ぐ。重なり分の再受信は `externalId` 一意性で無害 — 契約 3 により取り込みコストもゼロ）。インフラ障害の疑義時・復旧後は `from` を広く取った再照会を行う（5 分超のコミット停滞という異常系の回収手段）。オンデマンド個別照会には制約なし
9. **突合成立時の結果 URL 配信（C6a）**: 突合成立時に封筒の `resultUrl` を本人の LINE へ自動送信する（要件の本体は crm-spec §7.3。重複送信の抑止など実現方式は Phase 2）

**この分担にする理由**: 完全版の出し分けはコンテンツ表示の問題なので診断側が実行するのが自然。一方で「受講確定」は選考・決済の結果として CRM にしか存在しない。逆に CRM が完全版データを持って出し分けようとすると、診断のレンダリングを CRM 側に持つことになり破綻する。

### 4-3. 突合キー【裁定 #2 を #17 で更改: `jukuApplicationId` 完全一致 + `lineUserId` 照合】

**自動紐づけは `jukuApplicationId` の完全一致で行い、応募の現在の `line_user_id` と結果の `lineUserId` の一致を検証する**（docs/50 §5-1。§4-2 取り込み契約 2）。

- 初版裁定（§9 #2）の「`line_user_id` 一本」は**兄弟（同一保護者の複数応募）で児童を区別できない**。診断案内リンクのハンドオフトークン（crm-spec §7.6・C3）により受診が応募 ID を保持するようになったため、結果は最初から「どの応募の受診か」を持って届く
- `line_user_id` はアイデンティティの共通鍵として残る（LIFF / LINE Login の同一プロバイダー条件が前提）。役割は「突合キー」から「照合条件」へ変わった — 応募の現在の `line_user_id` と結果の `lineUserId` の食い違いは自動紐づけせず integrity 記録に載せる（紐づけ訂正後の越境防止と異常検知）
- **email 突合は完全に失効**: 結果提供 API は塾応募トークン由来の結果のみを載せ（docs/50 §4-2）、新フローはメールアドレスを取得自体しない（docs/50 §4-3）。`resultEmail` は契約から消滅し、移行期の email 候補提示（旧 §4-3・旧取り込み契約 5）も対象データが存在しないため撤去
- 手動突合（`/juku/links`・UC5）は異常系（`lineUserId` 食い違い・応募不存在）の安全網として維持する。**開放可否は手動紐づけでは決まらず、entitlement の共通照合条件が決める**（§6-9）— 開放は応募の現在の LINE アカウント本人の結果に限られ、**別アカウントの結果の手動紐づけは選考表示のためであり開放の権利は与えない**（docs/50 §5-3。本人の完全版が必要なら本人アカウントでの再受診または診断側の手動 break-glass で対応）

---

## 5. 診断側に必要な実装【失効 — docs/50 v3 へ更改（C7）】

初版の D1〜D7 リストは、診断側の要件定義書 **docs/50 v3（school-fit-diagnosis リポジトリ `docs/50-line-harness-integration.md`。P1_CLEARED・創業者承認 2026-07-30）の成立により失効した**。対応関係:

| 旧 | 帰結 |
|---|---|
| D1（LINE ログイン） | **LINE Login + ハンドオフトークンの設計（docs/50 §4）で置き換え**。受診の開始は発行済みトークン付きリンクのみ（主経路の塾応募トークン = CRM が応募ごとに発行・本人一致検証つき。ほかに診断側管理機能による運営発行トークン経路があり、そちらの受診は CRM 連携の対象外 — docs/50 §4-2）。メールアドレス + パスワード登録は新フローから撤去 |
| D2（2 段階開放）/ D4（スナップショット保存）/ D5（外部 ID 一意化）/ D7（結果 URL） | **診断側 docs/48 で実装**（済みまたは進行中）。プレビュー境界・公開項目の確定は docs/47 / docs/48 / docs/50 の管轄 |
| D3（受講確定問い合わせ）/ D6（CRM 向け一覧 API） | **docs/50 §5〜§6 の契約に置き換え**（entitlement = §6-9 / 結果提供 API = §4-2・§7） |

診断側要件の正本は docs/50 であり、本書は CRM 側の実装要件だけを扱う（§11）。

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

決済ポイント追加で設計が崩れないための統制は、**purpose ごとに次の 6 点 (a)〜(f) を定義する契約**に固定する。追加 = この契約 1 行 + 後続作用 handler 1 エントリ（§6-5 の `Record<purpose, handler>`）で完結し、webhook・リトライ cron・障害復旧の共通部には手を入れない。

| 契約項目 | 発行型（`kind='issued'`）例: `juku_tuition` | 購入型（`kind='self_serve'`）例: 個別相談・願書添削チケット（将来） |
|---|---|---|
| (a) `target_id` の意味 | 既存業務行の id（`juku_applications.id`） | **購入ごとに採番する注文 id**（既存行を指さない） |
| (b) live 一意性 | 部分 UNIQUE が「1 対象 = 有効 1 本」を保証（二重発行防止が仕様） | target が購入ごとに一意なので UNIQUE は干渉しない = **同一人物の繰り返し購入が仕様として成立**。裏返しに二重注文を DB では防げないため、**「同一 (friend, purpose) に未払いの注文があれば新規採番せず再利用し、並行した購入開始要求も 1 本に収束させる」ことを購入開始 API の契約とする**（連打・戻る・並行タブの対策。収束の機構は Phase 2 — 例: `status='pending'` 限定の部分 UNIQUE、または claim 行方式） |
| (c) 開始経路 | 管理側が発行し `{{payment_url}}` で送付 | 本人起点（リッチメニュー → LIFF → 購入開始 API → §6-1 のリダイレクタ機構に合流） |
| (d) 決済手段 | **カードのみ**（非同期決済は期限設計と両立しないため — §6-1） | purpose ごとに定義（非同期手段を許す場合は期限との整合を purpose 契約で定める） |
| (e) 後続作用 | 状態遷移 + タグ + 通知 + cv_fire（§6-4） | **entitlement（権限・チケット残数）の付与** + タグ + 通知 + cv_fire |
| (f) 権限の照会 | §6-9 の entitlement API（応募単位の 3 値照会 — 照会口の第 1 号） | 将来の `entitlements` テーブル + 照会 API（Phase C。今は作らない） |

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
| (c) 決済完了通知 | `payment_notifications` の `UNIQUE(payment_id, kind)` で claim → push → resolve の 3 手。`sending` 残留は**自動再送せず**管理画面へ（LINE push は取消不能のため。既存 juku 通知と同じ運用）。**本文には、CRM が当該応募の診断結果を取り込み済みの場合に限り結果 URL（封筒 `resultUrl` — §7）を同梱し、完全版の開放を伝える**（未取り込みなら同梱なしで通知する — docs/50 C6。取り込みを待って通知を遅らせない）。**(a) が遷移せず `integrity_error` になった場合（withdrawn 競合等）は (c) を自動送信せず**、整合エラー解消（人の判断）に含める — 受講確定していない相手に確定・開放の案内を送らない |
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

**受講資格喪失の裁定操作（C1 の前提 — 2026-07-30 追加）**: 全額返金・チャージバック・確定後辞退が「受講資格の喪失」に当たるかは運営の業務判断であり、本節の方針どおり自動判定しない。**運営が資格喪失と裁定した事実を、当該応募の状態として記録できる操作を設ける**こと。entitlement（§6-9）はこの記録を `revoked` として写像する（部分返金で資格維持なら `confirmed` のまま）。操作の実現方式（状態の置き場・画面・整合エラー解消フローとの関係）は Phase 2 で確定する。**段階配置は Phase A（8/21 — §6-10。docs/50 C1 の期限前倒しは裁定操作を含む C1 全体に適用される）**: Phase A では**最小形（資格喪失の裁定を記録する操作 + entitlement への `revoked` 写像）**まで実装し、運用画面の拡充（返金記録との統合・整合エラー解消フローとの接続）は Phase B 以降でよい。

### 6-9. 診断向け entitlement API（新設）【docs/50 §5-3 契約へ更改 — 2026-07-30・C1】

```http
GET /api/juku/entitlement?externalId=<スナップショットUUID>&jukuApplicationId=<応募ID>&lineUserId=U...
Authorization: Bearer <診断側に発行する固定トークン>
```

```jsonc
// 200
{ "status": "none" | "confirmed" | "revoked",
  "basis": "result" | "application",
  "cohort": "202610" | null,
  "jukuApplicationId": "…" | null }
```

- **主キーは `externalId`（結果スナップショット ID）**。旧契約の `lineUserId` キーでは兄弟（同一保護者の複数応募）で児童を区別できず、`jukuApplicationId` 単独では誤紐づけ解除が開放判定に反映されない。`externalId` なら CRM が持つ「この結果はどの応募に紐づいているか」の正本をそのまま判定に使え、突合・解除・差し替えのすべてが自動で開放可否に波及する
- **判定基準（basis）**: CRM がこの `externalId` を取り込み済みなら結果の紐づけで判定し `basis: "result"`。未取り込み（未知）の場合に限り、リクエストの `jukuApplicationId` による応募状態の**暫定判定**で `basis: "application"`（受診直後・取り込み前の入金済み応募でも完全版が開く経路。取り込み後は result 基準が常に優先され、診断側の同期で収束する）
- **共通の照合条件（両 basis に適用）**: 受講確定の判定に加え、**判定基準の応募の現在の `line_user_id` がリクエストの `lineUserId` と一致すること**（不一致は `none`）。CRM 側で応募の LINE 紐づけが訂正された場合に、旧アカウントが旧トークン・訂正前に紐づけ済みの旧結果を経由して完全版を開く越境を防ぐ。運営が本人確認のうえ別アカウントの結果を応募へ手動紐づけした場合（UC5 の例外運用）も、開放の権利は与えない（§4-3）
- **status の意味論（履歴で定義）**: `confirmed` = 判定基準の応募（結果が現在紐づく応募。過去受診への降格を含む。basis=application では指定応募）が受講確定している / `revoked` = **一度 confirmed になった後に**受講資格を失った（全額返金・チャージバック・確定後辞退 — §6-8 の裁定操作の写像。**部分返金で資格維持なら `confirmed` のまま**）/ `none` = それ以外すべて（未確定・落選・入金前辞退・紐づけなし・両キーとも未知）
- 未知の ID にも `none` を返す（存在を漏らさない）。応答に応募内容・選考状態・氏名は含めない。`revoked` は全額返金とチャージバックを区別しない（区別が要る監査は CRM 側の決済記録で行う）
- 認証: 診断側に発行する**固定トークン**（既存の `admin-export` と同じ Bearer 方式）。CRM の管理 API キーは渡さない
- **トークンの運用契約**: サーバー間通信専用（診断側のブラウザコードに埋めない — 露出したら CRM 側で無効化 + 再発行）。**定期ローテーションは新旧 2 世代の併存で無停止に行えること**（docs/50 §10 — 3 系統の秘密（ハンドオフ共有秘密・結果提供 API・entitlement）共通の要件）。CRM はアクセスをログに残すがトークン値はログに書かない
- レート制限: 既存の `rateLimitMiddleware` を適用。応答は `Cache-Control: no-store`（docs/50 §10）
- **位置づけ**: これは purpose 契約 (f)「権限の照会」の第 1 号（§6-3-2）。発行型 `juku_tuition` の権限を応募単位の 3 値で表現している。購入型を足すときは同じ形で照会口を増やし、実体は `entitlements` テーブルに寄せる（Phase C）
- 旧契約（`lineUserId` キー・`{ confirmed, cohort }` 2 値・「最新の期」意味論）は docs/50 v3 承認で失効（裁定 #17）。**契約値の変更は診断側（docs/50）との裁定を経る**

### 6-10. 段階導入（§2-3 の期限との対応）

| Phase | 期限 | 決済まわりの内容 |
|---|---|---|
| **A**（第 2 段階の中核） | 8/21 | 署名検証の書き直し（W2〜W4。W1 は PR #16）→ migration（§6-3 の 5 テーブル + `stripe_events` 拡張）→ Stripe Customer の get-or-create + Session への紐づけ（§6-1・裁定 #16）→ Session 生成 + `/pay/:token` → 記録/反映の分離（§6-5）→ 後続作用（§6-4）→ 期限切れ + 自動辞退 cron（§6-7）→ `{{payment_url}}` 変数 → **entitlement API（§6-9 の更改契約）+ 受講資格喪失の裁定操作（§6-8 — 最小形）+ 診断向けトークン発行 + 診断側との結合検証（入金は 8/21 の当選通知直後から発生し得るため、完全版の自動開放も 8/21 に間に合わせる — docs/50 §9・C1）** → 選考ボードに決済状態列 + 整合エラー一覧の拡張 |
| **B**（入金締切までの安全網） | 8/26 | リコンシリエーション層 1・入金リマインド・期限延長 / リンク再発行 / 決済取消の管理操作・繰り上げ当選者への発行・**受講資格喪失の裁定操作の運用画面拡充（§6-8 — 最小形は Phase A）** |
| **C**（後日） | — | 返金記録（§6-8）・イベント sweep（層 2）・決済一覧 / 商品マスタ UI・購入型（`self_serve`）の購入開始入口と `entitlements` テーブル（裁定 #15） |

**実装前の運用前提**: 本番シークレット `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` を GitHub Secrets SSOT 経由で投入してからデプロイする（fail-closed 化後に未設定だと webhook が全滅するため、**シークレット投入 → デプロイの順**を守る）。

**8/21 に間に合わない場合の暫定**: 診断側の手動 break-glass 開放で代替する（docs/50 §2・§9 — 期間と件数を運用レポートで管理。CRM 側の作業ではないが、前倒しの安全弁として合意済み）。

**C5（前提依存の確認 — docs/50。変更依頼なし）**: 診断側は受講確定の**真正性**（webhook 署名検証の fail-closed — §6-5）と**完全性**（再送・一時失敗を経ても最終的に受講確定へ反映される再試行安全性 — §6-4〜§6-6）を本連携の前提として依存する。実現方式は本書で定義済みであり、その実装完了が entitlement 提供開始の前提となる。

---

## 7. データ契約（診断 → CRM の結果提供 API）【docs/50 §5-1・§5-2 契約へ更改 — 2026-07-30・C4】

M4 実装済みの `juku_diagnosis_results` に入るデータの契約。**契約の正本は docs/50 §5-1（封筒）・§5-2（payload）**であり、本節はその CRM 側の写しである（食い違いが見つかったら docs/50 を正とし、変更は診断側との裁定を経る）。

**エンドポイント**:

```http
GET /api/integrations/juku/results?from=<ISO8601>&to=<ISO8601>&cursor=<opaque>&limit=<1..100>
GET /api/integrations/juku/results?lineUserId=U...
Authorization: Bearer <固定トークン>
```

**契約（一覧）**:

| 項目 | 規定 |
|---|---|
| 対象 | 新フローの主回答者スナップショットのうち**塾応募トークン由来の全件**（運営発行トークン由来の受診は含めない — docs/50 §4-2） |
| 範囲 | `from` 以上・`to` 未満（**スナップショット作成時刻**）。`to` 省略時は上限なし（サーバ側の丸めなし — 取得側が §4-2 契約 8 の重なり照会で安全域を作る） |
| 順序 | （作成時刻, `externalId`）の昇順。カーソルは位置を固定するため、走査中に追加された行も位置より後なら漏れない |
| ページング | 応答は `{ "items": [...], "nextCursor": "..." \| null }`。`nextCursor` が null で終端。`limit` 既定 100 |
| 冪等 | 同一 `externalId` の内容は不変（**スナップショット不変契約**）。リトライ・ページ重複・重なり照会による再受信は `externalId` の一意性で無害化できる |
| 個別照会 | `lineUserId` 指定時は該当ユーザーの全結果（新しい順・同一封筒）。最新判定・差し替えは CRM 側の責務 |
| エラー | 無効 cursor・無効パラメータ = 400 / 認証失敗 = 401 / レート超過 = 429（`Retry-After` 付き）/ 5xx = リトライ可 |
| キャッシュ | `Cache-Control: no-store` |

**1 件の封筒**:

```jsonc
{
  "externalId": "…",            // 結果スナップショット ID（UUID）。CRM 側で一意キーになる
  "lineUserId": "U…",
  "jukuApplicationId": "…",     // 自動紐づけのキー（§4-3）
  "cohort": "202610",
  "takenAt": "2026-08-05T10:23:00+09:00",
  "schemaVersion": 2,
  "engineVersion": "…",         // 採点エンジンのバージョン（docs/48 §4-1 の保存値）
  "datasetVersion": "…",
  "respondentDisplayName": "…", // LINE プロフィールの表示名。突合確認（UC5）の手がかり
  "childGender": "girl" | "boy",
  "resultUrl": "https://…/r/…", // LINE 配信（C6）に使う
  "payload": { /* 下記 */ }
}
```

**payload（全量 — 創業者裁定 2026-07-30）**:

```jsonc
{
  "reading": {
    "childCards":  [ { "title": "…", "body": "…", "quote": { "questionText": "…", "answerLabel": "…" } } ],
    "familyCards": [ /* 同構造 */ ],
    "cautionCards": [ { "title": "…", "body": "…", "subject": "child" | "family" | "neutral" } ],
    "highlightChoices": [ "…" ],          // 重視選択 0〜3 件（表示ラベル）
    "synthesis": "…" | null,
    "tension": { "title": "…", "body": "…" } | null,
    "coverage": "…"
  },
  "candidates": [                          // 上位 5 件（5 未満は実数）
    { "rank": 1, "schoolName": "…", "fitScore": 0.78, "fitLabel": "…",
      "reasonText": "…", "cautions": [ "…" ], "questions": [ "…" ] }
  ],
  "rawAnswers": { "<question_id>": 3, /* 80 問の生回答（1〜5） */ },
  "importanceChoiceIds": [ "…" ],          // 重視選択の ID（0〜3 件）
  "zipcode": "…" | null,
  "maxCommuteMinutes": 30 | null,
  "answerQuality": { "guardPassed": true, "answeredCount": 80, "totalCount": 80 }
}
```

**契約の要点**:

- **全量裁定（創業者 2026-07-30）**: 読み解き全量・候補校（校名・fitScore 数値・理由・注意点・確認質問）・80 問の生回答・重視選択・郵便番号・通学上限を受け取り保持する（v2 の「生回答・数値スコアは渡さない」制限は撤廃 — crm-spec §8.3 の改訂（C8）と対）。**メールアドレスは新フローで取得自体をしない**ため含まれない（`resultEmail` は契約から消滅 — §4-3）
- **旧 §7 形（schemaVersion 1・`logicVersion`・`persona`・`topSchools`）は失効**。旧 FamilyPersona 系（家庭像タイプ名・動物型・4 ものさし measures）は新アウトプットに存在しない（見出しは synthesis と tension で組み直す — crm-spec §7.3.2（C2））。表示側 parser の更新は §4-2 契約 1
- 保存した全量には、権限のある運営が管理画面から**常に到達できる**こと（選考のため全情報を確認できる — データを間引かない）。生回答の見せ方・置き場は画面設計（Phase 2）の判断。fitScore 数値は表示しない（crm-spec §7.2.2 の確定判断 — 保持はする）。応募者向けの出し分けは診断側の責務
- 品質ガード該当の回答は診断側で受診が成立しない（docs/48 §6-2）ため、届く結果は全件ガード通過済み。`guardPassed` は契約の自己記述として残る
- 認証トークンは新旧 2 世代の併存で無停止ローテーションできること。**トークン値・payload 本文をアプリケーションログに出力しない**（docs/50 §10）
- **保存と削除の要件**: CRM 側スナップショットの閲覧は認証済み staff のみ（既存 juku 権限に従う）。保存期間は応募データと同一ライフサイクル。**診断側のアカウント削除は CRM 側の複製を自動では消さない** — 削除要請時の運用手順に「CRM 側複製の削除」を含める（docs/50 §10。旧契約の tombstone 自動消去は失効 — §4-2 契約 3）

---

## 8. 全体フロー（確定後の姿）

```
① 応募（LIFF・LINE ID トークン検証）
      → juku_applications 作成（friend 紐づけ）
② 診断案内（応募完了メッセージ内のリンク — 応募ごとのハンドオフトークン付き。crm-spec §7.6・C3）
      → 診断受診（LINE ログイン + 本人一致検証 → line_user_id・jukuApplicationId を保持）
      → 結果確定：診断側がスナップショットを保存し、本人には応募版（校名は伏せる）を完了画面で即時表示（docs/50 §3）
      → CRM の 6h cron + オンデマンド個別照会が pull（§4-2・§7）→ jukuApplicationId で自動突合
      → 突合成立時に結果 URL を本人の LINE へ自動送信（C6a — crm-spec §7.3）
③ 選考（CRM の選考ボード。診断カードを見ながら判断）
      → 当選（accepted）
④ 当選通知（M3 の通知ウィザード）
      → 本文に {{payment_url}}（= CRM の /pay/{token}・期限なしトークン）を展開して送付
      → クリック時: LIFF 本人認証 → Checkout Session を発行して Stripe へ（§6-1）
      → 入金期限は payments.due_at で管理
⑤ 決済完了
      → Stripe webhook（completed / succeeded 系のどれが先着しても同じ）
      → stripe_events に記録 → 反映（単調な paid 遷移。§6-4/§6-5）
      → 後続作用: 受講確定（confirmed）へ自動遷移 + タグ付与 + 完了通知（結果を取り込み済みの場合のみ結果 URL 同梱 — §6-4 (c)）+ cv_fire
      → 遷移できない状態なら integrity_error に記録して警告
⑥ 完全版の開放
      → 診断側が CRM の entitlement API を照会（externalId キー・3 値 status+basis — §6-9）
      → status=confirmed で候補 5 校の校名・詳細レポートを開放（アクセスコード不要。
        revoked は完全版失効・応募版の閲覧は残る — 診断側の同期は docs/50 §6）
```

---

## 9. 裁定の記録（全論点確定済み）

| # | 論点 | 裁定 | 日付 |
|---|---|---|---|
| 1 | 開放判定の主体 | **診断側**が判定・実行（CRM は entitlement API で応募単位の状態を返す。§4-1。応答形は #17 で 3 値 status+basis へ更改） | 2026-07-30 |
| 2 | 突合キー | **`line_user_id` 一本**。email は候補提示のみで自動では紐づけない → **#17 で更改**: 自動紐づけは `jukuApplicationId` 完全一致 + `lineUserId` 照合。email 突合は完全失効（§4-3） | 2026-07-30 |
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
| 17 | 診断⇔CRM 連携契約の更改（C1〜C8 伝播） | **診断側要件定義書 docs/50 v3（P1_CLEARED・創業者承認）を連携契約の正本とする**: entitlement は `externalId` キー・3 値 status+basis（§6-9・C1）、結果提供は不変スナップショット・作成時刻窓・`jukuApplicationId` 紐づけ・全量 payload（§4-2 / §4-3 / §7・C4）、D1〜D7 は失効（§5・C7）、決済完了通知に結果 URL 同梱（取り込み済みの場合のみ — §6-4・C6）、資格喪失の裁定操作（§6-8・C1）。**契約値（キー・応答形・意味論・期限）を CRM 側で変えたい場合は診断側へ差し戻して docs/50 の改訂裁定を受ける** | 2026-07-30 |

## 10. リスク

| リスク | 影響 | 対応 |
|---|---|---|
| **webhook の欠陥 7 件**（§3-3） | 偽装・リプレイ・サイレント欠落 | W1 は PR #16 で修正済み（マージ待ち）。W2〜W7 は Phase A の冒頭で修正（§6-5） |
| ack 先行 + 反映非同期のため、cron が止まると決済が反映されない | 受講確定が起きない | 層 1 ポーリングが二重の網（§6-6）。管理画面の「滞留」セクションで可視化 |
| **Phase A の実装量が L** | 8/21 の当選連絡に間に合わない可能性 | 退避先: リダイレクタを捨て 24h Session を通知直前に一括発行 + **入金締切を通知翌日に短縮する運用変更**（発動時は再裁定） |
| `/pay/{token}` のトークン漏洩 | 第三者がリンクを開こうとする | **LIFF 本人認証で遮断**（§6-1 — 保存カードのプリフィルを導入する以上、URL 秘匿性に頼らない）。128bit 乱数 + レート制限は多層防御 |
| fail-closed 化後にシークレット未投入でデプロイ | webhook が全滅 | シークレット投入 → デプロイの順を固定（§6-10） |
| **プレビュー版の校名露出**（§3-1。旧 D2） | 応募フォームの告知と実装が食い違う。完全版の価値が失われる | 募集開始までに診断側で出し分けを実装（docs/48 U2 — サーバー側出し分け。§5） |
| 採点ロジックの改修でスナップショットが陳腐化 | 選考時に見た内容と本人が見る内容がズレる | `engineVersion` / `datasetVersion`（§7 封筒）を保存し、差異が出たら管理画面に表示 |
| 同一 `externalId` の内容差分受信 | スナップショット不変契約（§7）の違反 = 診断側の異常の信号 | 保存内容は変えず integrity 記録に残して人が検出する（§4-2 取り込み契約 3）。`externalId` は新フローのスナップショット ID（UUID — docs/48）のため衝突リスク自体は構造的に解消済み（旧 D5 の懸念は失効） |
| 応募の `line_user_id` 訂正後の旧トークン・旧結果 | 旧アカウントが訂正後の応募の権利で完全版を開く越境 | entitlement の共通照合条件（§6-9）が両 basis で遮断。紐づけ済み結果との不一致は integrity 記録に出し、後始末は運営判断（§4-2 取り込み契約 6） |
| 診断側 LIFF 化（docs/51）で案内リンクの最終 URL 形が変わる見込み | F6 の案内リンク実装が待ちになる | トークン契約（crm-spec §7.6・C3）は不変。確定値は診断側 Phase 2 から連絡を受けて反映する |

## 11. 診断リポジトリへの引き渡し【完了 — docs/50 が連携契約の正本（C7）】

連携仕様書は診断側リポジトリで **docs/50 v3**（`school-fit-diagnosis` リポジトリ `docs/50-line-harness-integration.md`）として成立し、P1_CLEARED（sha=2ae23e8a1de1）・創業者承認済み（2026-07-30）。本節にあった旧骨子（§5 D1〜D7 参照・`updatedAt` 窓・tombstone・`resultEmail` を含む旧契約案）は役目を終えて失効した。

- **契約の正本は docs/50**。キー・応答形・意味論・期限を CRM 側で変えたい場合は診断側へ差し戻して docs/50 の改訂裁定を受ける（両リポジトリの契約食い違いを作らない — 裁定 #17）
- CRM 側に取り込んだ契約の写し: entitlement = §6-9 / 結果提供 API・封筒・payload = §4-2・§7 / ハンドオフトークン = crm-spec §7.6（C3）/ 個人情報 = crm-spec §8.3（C8）
- 診断側の LIFF 化（docs/51・診断側 Phase 2）で案内リンクの最終形（LIFF URL）と共有秘密の受け渡し手順が確定次第、連絡を受けて反映する（トークン契約自体は不変）
