# 志望校選び塾 CRM 実装要件定義書

<!-- review-status: P1_CLEARED sha=34e6230e48f5 cycle=juku-impl-20260729T010642 -->
> **📋 Review with Codex ステータス**
> - **状態**: 🟢 P1=0 達成(Round 23・Codex xhigh / 2026-07-29。P1 推移: R1 28 → R2 14 → R3 11 → R4 7 → R5 3 → R6 4 → R7 6(フロア停止裁定) → R8 2 → R9 2 → R10 1 → R11 1 → R12 1(受容裁定) → R13 3 → R14 2 → R15 2 → R16 1 → R17 1 → R18 1 → R19 0(high) → R20(xhigh) 4 → R21 3 → R22 2 → **R23 0(xhigh 確定)**。裁定は maginavi-juku-crm-implementation.review-decisions.md)
> - **フェーズ**: 2/2 実装要件定義書
> - **次のタスク**: ✅ implementer へ委譲して実装開始(本ドキュメントを実装の SSOT とする。orchestration スキルの P1_CLEARED 委譲スイッチ参照)

## 未確定事項

なし(外部待ちの論点(診断 I/F §12-2・通知文面 §12-4 等)は Phase 1 の暫定方針を仕様とし、本書では縮退実装 + 差し替えポイントの分離で吸収する。決定が変われば P1_CLEARED 後の差分検査で処理)

## 文書情報

> **フェーズ:** 2/2(コード精査に基づく実装計画)
> **正本(Phase 1):** `docs/maginavi-juku-crm-spec.md`(P1_CLEARED sha=022836ce9e4c)/ `docs/maginavi-juku-crm-screens.md`(P1_CLEARED sha=038ff8ef9c6c)/ `docs/maginavi-juku-crm-form-fields.json`(RD-13)
> **版:** 0.2(2026-07-29)

本書は「どのファイルに何を作るか」を確定する。**要件の意味・画面の形は Phase 1 が正**であり、本書では繰り返さない(参照のみ)。実装者は本書 + Phase 1 の 3 ファイルを SSOT として作業し、§7 の実装時判断リストにない設計判断が必要になったら停止して報告する。

## 1. 実装方針の骨格(既存パターンの流用マップ)

| 要件(Phase 1) | 流用する既存実装 | 備考 |
|---|---|---|
| LIFF ID トークンのサーバー検証 | `apps/worker/src/services/liff-auth.ts` の `verifyCallerLineUserId(authHeader, env)` | `routes/events.ts:626` ほかが標準呼び出し例 |
| 送信の冪等化 | `booking.ts:283-315` の「Idempotency-Key ヘッダ → idToken 検証 → 本処理」**フローのみ**流用 | テーブルは**新設** `juku_idempotency_keys`(§2.1)。既存 `booking_idempotency_keys` は line_account_id / friend_id が NOT NULL で未紐づけ応募を扱えず、lookup 後保存方式は同時リクエストの先行 claim ができないため共用しない。新テーブルは **INSERT の claim 先行方式**(§3 の submit フロー) |
| 状態遷移 T1〜T14 | `services/booking-state.ts` の `TRANSITIONS` + 3 関数 | 同型の `juku-state.ts` を新設。付随処理は §4.2 の遷移トランザクション |
| ロール制限 | `middleware/role-guard.ts` の `requireRole('owner','admin')` | `routes/staff.ts:73` ほかが適用例 |
| 通知実行の排他 | 方式は `services/broadcast.ts` の楽観ロックに準拠しつつ、**claim は部分 UNIQUE INDEX**で原子化(§2.1 juku_notification_runs) | 存在確認→INSERT の 2 手は競合するため採らない |
| ブロック済み判定 | `friends.is_following = 0`(`routes/webhook.ts:327-332` が更新) | 既存配信の除外(`broadcast.ts:102` ほか)と同じ列 |
| タグ付与 | `services/friend-tag-attach.ts` の `attachTagAndFireSideEffects`(INSERT OR IGNORE で冪等) | juku-intake からのみ呼ぶ(§3 の二重送信防止) |
| messages_log 書き込み | `routes/forms.ts:684-693` のループ INSERT パターン | `source='juku_notification'`。**`line_account_id` も保存する**(流用元は未保存 — 通知の送信 OA を監査可能にする) |
| テスト送信の宛先 | `routes/account-settings.ts:13-59`(`account_settings` の `key='test_recipients'`) | アカウントは応募フォームの `juku_form_settings.line_account_id`(§2.1)と同一 |
| Flex プレビュー | `apps/web/src/components/flex-preview.tsx` | そのまま流用 |
| サイドバーのロール別非表示 | `components/layout/sidebar.tsx:277-280` の `staffRole` フィルタ | 表示制御はクライアント便宜。認可はサーバーの requireRole が正 |
| 通知テンプレート | `routes/templates.ts` + `packages/db/src/templates.ts`(`templates` テーブル) | `message_templates` は使わない(Phase 1 決定) |

## 2. データモデル(物理設計)

### 2.1 新規マイグレーション

番号は **052 から**(現最大 051。番号衝突が既存に 6 組あるが、CI は `ls | sort` + `_migrations` 台帳(ファイル名キー)で適用するため sort 順だけが要件)。作成後に `pnpm --dir packages/db generate:bootstrap` で `bootstrap.sql`(と `bootstrap-meta.json`)を再生成する(前例: commit a40cf5b)。

**共通規則**: 列挙値の列(status / result / type / kind / round 等)には CHECK 制約を付け、**排他・一意性・状態判定に関与する列(status / result / type / kind / superseded / archived / duplicate_cleared / is_open / confirmation_status 等)は NOT NULL(+DEFAULT)にする**(SQLite の CHECK・UNIQUE は NULL を素通しするため、NULL で一回性・排他・「最新 1 件」保証を回避できてしまう)。application_id / friend_id / template_id / form_id / form_submission_id の参照列には FOREIGN KEY を付ける。**例外: actor_staff_id は FK を付けない**(環境変数 API_KEY 認証は DB 行を持たない擬似 staff `id=env-owner` を返すため、FK があると履歴 INSERT が違反する — ID 文字列のスナップショットとして保存)。ロールバックは全テーブル残置(spec §10)・破壊的変更なし。一度 push した migration は変更しない(修正は新番号)。

**`052_juku_selection.sql`** — 新規 **11 テーブル** + seed:

| テーブル | 主なカラムと制約 |
|---|---|
| `juku_applications` | id TEXT PK(UUIDv4)、line_account_id NOT NULL(`juku_form_settings` から複製)、cohort TEXT NOT NULL、round INTEGER NOT NULL、form_submission_id UNIQUE NOT NULL(FK)、friend_id NULL(FK)、status CHECK(8 値: `applied/screening/accepted/confirmed/waitlisted/rejected/promoted/withdrawn`)、rejection_reason CHECK NULL(`slot/mismatch/other`)、class_code TEXT NULL、waitlist_rank INTEGER NULL、note TEXT、duplicate_of TEXT NULL(FK 自己参照)、duplicate_kind CHECK NULL(`old/new`)、duplicate_cleared INTEGER DEFAULT 0、promotion_deadline TEXT NULL、integrity_error TEXT NULL(部分失敗の内訳 JSON)、**rev TEXT NOT NULL(不透明な操作トークン = UUID。全書き込みで新しい UUID に更新し、楽観制御は expectedRev/rev の一致で行う — updated_at の時刻値は同時刻衝突があり条件化に使えないため表示専用)**、**confirmation_status NOT NULL CHECK(`pending/sending/sent/failed`)DEFAULT 'pending'**(受付確認送信の永続 claim — intake は 'pending'/'failed' からの楽観 UPDATE で 'sending' を確保してから push し、成功で 'sent'。並行再開は 0 行更新でスキップ。push 後の中断は 'sending' のまま残り integrity 一覧で「送信状態不明」として手動確認 — 通知の unknown と同じ思想で自動再送しない)、created_at/updated_at。**複合 FK (cohort, class_code) → juku_classes(cohort, code)**(別期・実在しないクラスへの配席を DB が拒否)。**部分 UNIQUE INDEX (cohort, waitlist_rank) WHERE waitlist_rank IS NOT NULL**(重複順位の DB 保証) |
| `juku_activity_log` | id、application_id NOT NULL(FK)、kind CHECK(9 種: `status/seat/rank/memo/flag/link/duplicate_clear/intake_retry/notification`)、detail TEXT(JSON)、**actor_staff_id TEXT NULL(FK なし — 共通規則の例外)+ actor_name TEXT**(改名・同名に耐える監査主体 = ID スナップショット。env 認証は `env-owner`、system 起点は NULL + name='system')、reason TEXT NULL、created_at |
| `juku_notifications` | id、application_id NOT NULL(FK)、type CHECK(4 値)、result CHECK(5 値: `sending/success/failed/unknown/alt_contact`)、run_id TEXT NULL(FK)、template_id NULL(FK)、**sent_friend_id / sent_line_user_id TEXT NULL(claim 時の宛先スナップショット — 送信後に friend の解除・再紐づけが起きても resolve(success)の messages_log 記録と監査を「実際に送った宛先」で行える)**、**rendered_content TEXT NULL + rendered_message_type CHECK(`text/flex`)NULL(展開済み本文とメッセージ種別 — sending 記録時にスナップショット。テンプレートが後から編集・種別変更されても unknown→success 解消時に messages_log へ正確に復元できる)**、actor_staff_id/actor_name、application_status_at_send、failure_reason NULL、alt_contact_at NULL、messages_log_id NULL、**rev TEXT NOT NULL**(juku_applications と同じ不透明 UUID トークン — 確定・resolve のバッチ条件化に使用)、created_at/updated_at。**UNIQUE(application_id, type)** — 「1 回まで」の DB 保証。行の作成・更新規則は `juku-notifications.ts`(§3)の INSERT claim + 確定 UPDATE + alt-contact 規則(行なし INSERT / failed 行 UPDATE / success・sending・unknown は 409)が正 |
| `juku_notification_runs` | id、**cohort NOT NULL**、round NOT NULL、type、status NOT NULL CHECK(`running/done/failed`)、variable_values TEXT(JSON)、**expected_targets TEXT NOT NULL**(run 作成時の「送信できる」集合の **per-target スナップショット** `[{applicationId, friendId, lineUserId, status, classCode}, ...]` の JSON — targets_hash と同源で、完了評価の基準かつ宛先 claim の一致検証の基準)、actor_staff_id/actor_name、started_at/finished_at。**部分 UNIQUE INDEX (cohort, type) WHERE status='running'** — INSERT 自体が原子的 claim(競合は UNIQUE 違反で 409)。**並走を作らない設計(stale の自動 failed 化はしない)**: Workers の HTTP invocation には確実な wall-clock 上限がないため、**running(未解消)の run が残っている間、新 run の開始は 409 で拒否**し、未確定宛先一覧への導線を返す。run の完了評価は「expected_targets の全員に確定状態(success/failed/alt_contact)の宛先行が存在する」ことを条件に summary 取得時に done/failed へ確定(ループ途中の部分的な子行だけで完了化できない)。**クラッシュした run の手動クローズ**: POST `/api/juku/notifications/runs/:id/close` ★ — 配下に未確定の宛先行(sending・unknown)が 1 件も残っていないことを条件に、宛先行が未作成の expected_targets を「未着手」として除外して run を failed に確定する(未着手分は消化されておらず次回 send の対象に自然に戻る。宛先行ゼロで中断した run も解消できる)。**旧 invocation へのフェンスと残余リスク**: ①宛先行の claim は条件付き INSERT — `INSERT ... SELECT ... WHERE EXISTS(自 run_id が status='running') AND <対象条件>`。**<対象条件> = claim 時点の現在値(応募の status・class_code・friend_id・friend の line_user_id・is_following=1・重複扱いでない)が、expected_targets に保存した当該宛先のテスト時スナップショットと完全一致すること** — run 開始後の状態変更・配席変更・再紐づけ・ブロックのいずれでも claim が 0 行になり、**テスト済みと異なる宛先・内容への送信は起きない**(spec §7.5.2 の送信直前再抽出とステータス整合を宛先単位で保証。claim されなかった宛先は未消化のまま次回、再テストの上で送る)。close 後は旧 invocation の新規 claim も 0 行になり、**未着手宛先への旧内容送信は構造的に発生しない** ②push 直前に「自 run='running' かつ 自宛先行 result='sending'(未解消)かつ <対象条件> が依然成立」を再確認してから push する — 停止していた旧 invocation の大半はここで止まる。**ただし再確認と push の間にも旧 invocation は任意時間停止し得るため、resolve/close の後に旧 1 通が届く窓に時間上限は保証できない**(外部 push は取消不能の非トランザクション操作)。実害の上限を正確に言うと: 宛先 UNIQUE により**同一応募者×同一種別で LINE 送信が 2 通になることは不可能**(旧 invocation の push は自分が claim した 1 行に対する 1 回のみ)。起き得るのは (a) failed と記録した宛先に旧 1 通が後から届く「記録と実態の乖離」(b) 乖離に気づかず代替連絡・個別対応を行った場合の「LINE + 個別連絡の重複伝達」(c) **resolve 後に応募の状態を変更して別種の通知を送った後で旧種の 1 通が後着し、矛盾する 2 種(例: 当選と落選)が届く** — UNIQUE は同一種別内の 2 通しか防がない。発生条件は「push 直前の再確認を通過した直後に無期限停止した invocation が、resolve・状態変更・別種送信のすべての後に復活する」という複合であり、設計での根絶は外部 push の取消不能性ゆえに不可能。緩和: resolve('failed')の前の OA Manager 実配信確認(§4.4)に加え、**通知送信済み応募の状態変更時に出る通知整合警告(spec §7.4.1)の時点で OA Manager を再確認する**ことを操作条件とする。**この残余リスクの受容は decision log(maginavi-juku-crm-implementation.review-decisions.md)の裁定事項** |
| `juku_notification_tests` | id、cohort、round、type、template_id、**template_content_hash / variables_hash / targets_hash TEXT**(各 sha256。template_content_hash は **message_type + 本文**(同一本文の text↔Flex 切替も検出)。targets_hash は**「送信できる」集合の各人 `{applicationId, friendId, lineUserId, status, classCode}` + 除外内訳の件数**のスナップショット — 紐づけ変更・ブロック状態・重複扱い・通知消化・配席のいずれの変化でも hash が変わりテストが無効化される)、tested_at、actor_staff_id。**send API がサーバー側でテストゲートを検証する根拠**(§4.3) |
| `juku_diagnosis_results` | id、external_id UNIQUE、line_user_id、application_id NULL(FK)、taken_at、payload TEXT(JSON: §7.3.2 一式)、received_at、link_kind CHECK(`auto/manual`)NULL、superseded INTEGER DEFAULT 0、archived INTEGER DEFAULT 0、created_at。**部分 UNIQUE INDEX (application_id) WHERE application_id IS NOT NULL AND superseded=0** — 「応募の最新診断は 1 件」を DB が保証(差し替えは同一バッチで旧を superseded=1 → 新を紐づけ) |
| `juku_classes` | cohort、code、weekday_time、schedule、capacity INTEGER DEFAULT 4。PK(cohort, code)。052 内で 10月期 10 クラスを seed(RD-13 の選択肢文字列から転記)。**注意: `generate-bootstrap.mjs` の bootstrap.sql は DDL のみで INSERT を含まない** — 本番は migrations 経路(CI)で seed されるが、bootstrap.sql から作る新規ローカル DB では空になるため §6 のローカル手順で 052 を追加適用する。画面から編集しない(RD-14 §3-7) |
| `juku_form_settings` | form_id TEXT PK(FK forms)、**line_account_id NOT NULL**(応募の所属 OA・push 用トークン・test_recipients の解決元)、cohort NOT NULL、round NOT NULL、is_open INTEGER DEFAULT 1。**UNIQUE(cohort, round)** — 「1 募集ラウンド = 1 フォーム」の DB 保証 |
| `juku_form_drafts` | id、form_id NOT NULL(FK)、line_user_id NOT NULL、data TEXT(JSON)、section_index INTEGER、updated_at。UNIQUE(form_id, line_user_id)。**送信成功時に削除**(§3 submit フロー — 送信済み回答の再復元による再送誘発を防ぐ) |
| `friend_selection_flags` | id、friend_id NOT NULL(FK friends)、kind CHECK(`caution/priority`)、reason TEXT、actor_staff_id/actor_name、created_at。UNIQUE(friend_id, kind)。**friend 紐づき(期またぎ — spec §7.4.3)** |
| `juku_idempotency_keys` | key TEXT PK、**form_id TEXT NOT NULL**、line_user_id TEXT NULL、form_submission_id TEXT NULL(補助)、response TEXT NULL、created_at。**INSERT(claim)先行方式**(§3)。**purge しない(永続)** — 応募は 1 回性の送信で件数が小さく、期限削除は form_submissions.idempotency_key の永続 UNIQUE・復元 lookup と矛盾するため。募集期の後片づけでフォームごと削除するのは可 |

**`053_forms_juku_columns.sql`** — 既存テーブルへの非破壊 ADD COLUMN(044_forms_og.sql と同型):
- `ALTER TABLE forms ADD COLUMN disable_reward_resolution INTEGER NOT NULL DEFAULT 0`
- `ALTER TABLE form_submissions ADD COLUMN idempotency_key TEXT` + 部分 UNIQUE INDEX(WHERE idempotency_key IS NOT NULL)— **submission の作成 INSERT 自体に key を刻む**(claim 行への追記を待たずに原子化。応答喪失後の復元は `form_submissions WHERE idempotency_key=?` で引く — §3 submit フロー)

状態・遷移の日本語表示名は web 側の定数で持つ(DB は英語コード)。fields JSON の拡張属性は `forms.fields` 内なので DDL 不要。

### 2.2 共有型と export

- `packages/shared/src/juku.ts` 新設(camelCase: `JukuApplication`/`JukuApplicationStatus`/`JukuNotification`/`JukuNotificationRun`/`JukuDiagnosisResult`/`JukuClass`/`SelectionFlag`/`JukuActivityLogEntry`/`JukuFormSettings`)+ **`packages/shared/src/index.ts` に export 追加**
- `packages/db/src/juku-*.ts` 新設(§3)+ **`packages/db/src/index.ts` に export 追加**
- `packages/db/src/forms.ts`: `Form` 型・`CreateFormInput`/`UpdateFormInput`・各 CRUD に `disable_reward_resolution` を追加(053 と 3 点セット)。`routes/forms.ts` の `serializeForm` / POST / PUT にも同フィールドを通す — **管理 API から値 1 のフォームを作れること**(応募フォーム投入手順 §7-12 の前提)

### 2.3 診断連携の状態(モデル)

`account_settings` の `key='juku_diagnosis_sync_status'` に JSON `{lastSuccessAt, lastErrorAt, lastError}` を保存(`setAccountSetting` 流用)。一覧 API がこれを返し、web は「**キーが存在し、かつ lastSuccessAt が 24 時間超 or 直近が失敗**」のとき連携停止帯を表示。**キー未作成(I/F 未開通)の間は帯を出さない**(診断セルは全員「未」— spec §11 の縮退と一致)。

## 3. 変更ファイル一覧(必須要素①)

### 新規(バックエンド)

| ファイル | 内容 |
|---|---|
| `packages/db/migrations/052_juku_selection.sql` / `053_forms_juku_columns.sql` | §2.1 |
| `packages/db/src/form-submissions.ts`(相当ファイル) | `FormSubmission` 型・`CreateFormSubmissionInput`・INSERT SQL に `idempotency_key` を追加(⑥で保存できるようにする) |
| `packages/db/bootstrap.sql` / `bootstrap-meta.json` | `generate:bootstrap` による再生成(変更ファイルとしてコミットに含める) |
| `packages/db/src/juku-applications.ts` | CRUD + 一覧集約(friend/最新診断/通知/フラグ JOIN。15 列分)+ 重複判定(friend×cohort×round)+ 遷移トランザクション用の複合 UPDATE 群 |
| `packages/db/src/juku-notifications.ts` | 通知記録(**INSERT claim(衝突 = スキップ)+ 状態確定 UPDATE** — UPSERT は使わない(排他 fence が破れる)。alt-contact のみ「行なし = INSERT / failed 行 = result を alt_contact に UPDATE。success・sending・unknown の行には 409(既に送達済み or 状態未確定)」)・run の claim/確定・tests の 3 hash 保存照合 |
| `packages/db/src/juku-diagnosis.ts` | external_id upsert・未突合プール(archived=0)・紐づけ/解除/差し替え(単一バッチ)/対象外/取り消し |
| `packages/db/src/juku-flags.ts` / `juku-classes.ts` / `juku-drafts.ts` / `juku-form-settings.ts` / `juku-idempotency.ts` | 各テーブルの薄い CRUD(idempotency は claim 先行方式) |
| `apps/worker/src/services/juku-state.ts` | T1〜T14 の `TRANSITIONS`(booking-state 同型)+ `transitionGuards`。**任意遷移(admin override)も本サービスの関数として実装**(遷移表バイパス + 通常ガード維持 — spec §7.4.1) |
| `apps/worker/src/services/juku-intake.ts` | 応募受付(**claim 済み前提** — claim は forms.ts submit ハンドラのみ): 応募作成(line_account_id/cohort/round は form_settings から)→ 重複判定 → タグ付与 → 受付確認送信 → draft 削除。再入可能(intake 途中の中断からの再開・retry API から同じ関数を呼ぶ)。**副作用の失敗は integrity_error に記録**。**応募作成自体の失敗は form_submission が orphan として残る** — 検知は §4.4 の integrity API(orphan = juku フォームの form_submissions のうち juku_applications に対応行が無いもの)、再実行は formSubmissionId ベース |
| `apps/worker/src/services/juku-notifier.ts` | 対象抽出(状態×cohort×round)・7 種内訳(相互排他)・宛先ループ(sending + rendered_content 先行記録 → push → 確定)・promotion_deadline 設定・定員超過ブロック判定・テストゲート検証(hash 照合) |
| `apps/worker/src/services/juku-validation.ts` | fields 定義ベースのサーバー検証(spec §7.1.3 の全範囲) |
| `apps/worker/src/services/juku-diagnosis-sync.ts` | adapter インターフェース(`fetchByUserId`/`listByDateRange`)+ stub。**I/F 未開通の間、取り込み経路は存在しない = 未突合プールは空で、紐づけ UI は空状態で動作する**(spec §11 の「診断なし縮退」と一致 — 手動での結果登録機能は作らない)。開通後は adapter 実装を差し込み、sync 成否を §2.3 に記録 |
| `apps/worker/src/routes/juku.ts` | §4 の API。`index.ts` にマウント |

### 変更(バックエンド)

| ファイル | 変更 |
|---|---|
| `apps/worker/src/routes/forms.ts` | **分岐の原則: `juku_form_settings` に登録があるフォームだけ juku 経路。未登録フォームは検証・partial・副作用とも完全に従来経路(1 行も挙動を変えない)**。juku 経路の submit の順序: ①`verifyCallerLineUserId` を **try/catch で包んで**呼ぶ(戻り値 null に加えて **例外(LINE verify API 障害・getLineAccounts 失敗)も「検証不能」として扱い**、未紐づけ応募として受付 — 現行実装は例外を捕捉せず throw するため、素で呼ぶと 500 で応募を拒否してしまう)→ ②**同一 Idempotency-Key の既存記録の照合**(**照合条件は key + form_id の一致 + line_user_id の互換一致**(両方非 NULL なら完全一致を要求。**片方が NULL なら一致とみなす** — 初回は検証不能で NULL 受付 → 再送で検証成功(またはその逆)という検証可否の変動で、保持中のキーが恒久 409 になるのを防ぐ。キーはクライアント生成の推測不能な UUID で form_id 一致も必須のため、この緩和で他人の回答に到達するには 128bit の衝突が必要)— 別利用者・別フォームが同じキーを提示しても他人の回答へ到達できない。一致した claim に response があれば即返却 / `form_submissions WHERE idempotency_key=?`(かつ form_id 一致 — **本人性は対応する claim 行の line_user_id 互換一致のみで判定**。submission に userId 列は無い)に保存済みなら intake を再開して返却 — **受付済み送信の再送は is_open・validation を再評価しない**(締切後の応答喪失再送を 403 にしない)。条件不一致のキー衝突は 409)→ ③`is_open` 確認(0 なら 403 + 締切文言)→ ④`juku-validation`(400)→ ⑤claim(INSERT: key + form_id + line_user_id)→ ⑥`createFormSubmission`(**INSERT に idempotency_key を刻む** — 053・§2.2 の CRUD 変更)→ ⑦`juku-intake`(claim 済み前提 — claim は submit ハンドラの 1 箇所のみ)→ ⑧応答を claim 行の response に保存。
**claim 衝突時(⑤で UNIQUE 違反)**: ② と同じ照合で response 返却 / intake 再開。どちらも無ければ**先行リクエストが実行中とみなし 409 + Retry-After: 3**(即時引継ぎしない — 二重 submission の防止。claim の created_at が 60 秒超なら先行は死んだとみなし、form_id 一致 + line_user_id の**互換一致**(② と同じ規則)で引き継いで ⑥ から再開)。**本人性の照合はすべて claim 行を正とする**: form_submissions は line_user_id 列を持たないため、保存済み submission の復元(②)は `form_submissions` の key + form_id 一致で行を特定し、本人性は対応する claim 行の line_user_id 互換一致で判定する(submission 側に userId 一致を要求しない) — NULL claim 後の認証成功再送が恒久 409 にならない。
**クライアントのキー規則**(form.ts): キーは「送信試行」単位 — **送信ボタン押下時に採番して sessionStorage に保持し、2xx 応答でクリア**。応答喪失(タイムアウト・通信断)後の再送(自動リトライ・再度の送信ボタン)は保持中の同キーを使う。検証エラー(400/403)は試行の完了 = キーをクリアし、修正後の送信は新キー。(claim は永続のため、キーが残っている限り再送は常に②の照合で解決される)。**friend 解決の OA スコープ**: 検証済み userId からの friends 解決は `juku_form_settings.line_account_id` でスコープした専用クエリで行う(`verifyCallerLineUserId` は全 Login チャネルを検証候補にするため、別 OA の friend への誤紐づけを防ぐ)。**juku 経路では既存副作用ブロック(metadata マージ・タグ・シナリオ・reward・on_submit_message)を丸ごとスキップ**(受付確認・タグは juku-intake が一元実行 — 二重送信防止)。reward ガードは非 juku フォームにも適用: `disable_reward_resolution=1` なら resolveRewardTemplate を呼ばない(forms.ts:491 の直前) |
| 〃(draft / opened) | juku フォームの draft は**新設の GET/PUT `/api/forms/:id/draft`** を使う(既存 POST /partial は既存フォーム専用に温存 — 挙動不変)。draft の GET/PUT と opened は `Authorization: Bearer <idToken>` を検証して line_user_id を確定(所有者分離)。opened は ID トークン由来の userId で friend 解決(users.id 誤送信の不整合を juku 経路で解消) |
| `apps/worker/src/routes/templates.ts` と forms.ts の変更系(POST/PUT/DELETE) | `requireRole('owner','admin')` 追加。**M1 で実施**(権限表違反の期間を作らない — §5) |
| `apps/worker/src/client/form.ts` | FormField 型拡張(4 属性)/ セクション段階表示・進捗・通過時検証 / juku フォーム判定(fields に section があるか)で draft API(GET/PUT)を使用 / **opened・draft・submit のすべてに `Authorization: Bearer ${liff.getIDToken()}` を付与**(form.ts:1187 で取得済みの idToken を流用)+ submit に `Idempotency-Key`(**送信ボタン押下時に採番・sessionStorage 保持・2xx でクリア** — キー規則の正は forms.ts 改修行の「クライアントのキー規則」) |
| `apps/worker/src/index.ts` | juku ルートのマウント / 6h tick(935-959 と同型)に「診断突合(開通後)」「閉鎖フォームの draft 削除」を追加(idempotency は永続・run の解消は summary 評価と手動 resolve で行うため、削除・回復ジョブなし) |
| `apps/web/src/lib/api.ts` | `api.juku = {applications, transitions, classes, notifications, diagnosis, flags, formSettings, integrity}` |
| `apps/web/src/components/layout/sidebar.tsx` | 「志望校選び塾」セクション(選考ボード/配席/通知★/紐づけ解消★。★は staffRole フィルタ) |
| `packages/db/src/index.ts` / `packages/shared/src/index.ts` / `packages/db/src/forms.ts` | §2.2 |

### 新規(フロントエンド。RD-14 の 5 画面)

v0.1 と同じ(app/juku/{page,seats,notifications,links} + components/juku/* — RD-14 のコンポーネント表が正。塗り主ボタンは `#047857` 以深 + 白文字)。

### テスト(実装ファイルと同階層)

worker(vitest):

- `juku-state.test.ts` — T1〜T14 全遷移・定義外拒否・任意遷移のガード維持(テーブル駆動)
- `juku-validation.test.ts` — requireAll/maxSelect/選択肢外/未知キー/型不正/最大長/email・tel 形式
- `juku-notifier.test.ts` — 内訳 7 種の相互排他と件数恒等式・二重送信防止(**宛先行 INSERT claim の排他 — 衝突はスキップ**)・定員超過ブロック・**テストゲート(3 hash の不一致 409)・run claim の競合(UNIQUE 違反)・未解消 run 存在時の開始拒否と sending 残留の解消経路**
- `juku-intake.test.ts` — **冪等 claim の並行(2 連 INSERT)**・重複判定(旧/新/別ラウンド/手動解除後)・部分失敗の記録と retry・**orphan submission の検知と再実行**
- `juku-routes.test.ts` — **★ エンドポイントの requireRole(staff トークンで 403)**・任意遷移 API・draft の所有者分離(他人の idToken で 404/403)・PATCH の楽観制御

web(vitest): `status-change-popover.test.tsx`(許可遷移のみ描画・T3/T8 配席必須・T5/T11 理由必須)/ `bulk-action-bar.test.tsx`(全件拒否モデル)/ `notification-wizard.test.tsx`(ゲート進行と件数恒等式)。その他の画面挙動は §6 の手動チェックリスト(Phase 1 受け入れ条件)で担保。

## 4. API 設計(`apps/worker/src/routes/juku.ts`)

認証は既定 Bearer(staff 全ロール)。★ = `requireRole('owner','admin')`。**書き込み系は body に `expectedRev` を取り、`UPDATE ... WHERE id=? AND rev=?` の楽観制御**(0 行更新 = 409 で最新を返す。rev は書き込みごとに新 UUID — §2.1)。

### 4.1 応募

| Method/Path | 内容 |
|---|---|
| GET `/api/juku/applications?cohort=&round=&...` | 一覧集約(RD-14 §1-3 の 9 フィルタ + ソート)。§2.3 の sync_status を同梱 |
| GET `/api/juku/applications/:id` | 詳細(回答全文・診断(最新+過去)・履歴・通知記録) |
| POST `/api/juku/applications/:id/transition` | 通常遷移(staff 可): `{action, classCode?, reason?, rejectionReason?, expectedRev}`。任意遷移(**body に adminTarget がある場合のみハンドラ内で owner/admin を検査** — エンドポイント全体には requireRole を付けない。staff の通常遷移を塞がないため): `{adminTarget: <status>, reason(必須), classCode?(当選系は必須), rejectionReason?(rejected は必須), expectedRev}` |
| POST `/api/juku/applications/bulk-transition` | T2/T4/T5。body: `{action, targets: [{id, expectedRev}], rejectionReason?}`。**2 段階**: ①事前検証 — 全対象の遷移可否を確認し、1 件でも不許可なら 400 + 対象外一覧(**Phase 1 の全件拒否モデル = この遷移可否の事前判定**)②実行 — 対象ごとに §4.2 の単一遷移トランザクションを**逐次適用**し、楽観競合(rev 不一致)が出た時点で停止して `{applied: [...], conflicted: id, remaining: [...]}` を返す(適用済みはそのまま・以降は未適用 — UI は RD-14 §1-9「保存失敗」と同様に内訳を表示して再試行させる。競合時の途中停止は実行時の楽観制御であり、遷移可否の全件拒否とは別の層) |
| PATCH `/api/juku/applications/:id` | 配席(当選系の未配席化拒否)・補欠順位(直接入力)・メモ・**rejectionReason(落選後の個別変更 — RD-14)**。expectedRev 必須 |
| GET `/api/juku/friend-candidates?applicationId=&q=` ★ | UC5 タブ 1 の友だち候補検索。**応募の line_account_id と同一 OA の friends のみ**を対象に氏名・かな一致(⭐ 上位)で返す |
| POST `/api/juku/applications/:id/link-friend` ★ / `/unlink-friend` ★ | 未紐づけ応募の友だち紐づけ・解除(UC5 タブ 1)。body に expectedRev。**サーバーで `friend.line_account_id = application.line_account_id` を検証**(別 OA の friend への手動紐づけを拒否 — 候補検索と二重の防衛)。**link 時は同一 friend×cohort×round の重複再判定を実行し duplicate_of / duplicate_kind を再構成**(§7.2.2 の規則どおり — 確定系保護含む)。unlink 時は自応募が関与する duplicate マークを解除して再判定 |
| POST `/api/juku/applications/:id/alt-contact` ★ | body: `{type, expectedRev}`。**application ベース**(送信前除外(ブロック・未紐づけ)の対象は notification 行が無いため)。記録は `juku-notifications.ts` の alt-contact 規則に従う(行なし = INSERT / failed 行 = UPDATE / success・sending・unknown は 409)。**単一 D1 バッチで原子化(promoted は応募を先頭に)**: promoted の場合、①**応募の CAS を先頭に**(`WHERE rev=<expectedRev>` で promotion_deadline 設定 + 応募 rev を新 UUID `<newAppRev>` に更新)②通知記録の INSERT/UPDATE は `WHERE EXISTS(応募 rev=<newAppRev>)` を条件に同一バッチへ(①が 0 行(応募側の競合)なら②も 0 行で通知は消化されない — バッチ後に①の changes=0 なら 409。「通知だけ消化済み」「期限だけ開始」のどちらの部分更新も構造的に起きない)。非 promoted は応募を書かないため通知記録の CAS のみ |
| POST `/api/juku/applications/:id/clear-duplicate` ★ | 重複扱いの手動解除 |
| GET `/api/juku/transitions/:id` | 許可遷移集合(UI はこれを描画) |
| POST/DELETE `/api/juku/flags` | 選考フラグ(friend 単位・staff 可・理由つき) |

### 4.2 遷移トランザクション(juku-state + route の責務)

1 回の遷移は **D1 `batch()` の単一バッチ**で: ①status UPDATE(`WHERE id=? AND rev=<expectedRev>` で**新しい UUID `<newRev>`** を刻む — UUID なので他リクエストと衝突しない一意な操作トークン)②付随更新 — T3/T8: class_code 設定(+T8 は rank クリア・後続順位の詰め)/ T5/T11: rejection_reason 設定(+T11 は rank クリア・詰め)/ T4: rank = COALESCE(MAX(waitlist_rank), 0)+1 採番(補欠 0 件時に MAX が NULL を返して順位が NULL になるのを防ぐ) / T7/T10/T14: class_code 解放 / T13: rank クリア・詰め ③activity_log INSERT。

**条件化規則(部分更新の禁止)**: D1 の batch はトランザクションだが「0 行 UPDATE」はエラーにならないため、**②③のすべての文に `WHERE (EXISTS (SELECT 1 FROM juku_applications WHERE id=? AND rev=<newRev>))` を付ける** — `<newRev>` はこのリクエストが生成した一意な UUID なので、先頭①が楽観条件不一致で刻めなければ他のリクエストが同値を作ることはなく、後続も全て 0 行になりバッチは実質何も書かない。バッチ後に①の `meta.changes` を検証し、0 なら 409 + 最新状態を返す。

**任意遷移(adminTarget)も同じ表に従う**: from→target の組を §4.2 の付随処理にマップして同一バッチを組む(target が当選系なら配席必須、**target=rejected なら rejectionReason 必須**(body に含める — 通常の T5/T11 と同じ落選理由ガード)、target=waitlisted なら末尾採番、from が waitlisted を離れるなら rank クリア + 後続詰め、from が当選系を離れて target が非当選系なら配席解放)。

順位の入替(↑↓)と直接入力は「一時値(負数)経由の 2〜3 UPDATE」を同一バッチで(部分 UNIQUE INDEX と両立)。**後続順位の詰め(T8/T11/T13 の rank=rank-1 一括)も同様に負数退避の 2 段 UPDATE で行う**(例: 対象範囲を `rank = -rank` に退避 → `rank = -rank - 1` で戻す — SQLite の行更新順による既存順位との一時衝突で遷移全体が失敗するのを防ぐ)。警告(通知整合・waitlist_opt)はレスポンス `warnings[]`。

### 4.3 通知

| Method/Path | 内容 |
|---|---|
| GET `/api/juku/notifications/summary?cohort=&round=` | 種別ごとの 対象 / 送信できる / 内訳 7 種(相互排他)。**cohort 必須**(別期の混在防止) |
| POST `/api/juku/notifications/test` ★ | body: `{cohort, round, type, templateId, variables}`。test_recipients へ送信し宛先別結果を返す(成功 = sent≥1 かつ failed=0)。成功時に `juku_notification_tests` へ **3 hash(template_content・variables・targets)をすべて保存** |
| POST `/api/juku/notifications/send` ★ | body: 同上。**サーバー側ゲート**: ①直近テスト成功の 3 hash(テンプレート本文・変数・対象スナップショット)と現在値が一致(不一致 = 409「テストからやり直し」)②当選系は期内の定員超過ゼロ(違反 = 409)③run claim(部分 UNIQUE。**running の run が残っていれば 409 + 未確定宛先一覧への導線** — 並走を作らない。§2.1 runs 行)→ 宛先ループ(**条件付き INSERT で宛先行を排他確保**(UNIQUE(application_id,type)+ `WHERE EXISTS(自 run が status='running')` — §2.1 runs 行のフェンス。既存行(過去 run の sending 残留を含む)や run の close 後は 0 行 = claim 失敗として push しない)→ sending + rendered_content / rendered_message_type 記録 → push → **確定は単一 D1 バッチで原子化**: ①結果 UPDATE(`WHERE id=? AND result='sending' AND run_id=<自 run>` の CAS で **rev に新しい一意 UUID `<newRev>` を刻む**)②messages_log INSERT と ③promotion_deadline UPDATE は `WHERE EXISTS(... AND rev=<newRev> AND result='success')` を条件にして同一バッチに載せる(§4.2 と同じ**一意トークン**条件化 + **success 限定** — ①が failed を確定した場合は②③が 0 行になり、未送達の記録や 48h 期限の誤開始が起きない。競合側の①が 0 行のとき先行側の結果を誤って拾うこともない。バッチ後に①の changes=0 なら手動 resolve 済みとして何もしない)→ run 確定 |
| POST `/api/juku/notifications/:id/resolve` ★ | body: `{result: 'success'\|'failed'}`。unknown(または stale sending)の手動解消。**単一 D1 バッチで原子化**: ①結果 UPDATE(`WHERE id=? AND result IN ('unknown','sending')` の CAS で **rev に新しい一意 UUID を刻む** — 同時 resolve・旧 invocation の確定と競合したら 0 行 = 409)②success の場合の messages_log INSERT(**sent_friend_id / sent_line_user_id(claim 時スナップショット)宛て**)と ③promoted の deadline 設定は `WHERE EXISTS(... AND rev=<新 UUID>)` を条件に同一バッチへ(①が 0 行なら②③も書かれない — 一意トークンなので先行側の結果を誤って拾わない) |

**通知変数の規則**(判断 #11): text は `{{name}}`/`{{class}}` 等の単純置換。**Flex は JSON.parse 後に文字列ノードを走査して置換**(生文字列置換は引用符・改行で JSON が壊れるため禁止)。**promoted(繰り上げ)の期限は変数にしない** — 文面は「ご連絡から 48 時間以内」の相対表現とし(spec §7.5.1 の固定日付禁止と整合)、システムの promotion_deadline(送信成功 +48h)が計時の正。accepted の入金締切はラウンド固定日なので変数 `{{deadline}}` で送信時に指定。

### 4.4 診断・整合・設定

| Method/Path | 内容 |
|---|---|
| GET `/api/juku/diagnosis/unmatched` ★ | 未突合プール(既定 archived=0。**`?archived=1` で対象外処分済みの一覧を返す** — 再読込後も unarchive 対象の ID を取得できる。screens §5-3 の「対象外のみ(トグル表示 + [未突合に戻す])」の裏づけ) |
| POST `/api/juku/diagnosis/:id/link` ★ | 紐づけ(既存最新がある場合は差し替え: 旧 superseded=1 + 新紐づけを単一バッチ) |
| POST `/api/juku/diagnosis/:id/unlink` ★ / `/archive` ★ / `/unarchive` ★ | 解除(未突合へ) / 対象外 / **対象外の取り消し** |
| GET `/api/juku/classes?cohort=` | クラスマスタ + 充足数(当選系のみ)+ 第1希望需要(配席ボード・SeatSelect の option 構成用) |
| GET `/api/juku/integrity?cohort=` | 整合エラー一覧: (a) integrity_error 持ちの応募、**および confirmation_status='pending' かつ作成 10 分超の応募(status を問わない — 選考中等へ遷移済みでも受付確認未送信の不完全 intake を検知する)** (b) **orphan form_submission**(juku フォームの submission で応募行なし — 氏名は回答 JSON から表示)(c) **confirmation_status='sending' の応募**(受付確認の送信状態不明) |
| POST `/api/juku/intake/retry` ★ | body: `{formSubmissionId}`。orphan は応募作成から、部分失敗は失敗した副作用のみ再実行。activity_log(kind=intake_retry)記録 |
| POST `/api/juku/intake/confirm-resolve` ★ | body: `{applicationId, result: 'sent'\|'failed', expectedRev}`。confirmation_status='sending' の手動解消。**'failed' への解消は「LINE Official Account Manager で実配信が無いことを確認した場合のみ」を操作条件とする**(確認ダイアログに明記)。LINE 送信は取り消し不能のため、遅延配信中の旧 push が後から届く可能性はゼロにできない — failed 解消 → retry の再送と重複する残余リスクは、この実配信確認を前提とする運用ガードで受容する(通知の unknown 解消と同じ思想) |
| PUT `/api/juku/form-settings` ★ | `{formId, lineAccountId, cohort, round, isOpen}` の UPSERT — **締切(受付停止)の運用操作**と応募フォーム投入(§7-12)の登録口。**当該フォームに form_submission が 1 件でも存在したら cohort / round / lineAccountId は変更不可(is_open のみ変更可。400)** — 新旧応募の別期・別 OA への分裂と orphan retry の誤帰属を防ぐ。期・ラウンドを変えたいときは新フォーム + 新設定(1 ラウンド = 1 フォームの原則) |
| 公開(auth 除外リストへ追記) | GET/PUT `/api/forms/:id/draft`(ID トークン必須 — 所有者分離) |

## 5. 実装順(段階リリース。spec §10)

1. **M1: F1 応募フォーム + 権限掃引**(052/053 → §2.2 の型/export → juku-validation → form.ts 拡張 → forms.ts 改修(juku 分岐・reward ガード)→ juku-intake → form-settings API → **requireRole 掃引(forms/templates)**)→ 募集開始までにデプロイ
2. **M2: F2/F4 選考ボード + 配席**(juku-state → juku.ts の §4.1/§4.2/classes/integrity → web §1〜§3 画面)
3. **M3: F5 通知**(juku-notifier → §4.3 → 通知ウィザード)
4. **M4: F3/F6 診断 + 紐づけ解消**(juku-diagnosis-sync(stub)→ §4.4 診断系 → links 画面 → 6h tick 群)→ 8/18 締切まで
5. 1 マイルストーン = 1 PR(モノレポ一括デプロイのため FE/BE 混在可)。各 M 完了時に §6 を全通し

## 6. 検証コマンド(必須要素②)

```bash
# 型・ビルド・テスト(全マイルストーン共通の完了判定)
pnpm --filter worker typecheck        # tsc --noEmit + client tsconfig
pnpm --filter web build
pnpm --filter worker test             # vitest(新規 5 ファイル + 既存回帰)
pnpm --filter web test                # 新規 3 コンポーネントテスト + 既存回帰

# migration の適用検証(M1)
pnpm --dir packages/db generate:bootstrap   # bootstrap.sql / bootstrap-meta.json 再生成
pnpm db:bootstrap:local                     # ローカル D1 に適用エラーなし
# bootstrap.sql は DDL のみ(INSERT なし)のため、ローカル新規 DB には seed を追加適用する
# (db:bootstrap:local と同じ wrangler 設定を明示 — ルートに設定ファイルは無い):
npx wrangler d1 execute <DB名> --local -c apps/worker/wrangler.toml \
  --file packages/db/migrations/052_juku_selection.sql
# → SELECT COUNT(*) FROM juku_classes で 10 行を確認(本番は CI の migrations 経路で seed される)

# 手動検証(M1: LIFF 実機)
pnpm dev:worker
# → juku フォーム: 7 セクション段階表示・進捗・requireAll/maxSelect・離脱→再開(draft)・
#   送信→応募作成・締切(is_open=0)で 403 文言
# → curl 直接 POST: 選択肢外/未知キー/requireAll 未達/型不正が 400。
#   Idempotency-Key 再送で応募が増えない。他人の friendId 申告が無効(ID トークン優先)
# → 既存フォーム(X Harness 系)の表示・送信・partial・reward が 1 bit も変わらない(回帰)

# 手動検証(M2〜M4: 管理画面)
pnpm dev:web   # http://localhost:3001/juku
# → Phase 1 の各 § 受け入れ条件を UC2/UC4/UC5 の順に通す(履歴・超過ブロック・
#   テストゲート・staff アカウントでの 403 と ナビ非表示を含む)
```

## 7. 実装時判断リスト(必須要素③)

| # | 論点 | 既定の扱い |
|---|---|---|
| 1 | フォーム描画の実装先 | 既定: `form.ts`(vanilla)拡張。段階表示の状態管理が破綻したら停止・報告(apps/liff 新ページ案への切替を裁定) |
| 2 | 期・ラウンド設定 | 既定: `juku_form_settings`(§2.1。line_account_id・UNIQUE(cohort,round) 込み) |
| 3 | 冪等キー | 既定: 新設 `juku_idempotency_keys` の INSERT claim 先行方式(§2.1) |
| 4 | 遷移ガードの表現 | 既定: TRANSITIONS は可否のみ + transitionGuards + §4.2 の単一バッチ。警告は `warnings[]` |
| 5 | 診断 I/F adapter | **要相談**(§12-2 合意待ち): インターフェースのみ定義し stub。未開通の間は取り込み経路なし = プール空で UI は空状態(手動登録機能は作らない)。開通後 adapter 実装 + §2.3 の sync_status 記録 |
| 6 | 診断突合の頻度 | 既定: 6h tick |
| 7 | 通知・テスト送信のアカウント | 既定: `juku_form_settings.line_account_id`(応募フォームと同一 OA)を通知でも使用 |
| 8 | ドラフト削除 | 既定: 送信成功時に即削除 + is_open=0 のフォーム分を 6h tick で削除 |
| 9 | requireRole 掃引 | 既定: forms/templates の変更系 + juku ★ 印。**M1 で実施**。他ルートはスコープ外 |
| 10 | 一覧 API | 既定: 集約 1 本・ページング無し(数百件規模) |
| 11 | 通知変数 | 既定: §4.3 の規則(Flex はノード置換・promoted は相対表現 + システム計時) |
| 12 | 応募フォームの投入 | 既定: RD-13 を管理画面のフォーム作成 API(disable_reward_resolution=1)で投入 → PUT /form-settings で cohort/round/OA を登録(手順は実装 PR の説明に記載) |
| 13 | CLAUDE.md の cron 記述(「5 分ごと」vs 実態 1 分) | **要相談**(範囲外の気づき): 本実装では触れない。別途修正の要否をユーザーに確認 |
| 14 | 楽観制御の粒度 | 既定: 応募の書き込み系は expectedRev 必須(§4)。一覧の行内操作は取得時の rev を送る。409 時は UI が最新を再取得してインライン表示(RD-14 §1-9 保存失敗と同じ扱い) |

## 8. スコープ外

決済(F13)・課題管理(F14)・卒業後販売(F15)・F9〜F12・48h 自動執行・配席自動最適化・診断側リポジトリの改修。

## 9. リスクと注意(実装者向け)

- **既存フォームの回帰が最重要**: juku 分岐(`juku_form_settings` 登録の有無)の外側は 1 行も挙動を変えない。新 fields 属性はすべてオプショナル
- reward ガード(`disable_reward_resolution`)は既定 0 = 既存挙動不変
- 一度 push した migration は変更しない(修正は新番号)
- 共有チェックアウトのためブランチ + worktree で実装、main 直 push 禁止

## 10. 変更履歴

| 版 | 日付 | 内容 |
|---|---|---|
| 0.2 | 2026-07-29 | R1(P1 28 / P2 12 / P3 1)を全件反映: 冪等テーブル新設(claim 先行)・form_settings に line_account_id と UNIQUE(cohort,round)・orphan 検知/retry の formSubmissionId 化・form-settings 管理 API・reward フラグの型/CRUD/API 貫通・juku 経路の既存副作用スキップ(二重送信防止)・juku 分岐の明文化・draft/opened の idToken 化・index.ts export・link-friend/unarchive/任意遷移 API・遷移の単一バッチ(配席解放・順位詰め)・順位の部分 UNIQUE・複合 FK・classes/integrity API・rejectionReason PATCH・actor の ID 化・requireRole を M1 へ・診断縮退の精密化・sync_status モデル・runs の cohort と部分 UNIQUE claim・テストゲートのサーバー検証(hash)・alt-contact の application 化・rendered_content 保存・Flex ノード置換・CHECK/FK 共通規則・superseded 部分 UNIQUE・draft API 一本化・通知スキーマ補強・deadline 規則・楽観制御・一括の単一バッチ・messages_log の line_account_id・draft 送信時削除・テスト計画拡張(worker 5 本 + web 3 本)・bootstrap 成果物とdb/forms.ts を変更一覧へ・9 テーブル表記修正 |
| 0.1 | 2026-07-29 | 初版 |
