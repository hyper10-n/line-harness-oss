# 決済実装 レビューゲート findings（2026-07-31・Codex 上限のため Claude 異種代替）

対象: `git diff ceb5a12..HEAD`（保全コミット 0ba04ac）。レビュアー: payment-gate-claude（Opus・標準観点）+ payment-gate-redteam（敵対）+ 補助監査 2 本（テスト健全性・web/juku）。

## 修正が要る実バグ（implementer へ — 優先順）

### 導入前データによる誤警告（本番初日にユーザー可視・最優先）
- **[P2→要判断P1] juku.ts:1009 `unpaidConfirmWarning`**: `status='confirmed' && payment?.status!='paid'` に「F13 導入前の confirmed 応募」の除外がない。056 に既存 confirmed への payments backfill も無いため、**F13 以前に確定した応募が全件「⚠未入金で確定」になる**。選択可能 cohort に F13 前の confirmed が実在すれば P1。→ 除外条件（payment 行が存在する応募のみ警告 / cohort が F13 以降）を追加
- **[P2→要判断P1] juku.ts:1010 `entitlementAdjudicationPending`**: `entitlement_revoked_at` は新規列で全行 NULL のため、**過去に確定→辞退まで進んだ応募がすべて「裁定待ち」になり、detail-panel の破壊的操作「受講資格を失わせる」ボタンが一斉表示**。→ F13 以降 / entitlement 対象応募に限定

### 金銭直結
- **[P2] juku.ts:4556 / payment-issue.ts:42 `normalizeDueAt` が過去日を拒否しない**: 当選通知で年を打ち間違えると**発行直後に失効した ¥98,000 リンクを期の全当選者に push**。UI（notification-steps.tsx:347 の date input）にも `min` なし。→ サーバで「due_at > now」を検証（400）+ UI に min
- **[P2] detail-panel.tsx:229 / payments.ts:997 期限延長が単調増加を検査しない**: 確認文言は「延長・既存 URL は使える」なのに**短縮方向に打てて生きた決済を即時失効**できる。→ サーバで `new_due_at > 現 due_at` を CAS 条件に

### 副作用・整合
- **[P2] juku.ts:1415 `GET /api/juku/applications/:id`（requireRole 無し）が syncOnDemandForView で外部 HTTP + DB 書き込み**: 読み取りロールが GET で副作用・Cookie 認証 GET で CSRF 誘発（`<img src>`）成立。→ オンデマンド照会は POST 化 or requireRole 追加
- **[P2] integrity-error-list.tsx:573 React key 重複**: diagnosis の integrity/intake/send の 3 リストが同一 `juku_diagnosis_results.id` を key に使い、integrity と送信滞留を同時に持つ受診で片方が描画されず busyId も両方無効化。→ key にセクション prefix

### テスト不足（緩和ではなく穴 — 追加推奨）
- **[P2] 金銭直結の db 読み取り関数が実 SQL 未検証**（worker 層が全面モックのため）: `getLivePaymentByTarget`（重複入金防止・status IN 除外）・`getPaymentByChargeId`（返金行解決・複数マッチの最新選択）・`getPaymentByPaymentIntent`/`getPaymentByStripeSessionId`・`countPaidPaymentsForCohort`（KPI8 の JOIN/DISTINCT）。→ packages/db/test/payments.test.ts に実 SQLite テスト追加（最優先）
- **[P3] `runStripeEventApply`（毎分 tick バッチ本体）がどのテストからも未実行** — 予算消費・deferred/recovered 集計が未検証
- **[P3] effects の例外分岐**（attachPaidTag/fireConversion の catch → retryable・friend_id NULL スキップ）・payment-expiry の `toMatchObject` が capped/budgetDeferred を未検証

## P3（改善・landmine — 余力で）
- juku.ts:1408 detail の toBoardRow が paymentContext 無し → payment 常に null・警告常に true（現状 web は読まないが landmine）
- diagnosis の guardPassed 判定がクライアント（!==true）とサーバ（===false）で逆方針 — 取りこぼしの疑い
- dashboard/page.tsx:264 `paymentTagIds.paid` を無防備参照 → ローリングデプロイ中の旧 worker 応答で TypeError（integrity-error-list は optional 吸収済みで不揃い）
- notification-logic.ts:70 FORBIDDEN に payment_url 未追加（落選/補欠で使うとテスト送信まで気づけない・他キーは先回りガードあり）
- juku.ts:4551 paymentDueAt が 3 hash 未参入（テスト→締切変更→本送信がサーバ素通り・クライアント invalidateTest で防御済み）
- diagnosis-card.tsx:249 同名タイトルで key 重複（index キーで足りる）
- juku.ts:2304 GET /api/juku/integrity が requireRole 無し（既存）に決済金額・target/Stripe id・通知失敗理由を追加 — 閲覧が viewer に開いている

## redteam（敵対）— P1 3 件すべて採用（金銭損失・確定）

> **修正順序の必須制約（両レビュアー確認）**: RT1 は RT-P2「予算 300 枯渇」とセットで入れる。RT1 単独だと予算枯渇で層 1 が走らない tick に session_checked_at が進まず**辞退が恒久停止 → 配席デッドロック**（§9 の目的を無効化）。金銭損失を配席放置に置換するだけになる。予算再導出（層 1・reconcile 優先確保・最悪合計 ≤300）と一体で。

- **[P1-RT1] 自動辞退が層 1 の救済「成功」を見ていない**（payments.ts:1077 `listPaymentsForAutoWithdraw`）: 条件に `session_checked_at` が無く、reconcile が 429/5xx で 20 分照会失敗し続けても、猶予窓経過で辞退が実行される → **¥98,000 入金済みが withdrawn・配席解放**。decision log の「tick 内先行」は*実行順*保証で*成功*保証ではない。→ 辞退条件に `stripe_session_id IS NULL OR session_checked_at > expired_at` を追加
- **[P1-RT2] C6a 候補窓が本人不一致行に恒久占有される**（juku-diagnosis-sync.ts:608 / RESULT_URL_SENDABLE が integrity_error を除外しない）: 不一致行 5 件が `received_at ASC LIMIT 5` の先頭に居座り、正当な入金者の結果 URL が永久に届かない + 毎分 CAS なし UPDATE churn + 結果不明一覧にも出ない。→ `RESULT_URL_SENDABLE` に `integrity_error IS NULL` を追加
- **[P1-RT3] due_at 前倒し + 生き残り Session で「入金だけ成立」**（extendPaymentDueAt に単調性なし・Session expires_at は作成時のみクランプ）: 締切を誤って前倒し → expired → 自動辞退 → **旧 Session は元期限まで開いたまま** → 本人が支払うと paid 成立するが withdrawn で effects 落ち → **¥98,000 回収・席なし・通知なし・integrity 1 行のみ**。web/juku review の #4/#5 を包含し深化。→ (a) /extend で `dueAt <= 現 due_at` を 400 拒否 (b) 短縮を許すなら Session expire を同一操作に (c) issuePayment は live 行と dueAt 不一致時に明示エラー（黙って捨てない）

### redteam P2（採用）
- **[P2-RT1] paid 経路に livemode 検証なし**（payment-webhook.ts:344）: §5④「livemode は記録のみ」裁定済みだが、**防御多重として equality チェックを追加**（キーの livemode を Customer 解決で既に導出済み — 1 行。裁定は「環境分離の正は署名検証」の意で、追加ガードは両立）
- **[P2-RT2] 共有予算 300 の枯渇で後段ジョブ全滅**: 各ジョブ最大消費の合計 905・apply+effects で 320>300 に達し層 1/辞退/リマインド/C6a が走らない。倒れる向きは安全側だが「webhook 欠落 15 分補正」要件が無音で破れる。→ **判断 #19 の件数上限を最悪合計 ≤300 になるよう再導出**（RT1 修正で辞退も session_checked 依存になり安全側は担保。reminder/C6a の枯渇を減らす）
- **[P2-RT3] cv_fire 多重発火の根拠（受け手 dedup）が実在しない**（event-bus に payment_id/dedup 実装ゼロ）: (d) 失敗・stuck 再走・返金ガード再走で automation/outgoing webhook が最大 5 回再発火 → automation 経由 LINE が入金者へ重複。→ **(d) を payment 行の `cv_fired_at` ガードで at-most-once 化**（claim の at-least-once に発火だけ 1 回性を足す）
- **[P2-RT4] stuck 回収と実行中 worker の二重走行**（recoverStuckPaymentEffects が running→failed 後、元 worker 完走の resolve が 0 行破棄）: RT3 と合わせ (d) 重複。→ RT3 の cv_fired_at ガードで併せて解消

### redteam P3（余力で）
- claim 敗者が勝者の expire 寸前 URL を掴む窓 / recoverStaleSessionRequest が expire 失敗でも snapshot 破棄（実害は Stripe 孤児 Session のみ）/ send-link が accepted+dueAt なしで必ず 400（運用行き止まり）

### redteam「壊せなかった」確認
署名検証・受信冪等・Session 5 段 CAS・markPaymentPaid 3 段・通知台帳 UNIQUE + failed 限定再 claim・取消補償の二重 NOT EXISTS・entitlement 2 世代ブラインド・/pay の順序・C6a 兄弟行汚染（部分 UNIQUE が固定）

## payment-gate-claude 本体（標準観点）— P1=0 / P2 9 / P3 6

決済コアは P1 なし（CAS・二重課金防止・署名 W1〜W4・entitlement 2 世代・時刻 9h ずれ・LIFF ID 閉塞をコードで確認）。P2:
- **[P2-C1] payments.ts:1002 extendPaymentDueAt の batch が巻き戻らない**（RT3 と同根）: route 事前チェックと batch の間に pending を外れると payments 0 行なのに promotion_deadline だけ更新 → docstring が防ぐと明言する「画面と辞退の締切食い違い」が残る。→ 単調性 + 一貫性を CAS で（RT3 とまとめて修正）
- **[P2-C2] payment-effects.ts:312 (c) と C6a の判定主語が割れる**（RT2 と関連）: (c) は「診断行 lu == 決済 friend lu」、C6a は「応募現在 lu == 診断行 lu」。§11-8 訂正で割れ、C6a が拒否する行を (c) が送り 'sent' 固定で恒久除外。→ 判定主語を C6a と統一
- **[P2-C3] payment-effects.ts:436 recordPaymentIntegrityError が上書き**: 複数 note の最初（調査起点）が消える。→ 追記 or 最初を保持
- **[P2-C4] payments.ts:1387 resolvePaymentNotification 第 2 文が resolve 0 行でも発火**: 別経路確定済みでも C6a 抑止だけ立つ。→ 条件連動
- **[P2-C5] payments.ts:894 resetPaymentEffects(held) が status 無条件**: refunded+held を pending に戻すと claim（paid 必須）永久に取れず一覧から消失。→ status ガード
- **[P2-C6] juku-notifier.ts:662 isSendable false + revoked で新規発行行が滞留**: pending live のまま URL 誰にも届かず due_at まで放置。→ revoked 事由の補償を分ける
- **[P2-C7] payment-effects.ts:533 オンデマンド再読に ORDER BY なし**: readGated と行選択が割れる（複数非 superseded の異常時）。→ ORDER BY taken_at DESC LIMIT 1 統一
- **[P2-C8] payment-effects.ts:110 confirmed.interrupted が integrityNotes を捨てる**: 返金割り込み前の事由が落ちる。→ note 併合
- **[P2-C9] payments.test.ts:751 延長不可テストが promotion_deadline 不動を assert していない**: P2-C1 を素通し。→ assert 追加

P3（余力/PR 残課題）: stripe events の friend_id フィルタ恒久空（呼び出し元なし）/ setStripeEventPaymentId デッドコード / sync-secrets.sh の trap なし（平文 secrets 残置）/ claim 敗者の revoked 再確認なし / 優先枠上限の未可視化（console.warn のみ・§12-2 ③ 未配線）

**reviewer 確認済み穴なし**: 時刻書式・LIFF ID クライアント経路・二重課金・署名・トークンタイミング・認証スキップ範囲・paid 2 段 CAS・R8#4 補償・CI（同一 worker・migration→secrets→deploy 順）

## 問題なし確認（誤検知予防）
認可（管理 POST は全て owner/admin・auth バイパスは GET entitlement にメソッド込み限定）/ entitlement の 2 世代ブラインド比較・fail-closed / 破壊的操作の二重送信抑止 + confirm + 書き込み後 load / PAYMENT_URL_PLACEHOLDER の web-worker 完全一致 / テスト変更は全件正当（緩和・skip/only なし）
