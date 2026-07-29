# maginavi-juku-crm-implementation.md — レビュー decision log

cycle: `juku-impl-20260729T010642` / reviewer: Codex CLI(GPT-5.6 Sol。R1=xhigh・R2+=high ラダー)/ 修正: Claude(メインセッション)。context にコード実物 6 ファイル(forms.ts / form.ts / booking-state.ts / liff-auth.ts / booking-idempotency.ts / role-guard.ts)を添付。

## ラウンド推移

| R | P1 | 主な論点(全件反映。個別の修正内容は変更履歴と fix note に記録) |
|---|---|---|
| 1 | 28(+P2 12/P3 1) | v0.1 の設計穴の一斉検出: 冪等テーブルの制約不適合・form_settings の OA/一意性・orphan 検知・reward フラグ貫通・二重送信経路・juku 分岐の明文化・draft/opened の認証・export・不足 API 群・遷移の原子性・順位一意性・複合 FK・actor 監査・requireRole 時期・診断縮退・runs の期スコープ・テストゲート・alt-contact・rendered_content・Flex 置換 ほか → v0.2 全面改稿 |
| 2 | 14 | フラグテーブル脱落復旧・claim 一本化/位置・引き継ぎ規則・OA スコープ・actor FK(env-owner)・link 後の重複再判定・楽観契約統一・バッチ条件化・adminTarget 付随処理・form-settings ロック・3 hash ゲート・宛先 INSERT claim 統一・rendered_message_type |
| 3 | 11 | both-NULL claim 409 化・form_submissions.idempotency_key(053)・confirmation_status 永続 claim・キー照合の最優先化・キー採番規則統一・一括の逐次適用モデル・friend-candidates OA スコープ・3 hash 保存・targets_hash 拡張・message_type hash・UPSERT/INSERT 統一 |
| 4 | 7 | 照合の本人性(form_id+line_user_id)・purge 廃止(永続)・form-submissions CRUD 変更明記・053 名称統一・宛先 fence 強化・alt-contact 残骸・confirmation sending の列挙/解消 API |
| 5 | 3 | stale fence 根拠の再構成・sending 残留の解消経路明文化・alt-contact 規則一本化 |
| 6 | 4 | **Workers 実行モデルの前提誤りを指摘され設計変更**: stale 自動 failed 化を廃止し「未解消 run がある間は新規開始を 409 拒否」(並走ゼロ)へ。adminTarget=rejected の理由必須・NOT NULL 共通規則(SQLite の CHECK/UNIQUE は NULL 素通し)・楽観制御を rev(UUID トークン)に変更 |
| 7 | 6 | **フロア停止発動(R5〜R7: 3→4→6)→ メイン裁定: 全件「今直す」**(下表) |

## R7 フロア停止の裁定(2026-07-29)

| 残 P1 | 裁定 | 処置 |
|---|---|---|
| run に期待宛先集合が無く途中完了化できる | 今直す | runs に expected_targets(JSON)を保存し、完了評価は「期待宛先全員に確定行がある」ことを条件に |
| rev 導入後の updated_at 残骸 | 今直す | §4 共通条項・bulk 競合判定・§7-14 を rev/expectedRev に掃引 |
| transition ★ が staff の通常遷移を塞ぐ | 今直す | エンドポイントは staff 可とし、body に adminTarget がある場合のみハンドラ内で owner/admin 検査 |
| adminTarget body の契約不足 | 今直す | {adminTarget, reason 必須, classCode?(当選系必須), rejectionReason?(rejected 必須), expectedRev} を明記 |
| 応募作成後・副作用前の中断が検知不能 | 今直す | integrity 列挙 (a) を「integrity_error 持ち または applied かつ confirmation_status='pending' かつ作成 10 分超(副作用未完の疑い)」に拡張 |
| confirm-resolve(failed)後の retry と遅延旧 push の重複 | 今直す(残余明記) | failed 解消は「OA Manager で実配信なしを確認した場合のみ」を操作条件として明記。LINE 送信は取り消し不能のため遅延配信の残余リスクは運用ガードで受容(unknown resolve と同じ思想) |

## 横断的な運用メモ

- 「Phase 2 実装詳細の混在」系の却下は本ループでは発生せず(実装詳細が主題のため標準観点のまま)
- 反映の記録は fix note 群(scratchpad・セッション限り)と本書変更履歴。恒久記録は本 decision log が正

## R10〜R12 フロア停止の裁定(2026-07-29。通知の後着残余リスク)

R8 以降、単一論点(「claim 済みのまま無期限停止した旧 invocation が resolve/close 後に復活して旧通知 1 通を送る」)の実害列挙が段階的に精緻化された(R10: 未着手フェンス / R11: 時間上限の撤回 / R12: 別種通知との矛盾 2 通ケース)。

**裁定(メイン)**: この残余は外部 push(LINE API)が取消不能な非トランザクション操作である以上、**いかなる設計でも根絶できない**(分散システムの一般制約)。本書の防御は 3 層 — ①条件付き INSERT(未着手宛先の構造的保護)②push 直前の再確認(大半の復活を停止)③運用ガード(resolve 前・通知整合警告時の OA Manager 実配信確認)— であり、残る発生条件は「再確認直後の無期限停止 + resolve + 状態変更 + 別種送信の後の復活」という極端な複合。**受容し、実害 3 態様((a) 記録乖離 (b) 重複伝達 (c) 別種矛盾)を本文に明記した上でループのゲートから外す**。以降のレビューで同一残余の再指摘が出た場合は本裁定を根拠に却下する。

## 完走記録(2026-07-29)

R13〜R22 は通知・冪等・遷移の細部整合の収束テール(seed の bootstrap 非反映 / claim のスナップショット一致 / 順位詰めの負数退避 / 確定・resolve・alt-contact の単一バッチ + rev トークン条件化 / verify の例外捕捉 / 互換一致 / COALESCE 採番 ほか — 全件反映)。R19 で P1=0(high)→ xhigh 新規パス(R20)が 4 件、R21 3 件、R22 2 件を検出し全件反映 → **R23(xhigh)NO_ISSUES_FOUND で P1_CLEARED 確定**。フロア停止は計 3 回(R7・R10〜R12・R16〜R18)発動し、いずれもメイン裁定(今直す / 受容裁定)で解消。
