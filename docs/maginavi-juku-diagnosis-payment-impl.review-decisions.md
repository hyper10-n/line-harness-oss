# 決済・診断連携（F13）実装要件定義書 — レビュー裁定ログ

cycle=juku-pay-impl-20260731T033500

## Round 1 の裁定（xhigh・P1 33 / P2 23 — 2026-07-31）

### 採用（全 56 件中 53 件をそのまま採用・v0.2 反映）

主な設計変更を伴った採用:

1. **#2 デプロイ空白の行**: `stripe_events.process_status` の DEFAULT を `'ignored'` に変更し、新パイプラインの記録 INSERT が `'pending'` を明示する方式へ（migration 適用〜新 Worker 配備間の旧 Worker 行は旧コードがインライン処理済みのため ignored が正しい）
2. **#14 stuck 回収先**: `pending` ではなく `failed` に戻す（attempts=10 + pending が自動取得・failed 一覧の両方から漏れる穴を塞ぐ）。#13 とセットで「再処理 = pending + attempts=0 + next_attempt_at NULL」に確定
3. **#21 同キー再送**: `session_request` 列を追加し、claim 時のパラメータスナップショットをそのまま再送する方式に確定（Stripe idempotency は同キー同パラメータが条件）
4. **#26/#27 通知フローの再設計**: 発行を renderForTargets（事前検証パス・プレースホルダ）から送信ループ内の宛先単位 5 手へ移動。run claim 失敗・定員中断で宙に浮く決済行を構造的に排除
5. **#28 再送経路**: M3 の宛先 claim は INSERT OR IGNORE で failed 再送不可（コードで確認: `claimJukuNotificationTarget`）→ **「決済リンク個別送信」（payment_notifications kind='link' の単発経路）を新設**して補償経路を成立させる
6. **#31 終端規則**: 恒久条件（遷移不能）は integrity 記録 + 残ステップ完遂で done。一時失敗は attempts 上限 5 → 管理画面の再試行リセット
7. **#39 activity_log CHECK**: SQLite の CHECK は ALTER 不可（053 で確認）→ 056 でテーブル再構築して `'entitlement'` を追加
8. **#42 C6a の状態機械**: `result_url_sent_at` 単独を撤回し `result_url_send_state`（sending/sent/failed）+ sent_at の claim 型へ
9. **#47 層 1 の tick**: 6h → **毎分 tick**へ変更（「webhook 欠落 → 15 分以内に補正」の上流要件）。#51 とセットで決済ブロック共有予算 300 を導入

### 部分採用・再解釈（3 件）

| # | 指摘 | 裁定 |
|---|---|---|
| #6 | 「secrets 同期処理が現行デプロイに存在しない」 | **前提誤り**: `sync-secrets.sh` + deploy.yml:134-147 の pre-deploy 同期が実在する（コードで確認）。ただし**新規 secrets を同期対象に足す変更が一覧から漏れていた**のは事実 — deploy.yml / sync-secrets.sh を変更ファイル一覧に追加して採用 |
| #50 | 返金処理の Phase 配置が上流と不一致 | 上流の「後日で可」は返金の**運用**（UI・積極対応）を指し、**受信時の安全な記録**は webhook 基盤から分離できない — §13 に配置根拠を明記して現行配置を維持（記録 = Phase A / 運用 UI = Phase C） |
| #1 (P2) | PR #16 裁定が未確定事項 | 実装が W1 fail-closed を包含する設計に変更し、**PR #16 のマージ有無に依存しない**ことを §0 に明記（マージ時期は Shu 裁定だが本書の確定をブロックしない）→ 未確定事項は「なし」を維持 |

### 残課題への送り

- #56（保持期間・削除・閲覧権限・サイズ）: §2-2 と §15-2 で一部引き受け（payload 上限 900KB・閲覧は既存認可・保持は既存行と同一ライフサイクル）。包括的なプライバシー影響整理は残課題のまま

## Round 2 の裁定（high・P1 9 / P2 0 — 2026-07-31。全件採用・v0.3 反映）

1. **#1 sync-secrets は relay 専用**: 採用 + **Round 1 #6 の部分却下を自己訂正** — 既存の `sync-secrets.sh`・deploy.yml の両 step は `working-directory: apps/webhook-relay` で relay Worker 向け（コードで確認）。本体 worker の CI 同期は存在しない → `apps/worker/sync-secrets.sh` 新設 + worker デプロイ前 step 追加を要件化
2. **#2 running 競合**: handler の claim 直後・各外部作用直前に `status='paid'` 再読ガード（残余窓は受容・integrity 送り）
3. **#3 管理操作の競合**: 操作順序を「①状態変更（新規発行遮断）→ ②expire 必須完遂 → ③欄クリア」の 3 段に確定。Phase 1 §6-1 の「失効させてから状態を変える」と表面上逆順だが、同節の意図（取消後に支払える穴を塞ぐ）は ①の CAS 遮断 + ②の必須完遂で満たし、①〜② の数秒窓の滑り込み支払いは canceled→paid 救済 + integrity で事実として保全（操作順序は Phase 境界上の可逆な実装手段と判断 — spec 差し戻しはしない）
4. **#4 判断 #8 の矛盾**: 判断 #8 を §7 の 2 段階レンダリングに同期（Round 1 修正の更新漏れ）
5. **#5 claim 不成立の分岐**: 既存通知の有無で分岐（あり = 触れない / なし = canceled 補償）
6. **#6 (c) の再送経路**: payment_notifications の claim 規則に `failed → sending` の CAS 再 claim を追加（kind 共通）
7. **#7 行を作れない異常**: `juku_diagnosis_intake_errors` 台帳を新設
8. **#8 C6a の claim 機構**: attempts / claimed_at 列を追加し claim・stuck・上限・再試行リセットを完備
9. **#9 takenAt 検証**: 封筒必須検証に takenAt の ISO 8601 パース可能性を追加

## Round 3 の裁定（high・P1 11 / P2 0 — 2026-07-31。全件採用・v0.4 反映）

1. **#1 C6a runner の wiring**: 毎分 tick の決済ブロックに配置（予算内訳に C6a 5 件を追加）
2. **#2 C6a の二重送信矛盾**: stuck（sending 10 分超 = 結果不明）の自動 failed 化を撤回 — payment_notifications と同じ「結果不明は人が確定」に統一。自動再試行は push エラー応答受領（未達確実）の failed のみ
3. **#3 claim の再検証**: attempts / next_attempt_at を claim の WHERE に含める
4. **#4 SQLite MAX(NULL)**: `MAX(COALESCE(refunded_amount,0), ?)` に修正
5. **#5 (b) の返金ガード漏れ**: 再読ガードの対象に (b) タグ付与を追加（tag_change の外部発火を伴うため）
6. **#6 canceled→paid の自動 effects 停止**: paid 遷移を 2 段 CAS に分割 — canceled 経路は paid 化 + integrity のみで自動 effects を起動しない（人の裁定後に再試行操作で実行）
7. **#7 canceled 救済の UNIQUE 衝突**: 解消手順を expired/canceled 共通に一般化
8. **#8 revoked の原子検査**: 確定 UPDATE の WHERE に payment_links.revoked の相関サブクエリを含める（事前再読方式を置換）
9. **#9 補償取消の TOCTOU**: canceled 化を NOT EXISTS 付き単一文 CAS に + push 直前の行 live 再確認を追加（残余窓はトークン不変性により実害が再送の手間に留まることを明記して受容）
10. **#10 entitlement の意味論**: 判定を「confirmed 経験 + revoked_at」ベースに変更 — 確定後辞退でも裁定までは `confirmed` を維持（自動で資格を奪わない原則）。選考ボードに「裁定待ち」バッジを追加
11. **#11 封筒必須 3 項目**: engineVersion / datasetVersion / respondentDisplayName を検証リストに追加

## Round 4 の裁定（high・P1 2 / P2 0 — 2026-07-31。全件採用・v0.5 反映）

1. **#1 held 状態の導入**: canceled→paid 救済の effects 抑止を `effects_status='held'`（CHECK に追加・cron 対象外・自己修復のタグ導出からも除外・§12-2 に「effects 実行（held→pending）」操作）としてデータ設計に実体化 — R3 #6 の修正が宣言だけで機構を欠いていた
2. **#2 互換 handler は at-most-once**: `attempts == 1` の claim でのみ作用実行（2 回目以降は no-op で done）。旧実装の保証水準（inline 1 回・失敗欠落）と同等で二重実行を排除。at-least-once は決済パイプライン限定の契約であることを明記

## Round 5 の裁定（xhigh・P1 5 / P2 0 — 2026-07-31。全件採用・v0.6 反映）

※ 5 ラウンド到達の安全網チェックポイント: 直前に Shu の「codex でレビュー続行」指示があり、指摘も全件新規（振動なし）のため継続を判断。

1. **#1 at-most-once の attempts 判定破綻**: 「再処理」の attempts リセットと衝突 — `stripe_events.legacy_applied` 専用マーカー列（CAS）に置換（R4 #2 の修正の修正）
2. **#2 snapshot 上書き問題**: claim UPDATE から session_request 書き込みを分離し、発行手順を 5 段（claim → 旧世代回収 → snapshot 保存 → 作成 → 確定 CAS）に再構成 — 旧キー同パラメータ再送が常に可能に
3. **#3 revoke 中の滑り込み支払い**: paid 遷移 1 段目の WHERE に revoked の NOT EXISTS を追加し、無効化中の入金は 2 段目（held + integrity）へ — canceled と同じ「管理者が止めた決済」扱いに統一
4. **#4 層 1 の canceled 除外**: 照会対象に「直近 7 日に canceled へ落ちた Session 発行済み行」を追加（webhook 欠落時も競合入金を 15 分以内に回収）
5. **#5 手動突合の実 API**: C6a のトリガーを `POST /api/juku/diagnosis/:id/link`（juku.ts:3044 で実在確認）に訂正。§11-9 の unlink も同様に実経路名へ

## Round 6 の裁定（xhigh・P1 3 / P2 0 — 2026-07-31。全件採用・v0.7 反映）

1. **#1 snapshot の seq 対応**: `session_request_seq` 列を追加し、回収キーを「現 seq − 1」の推定から保存値へ変更（回収 claim 自身の停止で推定がずれて元 Session が孤児化する穴）
2. **#2 個別送信との取消競合**: 補償取消 CAS の NOT EXISTS に `payment_notifications(kind='link', result != 'failed')` を追加 — M3 通知と個別送信の 2 系統の送達を両方確認してから取消す
3. **#3 古い後着スナップショットの紐づけ**: 「未突合に落とす」を廃し、突合条件を満たす古い後着は `superseded=1` の過去受診として直接紐づける — docs/50 §4-3「応募単位の開示層」の要件（basis=result が none に落ちる契約違反の解消）

## Round 7 の裁定（xhigh・P1 7 / P2 0 — 2026-07-31。全件採用・v0.8 反映）

1. **#1 claim 後の取消不能**: 取消 CAS の juku_notifications 側にも `result != 'failed'` 条件を追加 + 「自分の行を failed に resolve してから CAS」の順序を明記（claim 後補償の自己ブロック解消）
2. **#2 個別送信の read-then-claim 競合**: 個別送信の claim を INSERT…SELECT 形で `payments.status IN ('pending','paid')` 条件付きに + push 直前の live 再確認（M3 側と同じガード）を手順化
3. **#3 C6a の claim 前停止**: 毎分 runner の対象に `state IS NULL`（紐づけ済み・result_url あり）を追加 — inline push は最適化とし、完遂保証は runner が担う構造に変更
4. **#4 過去受診解除の到達不能**: 解除時に `superseded=0` へ戻して未突合プールに出す（部分 UNIQUE は application_id 非 NULL 条件のため衝突しない）
5. **#5 due_at のオフセット正規化**: ISO 8601 入力をオフセット問わず JST 固定形式へ変換して保存（TEXT 比較の 9 時間ずれ防止）
6. **#6 層 1 の再選択飢餓**: `session_checked_at` 列を追加し「照会したら結果を問わず更新・15 分経過行を昇順巡回」に変更
7. **#7 個別送信の期限同期**: 個別送信 resolve 成功時、繰り上げ + 新規発行行なら due_at / promotion_deadline を送信成功時刻 + 48h へ更新（M3 ⑤ と同じ規則）

## Round 8 のフロア停止と裁定（xhigh・P1 8 — 2026-07-31）

**フロア停止発動**: P1 推移 3 → 7 → 8（直近 2 遷移で純減なし）。ADJUDICATION_PENDING とし、残 8 件を裁定 — **全件「今直す」**（争点のある却下・仕様差し戻し・ユーザー判断を要する項目なし。指摘は反復ではなくすべて新規の有効な穴のため、修正して round 9 へ差し戻し）。v0.9 反映:

1. **#1 部分返金の検証矛盾**: charge.refunded を金額一致検証の対象外に（currency のみ。amount_refunded は記録値）
2. **#2 6h 二重起動**: 決済ジョブ群に `event.cron === '* * * * *'` の明示ガード
3. **#3 再発行後の旧 expired 行**: 自動辞退の対象条件に「同一 (purpose, target_id) に live 行なし」を追加
4. **#4 取消補償の Session 残置**: 補償 canceled CAS 成功後に記録済み Session の expire を試行（失敗しても held が受ける）
5. **#5 revoked の送信ガード**: M3 ①で revoked 宛先をスキップ・個別送信①②③に revoked 検査・push 直前再確認にも追加
6. **#6 再 claim 時の期限同期**: 同期条件を「新規発行行」から「promotion_deadline 未同期（NULL）= リンク初送達」に変更
7. **#7 リマインドの状態再検証**: claim を INSERT…SELECT（status='pending' + 期限窓を同一文条件）+ push 直前再確認に
8. **#8 層 1 の欄クリア CAS**: 照会 id と行の stripe_session_id の一致を条件に（旧応答で新欄を消さない）

## Claude 二重レビュー 第 1 巡 — claude-code-reviewer 側（P1 2 / P2 17 / P3 6 — 2026-07-31。v0.10 反映）

**P1（2 件・採用）**: ①判断 #19 と #2/#11/#15 の件数矛盾 → #19 を唯一の正とし他を参照化 ②session_request の 24h 失効経路 → 破棄規則を追加（snapshot の expires_at 経過後は破棄して続行・未経過はエラー返し = 最大 24h で自己解消）

**P2（17 件・全件採用）**: 診断_受診済みタグの保全明記（§11-2 + 回帰境界 + テスト）/ juku.ts ローカル関数 2 つの service 抽出を要件化（renderForTargets は抽出不要と判定）/ §1 の :1804（レビュー時点で修正済み — 検証エージェントの検出と同一）/ entitlement 意味論に「docs/50 の境界解釈であり契約値変更ではない」宣言を追加 / C6a runner の対象に superseded=0・archived=0 を追加 / archived との相互作用を規定（entitlement none・差し替え/解除/C6a 対象外）/ 返金系 dispatch を精密化（metadata あり不一致 = failed・証拠なし = ignored）/ payload 900KB 超は NULL + failed 固定で再処理対象外 / refunded 行への後着 paid = 補完のみ・done / 早期リターンの claim 解放 / 本人認証を手順⓪へ移動（open_count 加算は一致検証後）/ due_at の保存書式リテラル固定 / stripe_customers PK を (friend_id, livemode) に変更（§2 差分宣言）/ リマインド空白期間（8/21 前後の繰り上げ層）の受容を明記 / expires_at に 5 分の余裕 / チェックポイント更新は全ページ完走時のみ / テスト 5 項目追加

**P3（6 件中 5 件採用・1 件記録のみ）**: Phase 1 差分の宣言節 / signed_payload のリテラル / result 値域の正確な列挙 / 3 段適用順の明示 / schemaVersion 前方非互換の根拠明記。**payment_url の命名は既定維持**（Phase 1 契約値 — 判断 #21 に記録）

## Claude 二重レビュー 第 1 巡 — 敵対レビュー（レッドチーム）側（P1 4 / P2 13 / P3 4 — 2026-07-31。v0.11 反映）

**P1**:
1. **LIFF ID 焼き込みフォールバック（採用・最重要）**: `detectLiffId()` は `?liffId=` 優先・無ければビルド既定の旧 LIFF（コードで裏取り済み）— `/pay` 302 と success/cancel URL に `liffId={PAY_LIFF_ID}` を必須付与 + env `PAY_LIFF_ID` 新設。**放置すると決済が 1 件も成立しない実機トポロジ起点の致命傷**（Sol 8 巡・claude-code-reviewer とも未検出）
2. **success_url の同根問題（採用）**: 支払い済みユーザーが完了画面に到達できない — 同じ liffId 付与で解消
3. **3DS 中の自動辞退（部分採用）**: 「どの経路でも回復不能」は**誤検知** — `checkAdminTransition` は遷移表を見ない（reason + 配席ガードのみ）ため `withdrawn → confirmed` の管理復帰は可能（コードで裏取り済み）。有効な部分を採用: 自動辞退に猶予窓 10 分（判断 #23）+ 回復手順を §9/§12-2 に明文化
4. **手順 4 の expire 失敗（採用）**: 失敗時は作成に進まずエラー返し（「支払える URL 2 本」の二重課金経路を閉塞）

**P2（13 件・全件採用）**: 再処理を非 legacy 行に限定 / **層 1 を Phase A（M-A5）へ前倒し**（8/19〜24 の webhook 欠落検知の空白解消）/ 通知 run の宛先上限 80（判断 #24）/ 期限延長にも §6-1 正規化を適用 / **expired → pending の再有効化操作を新設**（締切超過後の救済が無音で効かない穴）/ 回収 4xx の破棄規則を「新規扱い拒否 = 未到達の証明」に精密化 / entitlement を IP キー制限から除外（token キー既定が適正）/ 検証インフラ失敗と本人不一致の区別（verifyLineUserIdSafely 前例）/ cv_fire payload の既存キー互換維持 / **activity_log 再構築を撤回し専用台帳 `juku_entitlement_adjudications` へ**（migration 不可逆リスクの回避 — 判断 #20 差し替え）/ (c) にオンデマンド照会 1 回試行（二重通知感の解消）

**P3（4 件・全件採用）**: 状態開示を一致検証通過後に / リンクトークン再生成操作（漏洩対応・Phase B）/ KPI 8 から held を除外（タグと整合）/ 発行ガードに重複応募（duplicate_kind）を追加

## Claude 二重レビュー 第 2 巡 — claude-code-reviewer 側（**P1 0** / P2 3 / P3 4 — 2026-07-31。v0.12 反映）

前回 26 件は全件解消を本文確認済み・新規コード参照も全数実在確認済み。新規 3 P2 はいずれも第 1 巡修正の二次問題:

1. **KPI 8 の held 除外を撤回**（採用）: 上流ダッシュボード仕様 §4-1 の定義（status='paid' のみ）が正 — redteam P3-3 の採用を巻き戻し。タグとの乖離は上流 §4-3 の原則どおりと注記
2. **§12-5 の判断 #11 誤参照 → #15**（採用）: 判断リスト改稿で実害化した誤参照
3. **(c) オンデマンド照会と C6a の逆向き二重送信**（採用）: (c) 経由の照会は C6a inline push を suppress + (c) 送信成功の resolve で `result_url_send_state='sent'` を CAS で立てて恒久抑止（失敗時は立てず C6a が fallback）

P3 4 件: 判断リストの行順整列 / 流用マップ 2 か所の liffId 追記・§11-2→§11-3 訂正 / legacy 注記を attempts で 2 状態区別

## Claude 二重レビュー 第 2 巡 — 敵対レビュー側（P1 1 / P2 3 — 2026-07-31。v0.13 反映。前回 P1-3 の撤回 = 裁定同意を受領）

1. **P1: due_at 書式の修正が実装と逆（採用・自己訂正）**: 第 1 巡 reviewer P2-14 を受けた私の「オフセット無し書式」修正が誤り — `toJstString`（utils.ts:19-22）は `+09:00` 付きを返し、サフィックスを外すと epoch 変換 sink（expires_at クランプ・isTimeBefore）が UTC 解釈で 9 時間ずれ、締切後も Session が開く。**正: `toJstString` 形式（+09:00 付き）で保存・比較は `isTimeBefore` 統一・辞書順比較を新規に書かない**（コードで裏取り済み）
2. **P2: 手順 4 失敗時の claim 未解放（採用）**: 429/5xx = claim 解放 + snapshot 破棄してからエラー返し。4xx（open でない）= getCheckoutSession で complete（支払済み webhook 未着 → 「確認中」）/ expired（欄クリアして続行）を分岐
3. **P2: live 行なしの照合主語（採用）**: ④の照合を応募起点（payment_links.target_id → 応募の現在 friend）に一般化。friend NULL は状態非開示の汎用メッセージ
4. **P2: 猶予窓の起点列（採用）**: `expired_at` 列を新設（updated_at は他の書き込みで動くため流用不可 — 辞退の恒久停止を防ぐ）
5. 補足（P3 未満・採用）: withdraw 復帰時の配席再指定の注意を §9 回復手順に追記

## Claude 二重レビュー 第 3 巡 — claude-code-reviewer 側（P1 1 / P2 2 / P3 2 — 2026-07-31。v0.14 反映。第 2 巡 7 件の解消確認 + 私の書式判定誤りの自己訂正を受領）

1. **P1: §12-3 の旧書式残存（採用）**: 期限延長の保存書式が撤回済みの「オフセット無し」のまま — toJstString 形式に統一（露出の高い締切直前操作での 9 時間ずれを閉塞）
2. **P2: legacy 注記の条件不成立（採用・設計改善）**: attempts での区別は一覧条件（>=10）と両立しない — **`legacy_applied` の値で再処理可否を分ける**（0 = 作用未実行確定・再処理安全 / 1 = 実行有無不明・拒否）に差し替え
3. **P2: テスト計画の追随（採用）**: 第 2〜3 巡の新分岐 5 群を §14 に追加（猶予窓・expire 失敗 3 分岐・friend NULL・C6a suppress CAS・オフセット付き dueAt の書式 assert）
4. **P3: 文言数の更新（採用）**: 判断 #6 を 10 種の全数列挙に
5. **P3: 照合主語の purpose 結合（採用）**: 所有者解決を purpose handler 側に寄せる旨を ④ に明記（§6-3-2 の拡張契約の維持）
6. 補足（採用）: §9-1 手順 1 に expired_at 刻印を明記

## Claude 二重レビュー 第 3 巡 — 敵対レビュー側（**P1 0** / P2 5 / P3 1 — 2026-07-31。v0.15 反映）

1. **P2: isTimeBefore 統一と SQL 述語の矛盾（採用）**: 書き分け規則に改稿 — SQL 述語は同一書式の文字列比較・閾値は JS 側で toJstString 構築してバインド・SQLite datetime() は使わない（UTC 正規化・別書式で壊れる）
2. **P2: 猶予窓 < 層 1 周期（採用）**: 猶予窓を 20 分に（下限 = 層 1 周期 + 5 分）+ 層 1 の選択順で自動辞退候補を優先
3. **P2: ④の主語と Customer キーの食い違い（採用）**: ⑤' friend 整合検証を新設（決済行 friend == 応募現在 friend。不一致 = 発行に進まず integrity — Phase 1 §6-1 の実装点）。Customer 解決キーは決済行 friend_id と明記
4. **P2: friend NULL live 行の滞留漏れ（採用）**: §12-2 ③に「/pay 利用不可状態」条件を追加
5. **P2: 手順 2 誘導の complete 割れ + snapshot 未破棄（採用）**: 誘導前に getCheckoutSession で open/complete を分岐（complete は「確認中」で統一）+ 全終了経路で claim 解放 + snapshot 破棄
6. **P3: canceled の 7 日判定（採用）**: `canceled_at` 列を追加（取消操作・補償取消で刻印）

## Claude 二重レビュー 第 4 巡 — claude-code-reviewer 側（**P1 0** / P2 1 / P3 2 — 2026-07-31。v0.16 反映）

第 3 巡 5 件の処置を全件確認 + 猶予窓 20 分の導出検算・§6-2 終了経路の整合・⑤' の妥当性まで確認済み（実質合格所見）。残 3 件は全件「参照値の追随漏れ」で全件採用: ①§14 の猶予窓 10 分 → 判断 #23 の 20 分に同期（下限 assert も追加）②§6-3 の文言 6 種 → 判断 #6 の 10 種に同期 ③§2 差分宣言に DEFAULT 列の境界規則（表示・監査専用 — 述語・ORDER BY に使わない）を追加

## Claude 二重レビュー 第 4 巡 — 敵対レビュー側（**P1 0** / P2 4 / P3 2 — 2026-07-31。v0.17 反映。第 3 巡 6 件の閉塞確認済み）

**双方 P1=0 成立**（reviewer 第 4 巡 P1 0 + redteam 第 4 巡 P1 0）。残 6 件は全件採用:

1. §6-1 の閾値例に残存した「10 分」→ 判断 #23 参照へ（§14 側は前巡で修正済み — 交錯）
2. §6-2 の getCheckoutSession 分岐を網羅化（手順 2 の expired = 欄クリアして続行 / 両手順の照会失敗（429/5xx）= claim 解放 + snapshot 温存 + 「時間をおいて」）
3. 判断 #15/#23 — 自動辞退候補は層 1 の通常上限の**外の優先枠 30 件で全件照会**（順番待ち項で猶予窓を踏み越えない）
4. §12-2 ③に「決済行 friend の付け替え」操作を追加（正当な付け替え時の Phase A の是正手段 — 8/19〜25 に支払えないまま自動辞退へ進む穴の閉塞）
5. §6-1 に適用対象の但し書き（アプリが書く列のみ — DEFAULT 列は §2 境界規則）
6. §8-2 (c) の 'sent' CAS を「resolve と同一 D1 バッチ」と明記

## 最終確認（差分限定）— 2026-07-31

- **redteam: CONFIRMED_P1_ZERO**（686 行版で 6 修正の反映を全数確認・「P1 級で壊せる経路は見つからなかった」）。申し送り P2 相当 2 件も採用: ①手順 2 の「いずれの終了時も破棄」に照会失敗分岐の除外句（温存と破棄の矛盾解消）②判断 #19 に優先枠 30 を計上 + 決済ブロックの実行順を固定（反映 → effects → 期限切れ/自動辞退 → 層 1 → C6a — 「入金未反映のまま辞退だけ進む」方向に倒れない順序）
- claude-code-reviewer 差分確認: 予算計上 P1（交錯 — 適用済みを確認）ののち、**私の #19 修正が生んだ実行順の自己矛盾を P1 として検出**（「自動辞退は層 1 より後段」の根拠に対し順序は辞退が先）→ 推奨案どおり採用: 期限切れジョブを 2 段分割し「反映 → effects → 期限切れ化（§9-1）→ 層 1（優先枠 → 通常）→ 自動辞退（§9-2）→ C6a」— 救済照会が辞退判定より tick 内で必ず先行する構造保証へ（§9-2 冒頭にクロス参照追加）。redteam は同断面で CONFIRMED_P1_ZERO 済み（この修正は redteam の設計意図（救済が辞退より先）をさらに強める方向）

## 成功終了（2026-07-31）— P1_CLEARED sha=9b85b0fd0821

- **両者 CONFIRMED_P1_ZERO で合格確定**（claude-code-reviewer: 昇格後に最終本文（mtime 11:43:04 = sha 計算断面）への正式 CONFIRMED を受領 — #19 実行順・§9-2 クロス参照・§9 予算 bullet・§9-2 文言修正の全確認、「未解決の指摘はゼロ」/ redteam: 2 回確認）。昇格前の最終編集は §9-2 の旧文（「即座に」）の文言同期のみ（reviewer 自身が P1 非該当と分析・提案した趣旨どおり — 事後確認済み）
- **インテグリティ申告（claude-final-review より）**: 最終盤にハーネスのファイル変更通知が decision log 本文を同 reviewer の文脈に混入させた（reviewer は「判定は混入前に doc 本文から導出・内容未使用」と申告）。**本ループの判定には影響なしと裁定**（判定材料は doc 本文・混入は判定後）が、**今後この 2 体（claude-final-review / redteam-final-review）をブラインド独立判定に使うことはできない** — 実装後のコードレビューゲートは新規インスタンス（または Codex 復帰後の Sol）を使うこと
- 通算: Sol 8 巡（P1 33→8・findings 約 100 件）+ Claude 二重 4 巡 + 差分確認（findings 約 70 件）= **約 170 件を裁定・全記録**

## 実装フェーズの裁定（M-A1 — 2026-07-31）

- **schema.sql は更新しない**（implementer の申請を承認）: 053〜055 の実慣行では juku 系テーブルは schema.sql 非収載・最終形ミラーは bootstrap.sql が担う。056 だけ足すと FK 先（juku_applications）不在のより悪い不整合になる。**doc §3 の「schema.sql 手動更新」行はこの裁定で上書き**（doc 本文は P1_CLEARED 凍結のため未編集 — 将来の差分検査で同期）
- 基準線の訂正: worker 1311 / db 379 / web 103（ceb5a12 実測。旧値 1200/363 は 7/30 handoff 断面）
- implementer の可逆判断を承認: db テストは `test/` 配下（vitest include の実態）/ migration の IF NOT EXISTS（055 同形式）/ `markPaymentPaid` 4 値戻り / held+integrity 同一文 / reset CAS への legacy_applied=0 畳み込み

## 実装フェーズの裁定（M-A3 — 2026-07-31）

- **発行 API の `dueAt` は必須（省略時 400）**: §6-1 の「+ 任意 dueAt」を上書き。省略時の自動計算根拠（暦日締切）がデータモデルのどこにも存在しないことを実装時 grep で確認 — 締切の設定源新設はスコープ増のため見送り、管理者が常に明示指定（M-A4 通知フロー・M-A8 UI は呼び出し時に渡す。繰り上げの暫定 +48h → resolve 同期は仕様どおり）
- 実装時判断の承認: SESSION_ALIVE_MARGIN 2 分 / Session create 失敗分岐（retryable = snapshot 温存・4xx = integrity_error + 温存）/ purpose handler は routes/payments.ts 内ローカル（M-A5 で必要なら抽出）
- M-A2 完了後の§17 再検証: 互換 handler を `ceb5a12` 旧実装と 4 点直接突合し完全一致確認（追加は W6 の friend 実在検証のみ）
- 発見バグ 2 件の修正: 900KB 判定の UTF-16 長（→ TextEncoder バイト長）/ payments.livemode 列依存の Customer 解決（pending 行で常に NULL → キーの livemode を `sk_live_` プレフィックスから導出）
- 運用記録（最終確定版）: 作者地図 = M-A1/M-A2 初代 Opus（limit 通知後に復帰して M-A2 完成 — 交代は誤認で不要だった）・M-A3 = 2 代目 Sonnet・検収修正 = 3 代目 Opus。交錯期の並行編集は相互検証で整合（実バグ 3 件を捕捉: バイト長・livemode・claim 敗者 stale URL）

## 実装フェーズの裁定（M-A4 着手前 — 2026-07-31）

- **通知フローの決済発行は「本文が `{{payment_url}}` を使う accepted/promoted 通知の場合のみ」**（§7 の「宛先ごとに①決済発行」の適用条件を確定）: 使わない通知で live 行 + リンクを作るのは §6-1 の管理者発行と二重になるため。3 代目の見立てを採用
- M-A3 追加修正の承認: normalizeDueAt の datetime-local 9 時間ずれ / §14 欠落テスト 3 種（金額 98000 assert・metadata 契約・GET 無副作用の Proxy 構造検証）
- 3 代目は予算切れ前に M-A3 完了の綺麗な境界で停止し、実測挿入点付きの M-A4 設計マップを引き継ぎ（4 代目 Opus が継続）
- **判断 #6 を 11 種に更新**: LIFF 検証 3 値の `unverified`（ID トークン 4xx 無効・失効）に対応する「セッションの有効期限が切れました。リンクをもう一度開いてください」系の文言を追加（開き直しが正しい救済 — 「一時エラー」への合流は不正確・「ご本人専用」は仕様違反。3 代目の論点整理を受けた裁定）。`unavailable`（5xx）は従来どおり検証一時エラー
- 判断 #4 の保存カード 5 点組は payment-session.ts:133-150 に実装済み・テストで全項目固定を確認（3 代目検収）

- **決定**: R9 相当の最終確定パスを Codex xhigh から **Claude 二重レビュー**（claude-code-reviewer（Opus 5・high）+ 敵対レビュー役（analyst/Opus 5・レッドチーム観点）の並列・**両者ブラインド** = 本 decision log・R1〜R8 findings・修正意図を渡さず doc 本文と実装アンカーのみで独立判定・**双方 P1=0 で合格**）へ差し替え
- **理由**: Codex（ChatGPT プラン）usage limit 再到達（リセット 8/5 13:09）。決済は 8/26 支払締切に直結し、5 日の待機は 8/18 デプロイ逆算の余裕を食い切る
- **承認**: Shu（2026-07-31・agent-5 ハンドラー経由の方針変更指示。当初の「8/5 まで待機」裁定を更新）
- **規律の維持**: 片方でも P1 → 修正して両者に再レビュー。2 遷移連続で P1 純減が止まればフロア停止 → Shu 裁定（従来と同一）。8/5 以降の Codex 復帰後、実装差分のレビューゲートは従来の異種体制（Sol）に戻す

## 実装フェーズの裁定（第 2 波 P2 修正 — 2026-07-31・implementer-8）

レビューゲート findings（`docs/maginavi-juku-diagnosis-payment-impl.gate-findings.md`）の P2 群を実装する中で確定した判断。**凍結スペック本文（P1_CLEARED sha=9b85b0fd0821）は編集していない** — 差分は将来の同期で吸収する。

- **§14 の cv_fire を at-least-once → at-most-once に上書き**（RT-P2-3・4 の裁定）: §14 テスト計画は「cv_fire は stuck 回収の再走でのみ再発火し得る = at-least-once」と書くが、event-bus に payment_id での受け手 dedup が実在しないため、失敗・stuck 再走・返金ガード再走で automation / outgoing webhook が最大 5 回再発火し入金者へ LINE 重複が届く。**発火側に 1 回性を持たせる**方針に変更し、§14 の該当行はこの裁定で上書き（M-A1 の schema.sql 非更新と同型 — doc 本文は凍結のため未編集）
- **cv_fired_at を migration 057 で新設**（056 追記ではなく）: 056 は本 PR 内の未リリース migration で追記も選べたが、056 は「一度 push した扱い」でレビュー済み断面を動かさない規律（§14 の migration 規律「一度 push した migration は変更しない」の運用）に合わせ、追加列は 057 で切る。bootstrap.sql は `generate:bootstrap` で再生成（migrationCount 63→64）
- **cv_fire 失敗を retryable にせず integrity note へ落とす**: at-most-once は「発火 0 or 1 回」なので、CAS claim 後の fireEvent 失敗を retryable にすると再走で再発火し得る（= at-most-once 破れ）。失敗時は再発火せず integrity note（「cv_fire に失敗しました（再発火はしません — 手動で確認してください）」）を残して人へ回す。**副作用**: 一過性の event-bus 失敗で CV イベントが恒久欠落し得る（cv_fired_at をクリアする回収導線は現状なし）→ **PR 残課題**に計上
- **RT-P2-2 予算再導出（判断 #19 の再導出）**: 上限を `PAYMENT_JOB_LIMIT`（payment-webhook.ts）に一本化し全消費側（apply / effects / 救済 effects ループ / expiry / autoWithdraw / reminder / C6a / reconcile 通常・優先）を接続。据え置き前は Σ(limit×cost)=**487 > 300** で層 1 が飢える恐れがあった。**Σ≤300 を満たせば予算カウンタがどのジョブも hard-stop せず実行順に依存せず飢餓が起きない**（当初「≤300 と reconcile 据え置きは両立不能」と報告したが、expiry 50 温存が前提の誤り — expiry も圧縮すれば両立する）。確定配分（Σ=**297**）: apply 10(60) / effects 2(40) / expiry 20(20) / 救済 effects 1(20) / autoWithdraw 2(12) / reminder 2(10) / C6a 5(15) / reconcile 通常 10(30)+優先 30(90)。層 1 は据え置き最優先（裁定 A）。不変条件は `payment-budget.test.ts` が機械的に固定（Σ>300 で FAIL することを実測確認済み）
- **RT-P2-1 livemode の期待値をキーから導く配線**（「記録済み時のみ照合」案からの発展）: `payments.livemode` は markPaymentPaid まで NULL で主経路（初回 paid）を照合できないため、findings 裁定の「記録済み時のみ照合」案では主経路が無防備だった。`resolveStripeClient(env).livemode`（キーの `sk_live_` プレフィックス由来）を `ApplyStripeEventDeps.expectedLivemode` として渡し、webhook 受信経路（routes/stripe.ts）・毎分 tick の反映（index.ts）・層 1 の救済（index.ts reconcile → applyReconciledSession）の 3 経路すべてで equality 検証。環境分離の正は署名検証で、これは test/live 取り違えの追加ガード（キー未設定なら未検証に縮退）
- **導入前誤警告の除外シグナル = 「応募に payments 行が存在するか」**: F13 導入前は payments 行が無いので、`unpaidConfirmWarning` / `entitlementAdjudicationPending` を「決済行が存在する応募」に限定。`payment != null`（live 行のみ）だと F13 期の返金辞退で正当な裁定バッジまで消えるため、**any-status で決済行の有無を引く新 db 関数 `listPaymentExperiencedTargetIds`**（cohort 分を 1 文）を足して両警告に適用。**副作用**: detail GET の `toBoardRow(target)` は paymentContext 無しで呼ぶため、両警告は「常に true（旧・誤警告）」→「常に false」に倒れる。detail panel はこの 2 フィールドを読まない（選考ボード一覧のみ読む）ので実害なし・landmine の向きは安全側
- **P2-C1 同値ケースの残余を rev-idiom で修正**: `extendPaymentDueAt` の第 2 文 EXISTS が `due_at = ?` だと、新旧同値の extend で第 1 文（`due_at < ?`）が 0 行なのに旧値一致で TRUE になり promotion_deadline だけ動く。第 1 文が書く rev を第 2 文の EXISTS 条件（`rev = ?`）に使う（P2-C4 と同じ idiom）ことで「この呼び出しの第 1 文が実際に書いたか」に連動させる
- **P2-C8 を指摘の 1 箇所 + 同型 3 箇所に拡張**: findings は `confirmed.interrupted`（`payment-effects.ts:113`）を挙げるが、同一関数 `runJukuTuitionEffects` 内の REFUND_INTERRUPT 返却は計 4 箇所（**:113** confirmed.interrupted / **:120** (b) タグ前 stillPaid / **:128** (c) 通知前 stillPaid / **:137** (d) cv 前 stillPaid）すべて `[REFUND_INTERRUPT_NOTE]` で積んだ note を捨てていたため、4 箇所とも `[...integrityNotes, REFUND_INTERRUPT_NOTE]` に併合（可逆・integrity 内容のみ）。テストは (c) が未紐づけ note を積んだ後に (d) で返金割り込みさせ、両 note の残存を固定（payment-effects.test.ts）
- **juku.ts:4561 通知送信ルートの過去日をルート冒頭 400 に**: normalizeDueAt 後の過去日を、宛先ごとの `due_at_past` failure（宛先ループ内）でなく `POST /api/juku/notifications/send` 冒頭で 400（code=`payment_due_at_past`）に。年の打ち間違えで期の全当選者に「発行した瞬間に失効するリンク」を配り全件 failed になる運用停止を送信前に止める（発行 API と同じ規則）
- **GET 副作用（裁定 C）の実装**: `syncOnDemandForView`（呼び出し元 1 か所）ごと削除して GET を純読み取り化。detail panel は開いた直後に既存 `api.juku.syncDiagnosis`（POST・requireRole owner/admin）を 1 回叩き→再読。**403（viewer/staff）・ネットワーク失敗は握り潰す**（canManage ゲート・トースト無し）。取り込みの完遂保証は 6h tick + C6a runner。**副作用**: viewer は開いた瞬間の照会ができず、次の定期取得まで最大 6h 古い診断を見る（裁定 C の意図どおり）
- **integrity-error-list の busyId 衝突**: 3 診断リスト（integrity/intake/send）は同一 `<ul>` の兄弟で、同一 `juku_diagnosis_results.id` を busyId（単一 state）と React key に共用していた。`runOp` に渡す操作 ID と key を `diag-integrity/intake/send-${id}` のセクション prefix 付きに変更（片方操作で両セクションのボタンが無効化される事故 + 兄弟 key 衝突を解消）
