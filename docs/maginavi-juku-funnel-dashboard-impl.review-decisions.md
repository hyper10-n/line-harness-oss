# 実装要件定義書（集客ファネル・ダッシュボード）レビューループ 裁定記録

cycle: `juku-dash-impl-20260730T135242` / 対象: `docs/maginavi-juku-funnel-dashboard-impl.md`

| # | 日付 | 論点 | 裁定 |
|---|---|---|---|
| D-1 | 2026-07-30 | 安全網 5 ラウンド到達時の継続方法（P1 推移 35→9→6→10→8・全件反映済み） | **xhigh 最終ラウンド（R6）で確定を試みる**。P1=0 なら P1_CLEARED、残れば裁定ブリーフで諮る |
| D-2 | 2026-07-30 | R6（xhigh）で P1 7 件（D1 bind 上限・文数カウントの実装破壊級 2 件を含む）→ 全件修正 v0.7 の閉じ方 | **A: xhigh をもう 1 回（R7）回して閉じる。終わり方込みの裁定**: R7 で P1=0 → 正規 P1_CLEARED / P1 残存 → **実装破壊級（プラットフォーム制約・データ喪失級）のみ修正し、それ以外は残課題として裁定終了 = P1_CLEARED 化**。以降この件でユーザーへの再確認はしない（feedback-no-reconfirm-adjudicated） |
| D-2 実施 | 2026-07-30 | R7（xhigh）の結果 P1 6 件 | 裁定どおり処理して **P1_CLEARED sha=e954eaf266f4（v0.8）で確定**: 修正 2 件（watermark 前進 = 恒久乖離の排除 / 共有文数予算 700 への統一 = 1000 枠超過の排除）・判断リスト既定化 1 件（#16 日次軸フォールバック）・残課題 3 件（本文 §14-2 — Z-1 旧 config INSERT の 6h 過渡 / Z-2 applied 観測失敗の狭い残余 / Z-3 round 指定時の multiAccountCohort 判定スコープ。各推奨修正付き） |

## 実装フェーズの裁定（メイン統合者）

| # | 日付 | 論点 | 裁定 |
|---|---|---|---|
| D-3 | 2026-07-30 | C1+C2 実装時の判断リスト外決定 7 件（implementer 報告 ①〜⑦: db テストの配置 / 集約 SQL の db 層化 / listJukuMilestones の OA 任意化 / seminarTagNames 英語キー / upsert の deriveEvents フック / ensureTagByName 失敗の warning 化 / unlink 再導出の再構成成功条件） | **全件承認**。⑥ は §5.3「タグ失敗で 500 を返さない」の精神に一致。⑦ は誤った提出日時が帰属チェックをすり抜ける経路を塞ぐ保守的判断で、次 tick 収束も保たれる |
| D-4 | 2026-07-30 | `053_juku_selection.test.ts` の juku_% 完全一致アサーション | **arrayContaining への弱化を採用**。テストの目的は「053 が自分の 11 テーブルを作る」検証であり、スキーマ全体の juku_% 集合との完全一致は目的外の結合（以後の migration ごとに壊れる）。055 の 3 テーブルは新設テストが検証する |
| D-5 | 2026-07-30 | 仕様書 §3（間接検証）と §13（直接検証）のテスト配置矛盾 | implementer の解決（better-sqlite3 が解決できる packages/db/test/ に直接テストを配置）を追認。仕様書本文は修正しない（P1_CLEARED 後の editorial 差分を作らない — 本記録を正とする） |

| D-6 | 2026-07-30 | C1+C2 の異種二重コードレビュー結果の裁定 | **codex（P1 10 / P2 4 / P3 1）: 全 15 件採用・修正済み**。**claude（P1 1 / P2 3 / P3 8）: 8 件採用**（P1 = codex 修正 #8 が作った除外粒度不一致による applied milestone 恒久上書き — friend×cohort 粒度への修正 / CI への db テスト追加 / 予算定数の実測補正 / 日時オフセット検証 / CAS 打ち切りの可視化 / §13 未充足テスト 3 本 / 診断 sync の push context）・**4 件棄却**（shuffled の非決定性 = 意図した設計・deferredScans で観測可 / ensureTagByName の遷移前実行 = バッチ同梱の前提 / intake retry の pending 残置成功 = 完遂は自己修復が担う設計どおり / DDL 乖離 3 点 = benign 確認済み）。6h invocation 予算の観測ノート（配信ジョブ同居）は C3 の設計入力として記録 |

| D-7 | 2026-07-30 | C3 実装時の判断リスト外決定 9 件（tombstone 事実の upsert 前一括先読み / upsert unresolved = 同期失敗 / PAGE_WORST_COST 560 / 完走時 lastErrorAt も null 化（診断 sync との意図的差分）/ counts.updated に watermarkOnly 合算 / resolve 再導出失敗 = 500 でマーク残置 / 複数 OA config エラーの全 OA 記録 / milestone 観測のシャッフル / 不正行時も派生手順は実行して checkpoint のみ据え置き） | **全件承認**。web 側（integrity-error-list の説明会セクション・api.juku 拡張）は C3 スコープから C4 へ移管（実装エージェントの明示報告どおり） |

| D-8 | 2026-07-30 | C3 の異種二重コードレビュー裁定（codex P1 12 / P2 1・claude P1 1 / P2 2 / P3 6） | **採用 13 件**（tombstone detail の milestone 事実 / 観測の差分方式化 + 下流予約 remaining÷2（累積比例消費と self-heal 飢餓の解消）/ 失敗パスの lastCounts / 同時 tombstone 相互アリバイ / cohort UPDATE 再試行 / next 欠落 = 失敗 / sessionDate 実在日 / upsert・status CAS の incremental spend / 再導出 per-target 化 / Z-1 の quiet partial 区別 / fetch timeout / configGuard 接合テスト + 並行 PUT テスト改名）。**棄却 5 件**: codex :928 unresolved 欠落 = 事実誤認（実在・codex 自身も確認）/ :949 deferred で完走 checkpoint = 設計どおり（checkpoint は fetch watermark・派生手順は毎 tick 決定的再計算）/ ミリ秒精度検証 = 検証契約は parse 可能性（§4 手順 4）/ cancelledAt 検証 = ミラー最小限保存の非消費フィールド / JSON 本文 500 = リポジトリ既存パターンとの一貫性優先 |

| D-9 | 2026-07-30 | C4 実装時の判断リスト外決定 8 件（KPI 意味論テストの packages/db 配置（2 層構成）/ 説明会側 OA = config 持ち主 → 行 distinct フォールバック（OA 移管中の誤「未連携」回避）/ seminarTagIds は参照専用（閲覧でタグを生やさない）/ round=all 許容 / 日次範囲の退化 → 28 日 + 400 日クランプ / 友だち追加系列 OA のフォールバックと milestone の両 OA 合算 / 複数 OA config = configBroken へ畳む / 無効 URL の既定復帰リトライ 1 回） + Z-3 適用 | **全件承認**。**空席定義の差異**（ダッシュボード = Phase 1 §6-1 算式・選考ボード = per-class max(0,·) + 母集団差 → 定員超過時に同ラベル別値）は両実装とも各自の仕様に忠実なため**変更せず**、PR 説明に記載してユーザー裁定に委ねる |

| D-10 | 2026-07-30 | C4 の異種二重コードレビュー裁定（codex P1 8 / P2 3・claude P1 1 / P2 4 / P3 14 — 重複 3 件統合） | **採用 19 件**（説明会未確定時の経由率 null 化（0.0% 誤表示 = マージ直後の既定状態）/ KPI 9 分母に未紐づけ M / 応答に実効 seminarAccountId 欄 / multiAccountCohort 時は applied 系列を除外 / fetchApi 例外化で不発火だった既定復帰リトライ / boardStatusHref の round 貫通 / 反転区間ガード / 1 点 polyline / metadata.* パラメータ上限 / seminarLinked の tombstone 除外 / registered 欄の改名 / チャート定数の一元化 / unassigned の OA 絞り / config パネルの props 追随 / 未知系列フォールバック / Promise.all 化 / 文言 3 件 / テスト補強 2 件）。**棄却 4 件**: KPI 4/6/7 の OA 非限定（applications は必ず form_settings 由来の OA を持つため「form_settings なき OA の応募」は構造的に発生せず、選考ボードとの数字一致を優先）/ multiAccountCohort での openSeats 数値維持（juku_classes は OA 非スコープの定員契約）/ 応募段クリック先（§6-1 5 の要求どおり・母集団差は仕様の設計）/ rules 乖離（SSOT が既存踏襲を指定） |

| D-11 | 2026-07-30 | C5（webhook-relay 4 本目）のレビューゲート | **codex パス省略**（軽微差分基準の適用）: env ゲート付きの純追加 15 行 + テスト 3 本。既存 3 本の不変・常時 200 応答はテストが固定し、変更面全体（relay は 143 行の単一ファイル）をメインが直読済み。C4 実装エージェントとメインの編集衝突（idle 通知の誤読による二重着手）は targets 1 箇所で発生したが、エージェントが統合し重複なしをメインが検査確認 |

## 各ラウンドの反映方針（要旨）

- R1〜R6 の P1 は全 82 件（35+9+6+10+8+7 — 重複含む延べ）を**全件反映**（却下 0 件）。個別の修正内容は本文 §17 変更履歴（v0.2〜v0.7）と scratchpad の fixnote が正
- P2 は R1 の 16 件のみ発生し、全件を同時反映（R2 以降 P2 報告なし）
