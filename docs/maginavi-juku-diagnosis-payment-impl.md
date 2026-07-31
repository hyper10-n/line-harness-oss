# 決済・診断連携（F13）実装要件定義書

<!-- review-status: P1_CLEARED sha=9b85b0fd0821 cycle=juku-pay-impl-20260731T033500 -->
> **📋 Review with Codex ステータス**
> - **状態**: 🟢 **P1_CLEARED**（2026-07-31。P1 推移: 33 → 9 → 11 → 2 → 5 → 3 → 7 → 8（R1〜R8 = GPT-5.6 Sol・xhigh 主体）→ Claude 二重レビュー 4 巡 + 差分確認: reviewer 2 → 0 → 1 → 1 → 0 / redteam 4 → 1 → 0 → 0。**双方 CONFIRMED_P1_ZERO で確定**。全 findings 約 170 件を裁定・decision log に全記録）
> - **⚠️ 最終確定パスの差し替え（意図的なハウスルール逸脱の記録）**: Codex usage limit（リセット 8/5）につき、最終確定パスを **Claude 二重レビュー（claude-code-reviewer + 敵対レビュー・ブラインド・双方 P1=0 で合格）** に差し替え。理由 = 8/26 支払締切への逆算で 5 日の空白が許容不能。**承認 = Shu（2026-07-31・agent-5 ハンドラー経由）**。実装差分のレビューゲートは Codex 復帰次第、従来の異種体制に戻す
> - **フェーズ**: 2/2 実装要件定義書
> - **上流（Phase 1・要件の正）**: `docs/maginavi-juku-diagnosis-payment-spec.md` v0.9（P1_CLEARED sha=`d2bf211150c0`）
> - **契約値の正本**: school-fit-diagnosis `docs/50-line-harness-integration.md` v3（P1_CLEARED sha=`2ae23e8a1de1`・§10 リプレイ耐性改稿込み）。食い違いは docs/50 が優先（裁定 #17）
> - **診断側の実装確定値**: 同リポジトリ `docs/51-line-harness-integration-impl.md`（P1_CLEARED・LIFF 採用）— 案内リンク最終形・entitlement 呼び出し仕様の参照元
> - **次のタスク**: **✅ implementer へ委譲して実装開始**（本書を実装の SSOT とする — orchestration スキルの P1_CLEARED 委譲スイッチ）

## 未確定事項

なし（Phase 1 の全論点は裁定済み。実装手段の残余は §15 実装時判断リストに固定）。

## 文書情報

> **版**: 0.1（2026-07-31 起草）
> **対象コード**: origin/main `ceb5a12`（PR #16/#17 マージ後）。アンカーは `231cd96` で検証済み + PR #16 差分（stripe.ts の fail-closed・`Env.Bindings` の `STRIPE_WEBHOOK_SECRET?`・`stripe.test.ts` 新設）を反映
> **書式の前例**: `docs/maginavi-juku-funnel-dashboard-impl.p1cleared.md`（必須 3 要素: 変更ファイル一覧・検証コマンド・実装時判断リスト）
> **タグ契約の正**: `docs/maginavi-juku-funnel-dashboard-spec.md` §5-2（契約 1〜3）
> **ブランチ**: `feat/juku-payment`（worktree 方式・main 直 push 禁止・マージ = 本番デプロイ）

---

## 0. 期限逆算スケジュール（このフェーズの存在理由）

公開中の maginavi 特商法表記が公約済み: 受講料 98,000 円（税込）・クレカ決済・第 1 次応募締切 8/18 → 当選連絡 → **第 1 次支払締切 8/26**・繰り上げは連絡後 48 時間で自動辞退。

| 期日 | 事象 | 本書の対応 |
|---|---|---|
| 起草〜+2 日目安 | 本書 P1_CLEARED → 実装着手 | レビューループ（xhigh 確定） |
| **8/18** | 第 1 次応募締切。**Phase A 全量の本番デプロイ + Stripe 本番プロビジョニング + 診断側結合検証をここまでに完了**（目標） | §13 M-A1〜M-A8 |
| **8/19〜8/21** | 当選連絡の運用開始（ミッション目安 8/19・Phase 1 §6-10 の確定期限 8/21）。決済リンクが本番で使われ始める。**入金は当選連絡直後から発生し得る** → entitlement・完全版開放もこの日まで | Phase A に entitlement を含める根拠 |
| **8/25** | リマインドはここまでに本番稼働（8/26 締切の 24 時間前通知に間に合わせる） | §13 M-B1 |
| **8/26** | 第 1 次支払締切。期限延長等の管理操作をここまでに | §13 M-B2 |
| 以降 | 繰り上げ連絡 → 48h 期限 → 自動辞退 → 次点へ（毎分 cron が回す） | §9 |

**PR #16（W1 fail-closed 化）**: **2026-07-31 02:30 JST にマージ済み**（main = `ceb5a12`・本番デプロイ済み）。実装は `ceb5a12` 以降の main を起点にし、§5 の署名検証書き直し（W2〜W4）は PR #16 が入れた fail-closed（503）と `stripe.test.ts` の既存テストを維持・拡張する。

---

## 1. 実装方針の骨格（既存パターンの流用マップ）

| 要件（Phase 1） | 流用する既存実装 | 備考 |
|---|---|---|
| claim → 外部呼び出し → 確定の 3 手 | `executeNotificationSend`（`apps/worker/src/services/juku-notifier.ts:415-533`。claim → push 直前再確認 → push → 結果確定） | `payment_notifications` / Session 発行 / effects claim すべてこの型（`UNIQUE(payment_id, kind)` は `juku_notifications` と同型） |
| 受講確定への遷移 | `applyJukuTransition`（`packages/db/src/juku-applications.ts:353`）— 単一バッチ・楽観 rev・`tagEffect` pending 同梱 | 後続作用 (a) はこの関数を system actor で呼ぶ。遷移許可は `juku-state.ts` の既存状態機械 |
| 遷移時のタグ付与フック | `routes/juku.ts:327-370` の `resolveTransitionTagEffect` / `completeTransitionTag`（claimed モード） | effects handler から同じ 2 段で `塾<期>_受講確定` を付与 |
| `塾<期>_入金済み` タグ | `services/juku-funnel-tags.ts:70`（`paid: '入金済み'` スタブ済み）+ `attachFunnelTag`（:187・pending 台帳） | 決済側は `ensureTagByName(jukuTagName(cohort,'paid'))` → `attachFunnelTag` を呼ぶだけ |
| タグの自己修復 | `runJukuFunnelTagSelfHeal`（同 :408。導出元は現在 説明会・応募・診断のみ） | **手順 4.5 として payments 由来の導出を追加**（§8-3。ダッシュボード仕様 §5-2「実装方式」が `payments` を導出元に含めることを要求済み — 現状未実装のギャップ） |
| 通知の変数展開 | `services/juku-notifier.ts:233` `AUTO_VARIABLE_KEYS` + `routes/juku.ts:3620` `renderForTargets` | `payment_url` を応募別の自動変数として追加（§7） |
| リダイレクタの型紙 | `routes/tracked-links.ts:283` `GET /t/:linkId` | `/pay/:token` は **GET 無副作用**で `/?page=pay&token=…&liffId={PAY_LIFF_ID}` へ 302（§6-3 — `liffId` 付与は必須。LINE の link preview 対策 — P2 残課題の解消） |
| LIFF クライアント | `apps/worker/src/client/main.ts:585` 付近の `?page=` ディスパッチ | `client/pay.ts` を追加。`/pay/:token` は worker が `/?page=pay&token=…&liffId={PAY_LIFF_ID}` へ 302 正規化（`liffId` 付与必須 — §6-3。`getPage()` の pathname 解釈は変更しない） |
| LIFF ID トークン検証 | `verifyCallerLineUserId`（`apps/worker/src/services/liff-auth.ts:13`。`Authorization` ヘッダの ID トークンを LINE verify API で検証 — `routes/forms.ts:857` が呼び出しの前例） | `POST /api/pay/session` の本人認証に同じヘルパーを使う（ID トークンは Authorization ヘッダで渡す）。**`routes/booking.ts:75` 付近の別実装は重複のため使わない** |
| 認証スキップ | `middleware/auth.ts:153-155`（非 `/api/` パスは自動スキップ）・`:191`（stripe webhook の明示スキップ） | `/pay/`（非 API・自動）+ `POST /api/pay/session`・`GET /api/juku/entitlement` を明示スキップに追加（各 route が独自認証） |
| レート制限 | 既存 `rateLimitMiddleware` | `/api/pay/session`・entitlement に適用 |
| 毎分 cron | `apps/worker/src/index.ts:860-` の `scheduled` ハンドラ（crons 定義は `apps/worker/wrangler.toml:32` の `["* * * * *", "0 */6 * * *"]`） | 決済ジョブ群は **`event.cron === '* * * * *'` の明示ガード付き**で追加（無条件に置くと 6h tick の invocation でも実行され「6h には載せない」と矛盾・二重起動になる） |
| イベント記録の冪等 | `stripe_events.stripe_event_id` UNIQUE + `createStripeEvent`（`packages/db/src/stripe.ts:36`） | INSERT OR IGNORE 化 + 拡張列（§5-2） |
| 診断同期の骨格 | `services/juku-diagnosis-sync.ts`（checkpoint・CAS 状態記録・未設定 no-op・fetcher 注入テスト） | 骨格は維持し docs/50 v3 契約へ適合改修（§11。突合・差し替え・窓・封筒が変わる） |
| 診断結果の差し替え | `linkJukuDiagnosis` の CAS + 部分 UNIQUE `idx_juku_diagnosis_current`（053:212-215） | 手動差し替えは実装済み。**同期経路の自動差し替え**（§11-3）が新規 |
| integrity 一覧 | `routes/juku.ts:2063` `GET /api/juku/integrity` | `payments` / `diagnosis` セクションを追加（§12-2） |
| system actor | 053 の擬似 staff 慣習（M1〜M4 の自動遷移と同じ） | effects の confirmed 遷移・自動辞退の actor |
| env の optional 宣言 | `index.ts:99-` の `Env` 型（`X_HARNESS_URL?`（:126）が前例。`STRIPE_WEBHOOK_SECRET?` は PR #16 で :120 に追加済み） | §3 の secrets 群を optional で追加（未設定 = 該当機能 no-op / fail-closed は §5 のみ） |
| migration 規律 | 番号 **056**（現最大 055）・`pnpm --dir packages/db generate:bootstrap`・一度 push した migration は変更しない | NOTICE で 056 予約済み |
| KPI カード | `routes/juku.ts` dashboard API + `apps/web/src/app/juku/dashboard/` | KPI 8（決済完了数）カードを追加（ダッシュボード実装 判断 #12 が本書へ委譲） |

**Stripe API クライアントは新規**（流用元なし）: `@line-crm/line-sdk` の「薄い自前ラッパ」慣習に合わせ、公式 SDK は同梱しない（Phase 1 §6-3-1）。

---

## 2. データモデル（migration `056_payments.sql`）

Phase 1 §6-3-1 の物理化。共通規則（TEXT ID・JST TEXT 時刻・INTEGER bool・FK）は既存 v1 実装契約に従う。ロールバックは全テーブル残置・破壊的変更なし。

**Phase 1 §6-3-1 からの差分（宣言）**: ①`effects_status` の状態集合に `'held'` を追加（根拠 §5-4 — 取消競合の裁定待ち）②実装列の追加 — `session_request`/`session_request_seq`/`session_claimed_at`/`session_checked_at`（Session 発行の直列化・回収・層 1）、`stripe_customers.livemode` + **PK を `(friend_id, livemode)` の複合に変更**（test/live の Customer 対応を同時保持 — 片方向 UPDATE 方式では live→test→live の往復で live の Customer が失われ保存カード引き継ぎ（裁定 #16 の受け入れ条件)が破れるため）、`processing_at`/`legacy_applied`（stripe_events）。いずれも Phase 1 の契約（部分 UNIQUE・キー契約・状態の意味論）を変えない追加である。

**時刻書式の境界規則**: DDL の `DEFAULT (strftime(…))` はサフィックス無し書式で、アプリ書き込み（`jstNow()`/`toJstString` = `+09:00` 付き）と別書式になる — **DEFAULT で埋まる列（`created_at`/`updated_at`）は表示・監査専用とし、述語・ORDER BY・epoch 変換に使わない**（§6-1 の比較規則の適用対象はアプリが明示的に書く時刻列のみ。既存テーブル 053 と同じ慣習であり DDL は変えない）。

### 2-1. 新規テーブル

```sql
CREATE TABLE payment_purposes (
  code           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  default_amount INTEGER NOT NULL CHECK (default_amount > 0),
  currency       TEXT NOT NULL DEFAULT 'jpy',
  kind           TEXT NOT NULL CHECK (kind IN ('issued', 'self_serve')),
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
INSERT INTO payment_purposes (code, name, default_amount, currency, kind)
  VALUES ('juku_tuition', '志望校選び塾 受講料', 98000, 'jpy', 'issued');

CREATE TABLE payments (
  id                    TEXT PRIMARY KEY,
  purpose               TEXT NOT NULL REFERENCES payment_purposes (code),
  target_id             TEXT NOT NULL,
  line_account_id       TEXT NOT NULL REFERENCES line_accounts (id),
  friend_id             TEXT REFERENCES friends (id),
  amount                INTEGER NOT NULL CHECK (amount > 0),
  currency              TEXT NOT NULL DEFAULT 'jpy',
  status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','paid','expired','canceled','failed','refunded')),
  due_at                TEXT NOT NULL,
  stripe_session_id     TEXT UNIQUE,
  stripe_session_url    TEXT,
  session_expires_at    TEXT,
  session_seq           INTEGER NOT NULL DEFAULT 0,
  session_claimed_at    TEXT,
  session_request       TEXT,   -- 未確定 claim が残した Session 作成パラメータのスナップショット（同キー再送用 — §6-2）
  session_request_seq   INTEGER,-- そのスナップショットが属する seq（回収キーを「現 seq−1」と推定しない — §6-2）
  stripe_payment_intent TEXT UNIQUE,
  stripe_charge_id      TEXT,
  livemode              INTEGER,
  paid_at               TEXT,
  refunded_at           TEXT,
  refunded_amount       INTEGER,
  session_checked_at    TEXT,   -- 層 1 ポーリングの照会時刻（再選択の飢餓防止 — §12-5。updated_at の意味を流用しない）
  expired_at            TEXT,   -- expired 化の時刻（自動辞退の猶予窓の起点 — §9-2。updated_at は他の書き込みで動くため流用しない）
  canceled_at           TEXT,   -- canceled 化の時刻（層 1 の「直近 7 日」判定 — §12-5。expired_at と同じ理由で updated_at を流用しない）
  effects_status        TEXT NOT NULL DEFAULT 'pending'
                          CHECK (effects_status IN ('pending','running','done','failed','held')),
                          -- 'held' = 人の裁定待ち（canceled→paid 救済 — §5-4）。cron の自動 claim 対象外
  effects_claimed_at    TEXT,
  effects_attempts      INTEGER NOT NULL DEFAULT 0,
  effects_error         TEXT,
  integrity_error       TEXT,
  rev                   TEXT NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
-- 設計の要: 「1 対象 = 有効な決済 1 本」の DB 保証（refunded は index 外 = 返金後の再発行可）
CREATE UNIQUE INDEX idx_payments_live ON payments (purpose, target_id)
  WHERE status IN ('pending', 'paid');
CREATE INDEX idx_payments_due ON payments (status, due_at);
CREATE INDEX idx_payments_effects ON payments (effects_status)
  WHERE effects_status IN ('pending', 'failed', 'running');

CREATE TABLE payment_links (
  token        TEXT PRIMARY KEY,             -- 128bit 乱数の base64url（§6-1）
  purpose      TEXT NOT NULL REFERENCES payment_purposes (code),
  target_id    TEXT NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  open_count   INTEGER NOT NULL DEFAULT 0,
  last_open_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (purpose, target_id)
);

CREATE TABLE payment_notifications (
  id               TEXT PRIMARY KEY,
  payment_id       TEXT NOT NULL REFERENCES payments (id),
  kind             TEXT NOT NULL CHECK (kind IN ('link','reminder','paid','expired')),
  result           TEXT NOT NULL DEFAULT 'sending'
                     CHECK (result IN ('sending','success','failed','unknown')),
  sent_friend_id   TEXT,
  sent_line_user_id TEXT,
  rendered_content TEXT,
  messages_log_id  TEXT,
  failure_reason   TEXT,
  rev              TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  UNIQUE (payment_id, kind)
);

CREATE TABLE stripe_customers (
  friend_id          TEXT NOT NULL REFERENCES friends (id),
  livemode           INTEGER NOT NULL,   -- test/live の対応を同時保持（§2 冒頭の差分宣言・§6-4）
  stripe_customer_id TEXT NOT NULL UNIQUE,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  PRIMARY KEY (friend_id, livemode)
);
```

資格喪失の裁定記録（§10-2）は **`juku_activity_log` を使わず専用の小台帳 `juku_entitlement_adjudications` を新設**する — 当初案（kind CHECK の拡張 = テーブル再構築）は、migration が DROP 後に停止すると活動ログが失われ `reachedStatusesOf`（entitlement 判定・資格喪失ガードの根拠）が縮退する不可逆リスクを持ち、CHECK 1 値の追加という目的に釣り合わない:

```sql
CREATE TABLE juku_entitlement_adjudications (
  id             TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES juku_applications (id),
  action         TEXT NOT NULL CHECK (action IN ('revoke', 'restore')),
  reason         TEXT NOT NULL,
  actor_staff_id TEXT,
  actor_name     TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))
);
```

### 2-2. `stripe_events` の拡張（§6-5 の記録/反映分離）

```sql
-- DEFAULT は 'ignored': migration 適用〜新 Worker 配備の間に旧 Worker が INSERT した行
-- （payload NULL・旧コードがインラインで業務処理済み）を新パイプラインが拾わないため。
-- 新パイプラインの記録 INSERT は process_status='pending' を明示的に書く（§5-2）
ALTER TABLE stripe_events ADD COLUMN process_status TEXT NOT NULL DEFAULT 'ignored'
  CHECK (process_status IN ('pending','processing','done','failed','ignored'));
ALTER TABLE stripe_events ADD COLUMN attempts        INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stripe_events ADD COLUMN next_attempt_at TEXT;
ALTER TABLE stripe_events ADD COLUMN processing_at   TEXT;    -- claim 時刻（stuck 判定の根拠 — §5-3）
ALTER TABLE stripe_events ADD COLUMN last_error      TEXT;
ALTER TABLE stripe_events ADD COLUMN payload         TEXT;    -- 生 JSON（再処理の成立条件。900KB 超は保存せず NULL +
                                                              -- process_status='failed'・attempts=10・last_error='payload_too_large' 固定 —
                                                              -- 切り詰め JSON は parse 不能で再処理も不能なため「再処理」操作の対象外。
                                                              -- Stripe イベントで実質発生しない安全弁。管理画面は Stripe ダッシュボード確認を促す）
ALTER TABLE stripe_events ADD COLUMN stripe_created  INTEGER; -- event.created（UTC epoch 秒）
ALTER TABLE stripe_events ADD COLUMN api_version     TEXT;
ALTER TABLE stripe_events ADD COLUMN livemode        INTEGER;
ALTER TABLE stripe_events ADD COLUMN payment_id      TEXT;    -- FK なし（legacy イベントは NULL）
ALTER TABLE stripe_events ADD COLUMN legacy_applied  INTEGER NOT NULL DEFAULT 0;
  -- 互換 handler の at-most-once マーカー（§5-3。attempts は「再処理」で 0 に戻るため判定に使えない）
CREATE INDEX idx_stripe_events_retry ON stripe_events (process_status, next_attempt_at);
```

生 payload の保持は既存 `stripe_events` 行と同一ライフサイクル（削除運用も同じ）。閲覧は既存イベント一覧 API の認可（管理 Bearer）に従う。

### 2-3. `juku_diagnosis_results` の拡張（§11・封筒メタデータ）

```sql
ALTER TABLE juku_diagnosis_results ADD COLUMN cohort                   TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN schema_version           INTEGER;
ALTER TABLE juku_diagnosis_results ADD COLUMN engine_version           TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN dataset_version          TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN respondent_display_name  TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN child_gender             TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url               TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN envelope_application_id  TEXT;  -- 封筒の jukuApplicationId 原文（監査・契約 6 の照合）
-- C6a の 1 回性 claim（§11-6）: claim = (state IS NULL OR state='failed') AND attempts<5 →
-- 'sending' + claimed_at + attempts+1 の CAS。push のエラー応答受領（= 未達確実）のみ 'failed'（自動再試行対象）。
-- 'sending' かつ claimed_at 10 分超（= 結果不明。push 成功後の停止があり得る）は**自動 failed 化しない** —
-- §12-2 の「結果不明」一覧に出し、人が sent / failed を確定する（LINE push 取消不能・二重送信防止優先）。
-- **完遂保証は毎分 runner が担う**: 対象 = 「state IS NULL かつ application_id 非 NULL かつ result_url 非 NULL
-- **かつ superseded=0 かつ archived=0**」（現在結果のみ送信 — §11-3 の「古い後着の superseded 直接紐づけ」行や
-- 対象外処分済みの行に旧 URL を push しない）+ 「state='failed' かつ attempts<5」。
-- 突合成立時の inline push は最適化であり、欠けても runner が拾う（1 回性は claim CAS が保証）
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_send_state    TEXT
  CHECK (result_url_send_state IS NULL OR result_url_send_state IN ('sending','sent','failed'));
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_sent_at       TEXT;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_send_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE juku_diagnosis_results ADD COLUMN result_url_claimed_at    TEXT;
-- 診断取り込みの整合記録（生文字列保持・CAS 解消 — seminar の rawError と同じ規則。
-- 内容差分・lineUserId 不一致・応募不存在を、保存できた行に対して記録する）
ALTER TABLE juku_diagnosis_results ADD COLUMN integrity_error          TEXT;

-- 行を作れない異常（externalId 欠落・封筒検証エラー等）の永続記録（§11-6。行が無いと
-- juku_diagnosis_results.integrity_error に書けず異常が消失するため専用台帳を持つ）
CREATE TABLE juku_diagnosis_intake_errors (
  id               TEXT PRIMARY KEY,
  received_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours')),
  reason           TEXT NOT NULL,     -- 検証失敗の事由（生文字列・CAS 解消）
  envelope_summary TEXT,              -- マスク済み要約（externalId 有無・jukuApplicationId 等。payload 本文は入れない）
  resolved         INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1))
);
```

### 2-4. `juku_applications` の拡張（§10-2・資格喪失の裁定）

```sql
ALTER TABLE juku_applications ADD COLUMN entitlement_revoked_at     TEXT;
ALTER TABLE juku_applications ADD COLUMN entitlement_revoked_reason TEXT;
```

### 2-5. 共有型・db ヘルパー

- `packages/shared/src/types.ts`: `Payment` / `PaymentPurpose` / `PaymentLink` / `PaymentNotification` / `StripeCustomer`（camelCase）と status の union 型
- `packages/db/src/payments.ts`（新規）: 行 CRUD・部分 UNIQUE を使う発行 INSERT・paid 単調遷移 UPDATE（§5-4 の SQL）・補完 UPDATE・claim 系（session/effects）・期限切れ検出・リマインド対象検出。vitest 同階層
- `packages/db/src/stripe.ts`: `createStripeEvent` を INSERT OR IGNORE + 拡張列対応に改修、反映 claim・バックオフ更新・未処理一覧クエリを追加

---

## 3. 変更ファイル一覧（必須要素①）

### 新規

| ファイル | 内容 |
|---|---|
| `packages/db/migrations/056_payments.sql` | §2 の全 DDL |
| `packages/db/src/payments.ts`（+ `.test.ts`） | 決済 db ヘルパー |
| `apps/worker/src/services/stripe-client.ts`（+ `.test.ts`） | 薄い fetch ラッパ（§4） |
| `apps/worker/src/services/payment-webhook.ts`（+ `.test.ts`） | 署名検証 + 記録/反映パイプライン + purpose handler registry（§5） |
| `apps/worker/src/services/payment-effects.ts`（+ `.test.ts`） | 後続作用 claim + `juku_tuition` handler（§8） |
| `apps/worker/src/services/payment-expiry.ts`（+ `.test.ts`） | 期限切れ + 自動辞退 + リマインド（§9） |
| `apps/worker/src/services/juku-handoff-token.ts`（+ `.test.ts`） | 診断案内ハンドオフ JWT の署名（§10-3） |
| `apps/worker/src/routes/payments.ts` | 発行・管理 API + `/api/pay/session`（§6・§12） |
| `apps/worker/src/client/pay.ts` | `/pay` LIFF ページ（§6-3） |
| `apps/web/src/app/juku/payments/`（最小） | 整合エラー・未処理イベントの一覧と解消操作（§12-2。独立画面にせず既存 integrity 画面拡張でも可 — 判断 #14） |

### 変更

| ファイル | 変更 |
|---|---|
| `apps/worker/src/routes/stripe.ts` | webhook 受信を §5 のパイプラインへ全面改修（イベント一覧 API は互換維持） |
| `apps/worker/src/index.ts` | `Env.Bindings` 追加・毎分 tick へ 反映/effects/期限切れ/層 1 のジョブ追加・`routes/payments.ts` マウント・`/pay/:token` → `/?page=pay&token=…` 302 |
| `apps/worker/src/middleware/auth.ts` | `POST /api/pay/session`・`GET /api/juku/entitlement` の明示スキップ追加 |
| `apps/worker/src/middleware/rate-limit.ts` | `UNAUTHENTICATED_PATTERNS` に **`/api/pay/session` のみ**追加（IP キー — LIFF JWT を認証キー扱いすると全利用者が同一バケットになるため）。**entitlement は追加しない**: サーバ間の共有 Bearer 呼び出しなので既定の token キー処理（1000/min + IP ceiling）が適正 — IP キーの 100/min に入れると診断側の全トラフィックが 1 バケットに集中し、429 で入金済みユーザーの完全版が開かなくなる |
| `apps/worker/src/routes/juku.ts` | entitlement API・資格喪失操作・integrity 拡張・選考ボード応答への決済サマリ・通知送信フローへの発行フック・決済リンク個別送信・dashboard API に KPI 8・link/unlink の過去受診対応（§11）。**`resolveTransitionTagEffect`（:327）と `completeTransitionTag`（:350）は非 export のローカル関数のため、新設 service（`payment-effects.ts` / `payment-expiry.ts`）から呼べるよう `services/juku-transition-tags.ts` へ抽出する**（juku.ts は import に差し替え・挙動不変。`renderForTargets` は M3 送信フロー内でのみ使うため抽出不要） |
| `apps/worker/src/services/juku-notifier.ts` | `AUTO_VARIABLE_KEYS` に `payment_url` 追加・関連検証の追随 |
| `apps/worker/src/services/juku-funnel-tags.ts` | 自己修復に payments 由来の導出（手順 4.5）を追加（§8-3） |
| `apps/worker/src/services/juku-diagnosis-sync.ts` | docs/50 v3 契約への適合改修（§11） |
| `packages/db/src/juku-diagnosis.ts` | 不変スナップショット化・封筒列・自動差し替え・整合記録（§11） |
| `packages/db/src/juku-applications.ts` | 資格喪失列の型・view への反映（§10-2） |
| `packages/db/src/index.ts` | `payments.ts` の re-export 追加 |
| `packages/shared/src/types.ts` | §2-5 の型追加 |
| `apps/worker/src/client/main.ts` | `?page=pay` ディスパッチ追加 |
| `apps/web/src/app/juku/seats/…` + `page.tsx`（選考ボード） | 決済状態列 + 未入金確定の警告 + 発行/個別送信/資格喪失ボタン（§12-1） |
| `apps/web/src/app/juku/dashboard/…`（`dashboard-cards` 相当） | KPI 8 カード |
| `apps/web/src/app/juku/links/page.tsx` + 診断カード表示 components | schemaVersion 2 の新 payload 対応（§11-7）・手動突合時の挙動追随 |
| `apps/web/src/components/juku/`（integrity-error-list 相当） | payments / diagnosis セクション追加（§12-2） |
| `apps/web/src/lib/api.ts` | `api.juku.payments.*` ほか追加 |
| `.github/workflows/deploy.yml` + **`apps/worker/sync-secrets.sh`（新規）** | **本体 worker には secrets の CI 同期が現状存在しない**（既存の `sync-secrets.sh`・`Sync worker secrets` step は `apps/webhook-relay` 専用 — working-directory で確認済み）。relay の同型パターン（未設定はスキップ・空文字で上書きしない・pre-deploy 実行）で `apps/worker` 用スクリプトを新設し、worker デプロイ step の**前**に §3 の全 secrets を同期する step を追加する |
| `packages/db/schema.sql` | **手動更新**（最終形のミラー — CLAUDE.md の規約） |
| `packages/db/bootstrap.sql` / `bootstrap-meta.json` | `generate:bootstrap` による生成物（手編集しない） |

### secrets / env（GitHub Secrets SSOT → sync-secrets。**投入 → デプロイの順**）

| 名前 | 用途 | 未設定時 |
|---|---|---|
| `STRIPE_SECRET_KEY` | Session/Customer 作成（test キーで検証 → 本番切替は Shu） | 発行系 API がエラー応答（明示メッセージ） |
| `STRIPE_WEBHOOK_SECRET` | 署名検証 | **webhook 503 拒否（fail-closed・W1）** |
| `ENTITLEMENT_TOKEN_CURRENT` / `ENTITLEMENT_TOKEN_PREVIOUS` | entitlement API の Bearer 2 世代（docs/51 §6 が 2 世代受け入れを前提） | entitlement 401 |
| `HANDOFF_SECRETS`（JSON `{"<kid>":"<secret>"}`）/ `HANDOFF_SIGNING_KID` | 診断案内 JWT 署名（docs/51 §3-4 と同形式・kid 採番は CRM） | 発行 API がエラー応答 |
| `DIAGNOSIS_LIFF_ID` | 診断案内 URL の構築（`https://liff.line.me/{LIFF_ID}/apply?handoff=…` — docs/51 §2） | 発行 API がエラー応答 |
| `PAY_LIFF_ID` | `/pay` ページの LIFF 起動（塾応募フォームと同一の LIFF ID を設定。`detectLiffId()` のビルド既定 = 旧 LIFF へのフォールバックを防ぐ — §6-3） | `/pay/:token` がエラー応答（旧 LIFF に飛ばすより明示停止） |
| `DIAGNOSIS_RESULTS_URL` / `DIAGNOSIS_RESULTS_TOKEN` | 結果提供 API の pull（§11） | 診断同期 no-op（現行と同じ縮退） |

---

## 4. Stripe クライアント `stripe-client.ts`

- 素 fetch・form-urlencoded（ネストは `payment_intent_data[metadata][payment_id]` 形式にエンコード）・`Stripe-Version` 固定（実装時に最新安定版を確定 — 判断 #1）
- 提供 API: `createCheckoutSession` / `expireCheckoutSession` / `getCheckoutSession` / `createCustomer`。Phase C（events/refunds）は作らない
- `Idempotency-Key` ヘッダを `createCheckoutSession`（キー契約は §6-2）と `createCustomer`（キー = `customer:{friend_id}:{livemode}` — タイムアウト・同時作成での重複 Customer 防止）で必須引数にする
- エラーは `StripeApiError { status, code, type, requestId }` に正規化。5xx / 429 / ネットワーク断 = retryable、4xx = 非 retryable の分類を持つ
- `fetcher` 注入（ダッシュボード実装 判断 #9 と同型）でテストは実 API を叩かない。**test モード（`sk_test_`）で全結合検証を行い、本番キー投入は Shu のプロビジョニング作業**（スコープ外 — §16）

## 5. webhook パイプライン（§6-5。W1〜W7 の根治）

### 5-1. 署名検証（W1〜W4）

1. `STRIPE_WEBHOOK_SECRET` 未設定 → **503**（fail-closed。PR #16 の挙動を包含）
2. `Stripe-Signature` を順序保持で解析し、**すべての `v1` 値**を配列に取る（`Object.fromEntries` を使わない — W4: ローテーション中の複数署名）
3. `t`（**UTC epoch 秒** — `jstNow()` を絶対に混ぜない）と現在時刻の差が ±300 秒超なら 401（W3）
4. **`signed_payload = t + "." + rawBody`**（timestamp とボディをドット 1 文字で連結 — Stripe 仕様のリテラル。ドットを落とす読み違いに注意）の HMAC-SHA256 を計算し、各 `v1` に対して `crypto.subtle.verify`（構成上コンスタントタイム — W2）で照合。1 本でも一致すれば通過

### 5-2. 受信（記録フェーズ）

```
署名検証 → JSON parse → stripe_events へ INSERT OR IGNORE
  （friend_id は NULL 固定 — W6。payload 生 JSON・stripe_created・api_version・livemode・
   metadata.payment_id を保存。process_status='pending'）
→ 200 応答（ack。重複受信は IGNORE の 0 行で同じく 200）
→ ctx.waitUntil(即時反映 1 回試行)
```

### 5-3. 反映（毎分 cron + waitUntil。純 DB 更新のみ）

- 対象: `process_status IN ('pending','failed') AND attempts < 10 AND (next_attempt_at IS NULL OR next_attempt_at <= now)` を `stripe_created` 昇順で上限 N 件（判断 #2）
- claim: `UPDATE … SET process_status='processing', processing_at=?, attempts=attempts+1 WHERE id=? AND process_status IN ('pending','failed') AND attempts < 10 AND (next_attempt_at IS NULL OR next_attempt_at <= ?)` の changes=1 のみ処理（**取得条件を claim の WHERE でも再検証** — 並行 worker が失敗直後の行を再 claim してバックオフ・試行上限を破らない）。成功で `done`、失敗は `failed` + 指数バックオフの `next_attempt_at`。**stuck 回収**（`processing` かつ `processing_at` が 10 分超過去）**は `failed` に戻す**（`pending` に戻すと attempts=10 の行が自動取得からも `failed` 一覧からも漏れる）
- **未処理一覧の条件は `attempts >= 10 AND process_status='failed'`**。管理画面の「再処理」= `process_status='pending', attempts=0, next_attempt_at=NULL` へリセット（リセットしないと取得条件 `attempts < 10` に二度と入らない）
- ディスパッチ（**イベント型を先に判定**）:
  - 返金系（`charge.refunded` / `charge.dispute.created`）→ まず **payments 解決**（`metadata.payment_id` → PI id → charge id の順 — Dispute は metadata を継承しないため）。**`metadata.payment_id` があるのに行が見つからない = 異常**なので `failed` → 未処理一覧（Phase 1 §6-8 の契約の適用対象）。**metadata も PI / charge も payments に一致しない = 決済基盤由来の証拠が無い返金**（§3-2 の既存汎用フロー等）なので `ignored`（既存挙動 = 無処理。無関係な返金で未処理一覧を恒久滞留させない — Phase 1 §6-8 の規則を「payments 由来イベント」への適用として精密化）
  - 上記以外で `metadata.payment_id` があるイベント → **payments パイプライン**（§5-4）
  - 無いイベント → **互換 handler**（既存挙動の移設）: `payment_intent.succeeded` の scoring / `purchased_{productId}` タグ / `cv_fire`、`customer.subscription.deleted` のタグ。**friend の実在検証を挟む**（W6）点だけ変わる。互換 handler 内の `fireEvent` は反映フェーズで実行してよい（既存挙動の維持を優先する明示的例外）。**保証水準は at-most-once**: `applyScoring` / `fireEvent` はイベント単位で冪等化されていないため、リトライで再実行するとスコア加点・automation・outgoing webhook が二重発火する — 互換 handler は作用実行の直前に **`UPDATE stripe_events SET legacy_applied=1 WHERE id=? AND legacy_applied=0`** を発行し、**changes=1 のときだけ作用を実行**する（`attempts` は「再処理」で 0 にリセットされるため判定に使えない — 専用マーカーで永続化。マーカー後・作用前の crash は作用欠落 = 旧実装「ack 後の inline 実行が落ちたら再送は処理済み扱いで欠落」と同水準。**at-least-once の完遂保証は `metadata.payment_id` 付きの決済パイプライン（§5-4/§8）だけの契約**）
  - どちらにも該当しない type → `ignored`
- purpose 別 handler は `Record<purpose, handler>` の 1 か所（現時点のエントリは `juku_tuition` のみ。追加 = エントリ 1 行）

### 5-4. paid 遷移（§6-4。単調・冪等）

- 対象イベント: `checkout.session.completed`（`payment_status='paid'` のときのみ）/ `checkout.session.async_payment_succeeded` / `payment_intent.succeeded`
- **検証値の写像**（イベント型ごとの取り出し規則を固定）:

| イベント | 金額/通貨 | 行解決キー | id 照合 |
|---|---|---|---|
| `checkout.session.completed` / `async_payment_succeeded` | `amount_total` / `currency` | `metadata.payment_id` | session id・`payment_intent` |
| `payment_intent.succeeded` / `payment_failed` | `amount` / `currency` | `metadata.payment_id`（複写分） | PI id |
| `charge.refunded` | `amount_refunded`（累積の記録値 — **①の金額一致検証の対象外**。部分返金は行 `amount` と一致しないのが正常。検証は currency のみ） | metadata → `payment_intent` → charge id | charge id・PI id |
| `charge.dispute.created` | （金額検証なし — 記録のみ） | `payment_intent` → `charge` | 同左 |

- **前提検証**（1 つでも不一致なら paid にせず `integrity_error` 記録 + イベント `failed`）: ①金額・通貨一致 ②`metadata.payment_id` の行の purpose/target_id とイベント metadata の一致 ③行に記録済みの session/PI id とイベント側 id の一致（記録済みの場合のみ）④livemode は記録のみ
- 遷移 SQL（2 回目以降は 0 行 = 冪等）:

遷移は 2 段の CAS（前状態 + リンク無効化の有無で帰結を分ける）:

```sql
-- 1 段目: 通常経路（自動 effects へ進む。リンク無効化中の行は除外）
UPDATE payments SET status='paid', paid_at=COALESCE(paid_at, ?), …
 WHERE id=? AND status IN ('pending','expired','failed')
   AND NOT EXISTS (SELECT 1 FROM payment_links WHERE purpose=payments.purpose AND target_id=payments.target_id AND revoked=1)
-- 0 行なら 2 段目: 取消・無効化競合の救済（paid 化はするが自動 effects を起動しない — held を同時設定）
UPDATE payments SET status='paid', paid_at=COALESCE(paid_at, ?), effects_status='held', …
 WHERE id=? AND status IN ('pending','expired','failed','canceled')
```

- **`canceled → paid` の救済と「リンク無効化中の行への入金」は自動 effects を起動しない**: 管理者が止めた決済への滑り込み支払いは人の判断へ渡すべき事象 — paid 化 + **`effects_status='held'`**（cron の claim 対象は `pending|failed` のみのため構造的に自動実行されない）+ `integrity_error` 記録（「取消済み / 無効化中の行への入金」）に留め、受講確定・タグ・通知・cv_fire は §12-2 の「effects 実行」操作（`held → pending` — 人の裁定後）または返金で解消する（無効化されていない `pending/expired/failed → paid` は従来どおり自動 effects）。**自己修復のタグ導出（§8-3）も `held` 行を対象外にする**（裁定前の先行タグ付与を防ぐ）
- **`expired / canceled → paid` の救済で部分 UNIQUE に弾かれた場合**（再発行済み pending が既にある）: 両行に `integrity_error`（paid イベント受領済み・未反映）+ イベントは未処理一覧に残す（解消手順は前状態を問わず共通 — 新 pending の取消 + 旧行への記録済みイベント再適用、または返金の記録 — §12-2 ②）
- **適用順は 3 段で固定**: ①1 段目 CAS → ②（0 行なら）2 段目 CAS → ③（0 行なら）補完 UPDATE。2 段目で止める実装は誤り
- `paid` / `refunded` 済み行への後着イベントは **NULL 列のみ埋める補完 UPDATE**（状態・`paid_at` は変えない。**`refunded` 行への paid イベント遅着は「返金より先に支払いがあった」順序逆転の正常ケース** — 状態は動かさず補完のみでイベントは `done`）
- `checkout.session.expired`: 行 status 不変。**イベントの session id が行の `stripe_session_id` と一致する場合のみ** Session 欄（id/url/expires_at）をクリア
- `payment_intent.payment_failed`: 記録のみ（`pending` 維持）
- `checkout.session.async_payment_failed`: id 一致時のみ Session 欄クリア（`juku_tuition` はカードのみで発生しないが基盤契約として実装）
- `charge.refunded`: **`amount_refunded` は Charge の累積値なので単調更新** — `refunded_amount = MAX(COALESCE(refunded_amount, 0), ?)`（**初期値 NULL の素の MAX は NULL を返すため COALESCE 必須**。順序逆転・並行処理でも巻き戻らない）。累積値 = 行 `amount` で全額返金 = `refunded` + `refunded_at`（`refunded → paid` の逆行はしない）、それ未満は `paid` のまま記録。応募状態は変えず `integrity_error` 記録。LINE 通知なし（§6-8。返金の実行自体は Stripe ダッシュボード — 記録のみ）
- `charge.dispute.created`: **返金処理とは分離** — 係争開始は金額・status を変えず、`integrity_error` に dispute 事実を記録して管理画面へ（資格喪失は §10-2 の裁定操作を経る）
- **返金と effects の競合**: 返金イベントで `refunded` 化する時点で `effects_status IN ('pending','failed')`（= paid 効果未実行）なら、effects は**走らせず** `integrity_error` に「効果未実行のまま返金」を記録して人へ（受講確定・タグ・完了通知を返金後に自動実行しない — 実行済みの場合の後始末も §6-8 どおり人の判断）。**`running` 中の返金**は §8-1 の再確認規則が受け持つ: handler は claim 直後と各外部作用（(a) 遷移・(c) push・(d) fireEvent）の直前に `payments.status='paid'` を再読・確認し、`refunded` を検出したら残ステップを中断して `integrity_error` に記録（確認直後の返金という残余窓は受容 — integrity が人へ渡す）
- paid 遷移成功時: `ctx.waitUntil` で effects 実行（§8）を 1 回試行（完遂保証は毎分 cron）

## 6. 決済発行と `/pay/:token`

### 6-1. 発行（管理側・発行型）

- `POST /api/juku/payments`（owner/admin）: 入力 = 応募 id（+ 任意 `dueAt`）。ガード: **応募 status が `accepted` / `promoted` / `confirmed` のみ発行可**（落選・辞退・補欠・選考中は 409 — 支払対象外への ¥98,000 発行を排除。confirmed を許すのは手動 confirm 済み未入金の後追い請求のため）・**重複マークされた応募（`duplicate_kind` 非 NULL・`duplicate_cleared=0`）は 409**（同一人物の別応募行に対する二重の ¥98,000 発行を排除 — 部分 UNIQUE は (purpose, target_id) 単位のため target 違いを防げない）・friend 紐づけ済み（未紐づけは 409 で選考ボードへ誘導）・応募の cohort/line_account_id を複製・金額は `payment_purposes.default_amount`（**98000 をそのまま。100 倍事故はテストで金額を目視固定**）
- **`due_at` の正規化**: 入力が日付のみ（`YYYY-MM-DD`）なら **当日 23:59:59（JST）** に展開して保存する（「入金締切の暦日」= その日いっぱい。00:00 扱いで最大 24 時間早く自動辞退させない）。日時入力（ISO 8601）は**オフセットを問わず JST へ変換し、`toJstString` のリテラル書式 `YYYY-MM-DDTHH:mm:ss.sss+09:00`（`utils.ts:19-22` — **`+09:00` サフィックス必須**。ヘッダコメントどおり「suffix が `new Date()` の epoch 比較を正しくする」）**で保存する。**時刻比較の書き分け規則**: ① JS 内の比較は `isTimeBefore`（`utils.ts:28-30` — epoch 比較・Z/+09:00 両対応）② SQL の WHERE 述語（§5-3 / §6-2 手順 1 / §8-1 / §9 / §12-5 の claim・選択条件）は**同一書式（`toJstString` 形式）同士の文字列辞書順比較**とし、**閾値（now・now−15 分・expired_at + 猶予窓（判断 #23）等）は JS 側で `toJstString(new Date(...))` により構築してバインドする** — SQLite の `datetime()` 関数は使わない（オフセット付き入力を UTC 正規化しスペース区切り・ミリ秒なしの別書式を返すため、`toJstString` 形式との辞書順比較が壊れる）。**適用対象はアプリが明示的に書く時刻列のみ** — DDL の DEFAULT で埋まる列（`created_at`/`updated_at`）は別書式のため述語に混ぜない（§2 冒頭の境界規則）。サフィックスなし保存は `expires_at` クランプの epoch 変換や `isTimeBefore` が UTC 解釈で **9 時間後ろへずれ**、締切後も Session が開いたまま入金 → withdrawn 済み応募への ¥98,000 という事故になる（`+00:00` 入力の素通しも同罪）
- 発行 = ①既存 live 行（pending/paid）があればそれを返す（部分 UNIQUE が二重発行を拒否）②無ければ `payments` INSERT（status=pending・due_at: 当選 = 入金締切の暦日 / 繰り上げ = §7 の暫定値）③`payment_links` を `INSERT OR IGNORE`（トークンは `crypto.getRandomValues` 128bit → base64url。**応募に紐づき決済行を作り直しても不変**）
- 通知フローからの発行は §7 の 5 手の第 1 手として同じ関数を呼ぶ

### 6-2. Session 発行（claim → 外部 → 確定）

- **発行手順（claim → 旧世代回収 → snapshot → 作成 → 確定の 5 段。snapshot は claim では上書きしない** — 上書きすると stuck 回収に必要な旧パラメータが失われる）:
  1. **claim CAS**: `UPDATE payments SET session_seq = session_seq + 1, session_claimed_at = ? WHERE id = ? AND status = 'pending' AND (session_claimed_at IS NULL OR session_claimed_at < ?)`（10 分閾値 — 判断 #3。`session_request` には触れない）。changes=1 の勝者だけが進む。敗者は記録済み Session へ誘導、無ければ「混み合っています」で再試行案内
  2. **旧世代の回収**: `session_request` が非 NULL（= 過去の claim が確定に至らず残した snapshot）なら、**`session_request_seq` に記録された seq の Idempotency-Key + その snapshot をそのまま再送**して Stripe 側の結果を取り戻し（**回収キーを「現 seq − 1」と推定しない** — 回収 claim 自身が snapshot 保存前に停止すると snapshot の属する seq と現 seq − 1 がずれ、誤キー再送で元 Session が孤児化する。Stripe idempotency は同キー**同パラメータ**が条件 — 再計算すると idempotency error）、回収 Session が生きていれば expire する。**回収再送が 4xx で失敗した場合の snapshot 破棄規則**（Stripe の Idempotency キャッシュは 24 時間で失効し、それ以降の再送や「元リクエスト未到達」の再送は新規リクエスト扱いになる）: **新規リクエストとしてのパラメータ拒否（過去の `expires_at` 等での 400）は「元リクエストが Stripe に到達していない or キャッシュ失効 = 当該キーの Session は取得不能」の証明**なので snapshot を破棄（`session_request`/`session_request_seq` NULL 化）して手順 3 へ進む — ただし破棄してよいのは **snapshot の `expires_at` が現在時刻を過ぎている場合は無条件**、未経過の場合は「キャッシュ未ヒットの新規扱い拒否」であることをエラー型で確認できた場合のみ（idempotency 再生でのエラー = パラメータ不一致バグの兆候は破棄せず `integrity_error` へ）。行の記録済み Session が生存（`session_expires_at` > now + 余裕）なら **`getCheckoutSession` で状態を確認し**、`open` ならそれへ誘導して終了 / `complete`（支払済み・webhook 未着）なら「お支払いを確認中です」を返して終了（手順 4 の 4xx+complete 分岐と同一挙動 — 残り時間の長短で案内が割れないようにする）/ **`expired`（欄クリア失敗の残骸等 — 記録は未来でも Stripe 側は失効済み）なら欄を id 一致 CAS でクリアして手順 3 へ続行** / **照会自体の失敗（429/5xx・ネットワーク断）なら claim を解放して「時間をおいて再度お試しください」を返して終了**（snapshot は温存 — 次の claim の手順 2 が再試行する。この分岐規則は手順 4 の照会にも同じく適用）。**照会失敗分岐を除くいずれの終了時も `session_claimed_at` を NULL 化（claim 解放）+ 処理済み snapshot を破棄する**（確定 CAS を通らない経路が 10 分間新規 claim を塞がない・残った snapshot が次回アクセスで無用な Session 作成 → 即 expire を繰り返さない。**照会失敗分岐のみ claim 解放 + snapshot 温存** — 未処理 snapshot の破棄は旧世代回収の機会を失うため。温存の残骸は `expires_at` 経過後に 4xx 破棄規則が拾って自己解消する）
  3. **snapshot 保存**: 新パラメータを構築し `UPDATE payments SET session_request = ?, session_request_seq = session_seq WHERE id = ? AND session_seq = ?`（自 claim の確認付き）
  4. **作成**: 旧 Session が残っていれば `POST /v1/checkout/sessions/{id}/expire` してから作成する。**expire の失敗は種別で分岐**: 429/5xx（一時障害）= 作成に進まず **`session_claimed_at` を NULL 化（claim 解放）+ snapshot 破棄してから**エラーを返して終了（解放しないと「再クリックで再試行」が claim CAS の 10 分閾値に阻まれ「混み合っています」を返し続ける — 締切直前の不安定時間帯に致命的。失敗のまま新規作成すると「支払える URL が 2 本」の二重課金経路になるため作成へは進まない）/ 4xx（「open な Session ではない」）= `getCheckoutSession` で状態を確認し、`complete`（支払済み・webhook 未着）なら「お支払いを確認中です」を返して終了（**claim 解放 + snapshot 破棄** — 破棄しないと次回アクセスの手順 2 が未使用キーの再送で無用な Session 作成 → 即 expire を繰り返す）、`expired` なら旧欄をクリアして作成を続行。作成は `Idempotency-Key = payment_session:{payments.id}:{session_seq}`
  5. **確定 UPDATE は CAS**: `WHERE id=? AND session_seq=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM payment_links WHERE purpose=? AND target_id=? AND revoked=1)` を条件に session id/url/expires_at を記録し `session_claimed_at`/`session_request`/`session_request_seq` を NULL 化（**revoked の検査を確定 UPDATE の同一文に相関サブクエリで含める** — 事前再読とのすき間で revoke が割り込んでも原子的に弾く）。**0 行（= 作成中に取消・無効化・期限切れ・別 claim が割り込んだ）なら作成済み Session を即 expire する補償**を行い、URL を返さない
- Session パラメータ: `mode=payment`・`customer`（§6-4）・`line_items`（unit_amount=行 amount・currency）・**`expires_at = min(now + 23 時間 55 分, due_at)`**（Stripe 上限 24h ちょうどはパラメータ構築〜API 到達の経過・時計ずれで「上限超過」拒否になり得るため 5 分の余裕を既定にする。残り 30 分未満なら発行せず期限切れ表示 — Stripe 下限）・`payment_method_types[]=card`・`payment_intent_data[setup_future_usage]=on_session`・保存カードの再表示設定（`saved_payment_method_options[payment_method_save]=enabled` 等 — **Stripe 仕様に対する適合組の検証と確定は実装時** — 判断 #4）・`success_url` / `cancel_url`（LIFF 完了ページ — 判断 #5）
- **metadata 契約**: Session に `payment_id` / `purpose` / `target_id` / `line_friend_id`。**`payment_intent_data[metadata]` にも `payment_id` / `purpose` / `target_id` を複写**（返金系イベントの行解決に必須）

### 6-3. `/pay/:token`（GET 無副作用 + LIFF 本人認証）

- `GET /pay/:token` は worker が **`/?page=pay&token=…&liffId={PAY_LIFF_ID}`** へ 302 するだけ（**副作用ゼロ** — LINE の link preview が GET を先読みしても Session 発行・open_count 加算が起きない。P2 残課題「link preview の GET 先読み」の解消）。**`liffId` の明示付与は必須**: `detectLiffId()`（`main.ts:37` — `?liffId=` パラメータ優先・無ければビルド焼き込みの `VITE_LIFF_ID` にフォールバック）の既定は**塾とは別の旧 LIFF**であり、付与しないと `liff.login` が旧 LIFF のエンドポイントへ飛んで ID トークンを取得できず**本人一致検証が全件失敗する**（env `PAY_LIFF_ID` = 塾応募フォームと同一の LIFF ID — §3）
- `client/pay.ts`: `liff.init` → `liff.getIDToken()` → `POST /api/pay/session`（body `{ token }`・ID トークンは `Authorization` ヘッダ — `verifyCallerLineUserId` の既存呼び出し形）→ 応答が `redirect` なら Stripe へ遷移、`message` なら案内表示（分岐は判断 #6 の全数列挙 10 種が正 — 本人不一致 / 期限切れ / 支払済み / 無効化 / 受付終了 / Stripe 障害 / 検証一時エラー / 利用不可 / 支払確認中 / 混み合っています）
- `POST /api/pay/session`（認証スキップ + レート制限）: **⓪LIFF ID トークン検証を最初に行い**、開いた本人の `line_user_id` を確定する（**Phase 1 §6-1 手順 0 のとおり本人確認が最初**。**検証インフラの失敗と本人不一致を区別する**: `verifyCallerLineUserId` は非 200・失効をすべて null に潰すため、`routes/forms.ts:855-861` の `verifyLineUserIdSafely` の前例に倣い LINE API 障害・fetch 例外は「一時的なエラー・時間をおいて再試行」に写像し、「ご本人専用です」は一致検証の不一致にのみ使う）→ ①`payment_links` を token で解決（内部）②③live 行の解決・revoked 判定（内部 — **ユーザーへの状態開示（受付終了 / 支払済み / 無効化）は④の一致検証を通過してから**。トークンだけを持つ第三者に決済状態を観測させない）④**一致検証の主語は応募起点**: `payment_links.target_id` の応募の**現在の** friend の `line_user_id` と⓪の本人を照合する（決済行起点にしない — live 行が無い「受付終了」経路でも照合が成立する。**実装は「target_id → 所有者の line_user_id」の解決を purpose handler 側の関数に寄せる** — §6-3-2 の「purpose 追加 = 契約 1 行 + handler 1 エントリ」を守るため、リダイレクタ共通部に juku_applications への直接参照を置かない。不一致 = 「このリンクはご本人専用です」。**応募の friend が NULL（発行後の紐づけ解除）で照合不能な場合は状態を開示せず**汎用メッセージ「このリンクは現在ご利用いただけません。お問い合わせください」を返す — 無検証の状態開示にも、正当な本人への誤った「ご本人専用」にも倒さない。**`open_count`+1・`last_open_at` 更新は一致検証通過後**）⑤`due_at` 超過 → 期限切れ（cron 到達前でも即時）⑤'**Session 発行に進む前の friend 整合検証**: 決済行の `friend_id` == 応募の現在の `friend_id` を確認 — 不一致（発行後の付け替え）は発行に進まず「利用不可」メッセージ + `integrity_error` 記録（Phase 1 §6-1「紐づけ解除・付け替えが起きた決済は人が判断」の実装点。④の応募起点照合だけだと付け替え後の新 friend がそのまま支払えて Customer と支払者が別人になる — **§6-4 の Customer 解決キーは決済行の `friend_id`** であり、この検証通過により応募の現在値と常に一致する）⑥§6-2 の Session 解決 → `{ redirectUrl }`。Stripe API 障害は「時間をおいて再度お試しください」（行は pending のまま — 再クリックで復帰）

### 6-4. Stripe Customer（裁定 #16）

- `stripe_customers` を **(friend_id, 現在キーの livemode)** で get-or-create（`INSERT OR IGNORE` + 再読で並行を収束。`createCustomer` は Idempotency-Key 付き — §4）。Session は必ず `customer` 付きで作成
- **livemode 分離**: PK が `(friend_id, livemode)` なので test / live の Customer 対応は独立の行として共存する（test キーで作った Customer を本番 Checkout に渡す事故も、モード往復（live→test→live）で live の Customer 対応が失われて保存カードが引き継がれない事故も、構造的に起きない）
- **受け入れ条件: 2 回目以降の Checkout でカード再入力なしに決済できること**（test モードの 2 決済で実測 — §14 テスト計画）
- friend の紐づけ解除・付け替えが起きた決済は `integrity_error` に記録して人が判断（Customer の自動付け替えはしない）

## 7. 決済リンクの送付（M3 通知への組み込み — §6-2）

- `AUTO_VARIABLE_KEYS` に `payment_url` を追加（**応募別の自動変数** = variables hash 対象外。本文一致は既存の template_content hash が担保）
- 対象種別: `accepted` / `promoted`（`rejected` / `waitlisted` で `{{payment_url}}` を使ったらレンダリングエラーにする — 判断 #7）
- **2 段階レンダリング**（M3 実機の送信フロー `定員チェック → 3 hash → renderForTargets → run claim → 送信ループ` に合わせる）:
  1. **事前検証パス**: 既存 `renderForTargets`（`juku.ts:3620`）は変えず、`payment_url` にはプレースホルダを注入して変数検証のみ行う（**決済発行はしない** — run claim 前の発行は claim 失敗・定員中断で宙に浮いた決済行を作るため）
  2. **送信ループ内で宛先ごとに 5 手**（`executeNotificationSend` の宛先処理に挿入）: `①決済発行（§6-1。既存 live 行があれば再利用。**`payment_links.revoked=1` の宛先は発行せずスキップして結果 failed（理由: リンク無効化中）に落とす** — 無効化済み URL を本文に載せない） → ②実レンダリング（発行済み URL を変数 map へ注入 — 判断 #8） → ③宛先 claim（rendered_content には実 URL 入り本文を保存） → ④push（**直前の再確認は行の live + 非 revoked も見る**） → ⑤resolve`。定員超過による中断・run 停止時は**未到達宛先の発行が起きない**（①が宛先単位のため）。**1 invocation の宛先処理上限**（判断 #24 — 5 手化で宛先あたりのサブリクエストが従来の約 2 倍になるため、Workers 上限に対する安全弁）: 上限到達時は定員中断と同じ経路で run を打ち切り、未着手宛先は run の close → 再送信で継続する（未到達宛先に決済行は作られない）
- **繰り上げの `due_at`**: 発行時は「発行時刻 + 48h」の暫定値 → ⑤resolve で `promotion_deadline`（送信成功時刻 + 48h — M2 実装済み）と同値へ更新。更新失敗は暫定値残置（数分早いだけの安全側）
- **取消補償**（この送信フローで**新規に**発行し、リンクが本人に届いていないことが確実な行のみ）: ②の失敗・③claim 後の push 直前再確認（`isJukuNotificationSendable`）失敗・④の失敗確定 → `canceled` に戻す。**③claim 不成立は事由で分岐**: `juku_notifications` に当該（application, type）の既存行が**ある**場合 = 別フローがリンクを所有し得る — 決済行に触れない（Phase 1 §6-2 の規則。トークン不変のため既送 URL を殺さない）/ 既存行が**ない**のに不成立（run close・応募状態変更・宛先変更）= 新規発行行を `canceled` に戻す — **取消は単一文の CAS で行い**（`UPDATE payments SET status='canceled' WHERE id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM juku_notifications WHERE application_id=? AND type=? AND result != 'failed') AND NOT EXISTS (SELECT 1 FROM payment_notifications WHERE payment_id=? AND kind='link' AND result != 'failed')`）、確認と取消の間に別 run の claim・**個別送信（§12-1・kind='link'）の送達**が滑り込む TOCTOU を原子的に塞ぐ。**両 NOT EXISTS とも `result != 'failed'` 条件付き** — ③claim 後の再確認失敗・④push 失敗確定の補償は**自分の通知行を failed に resolve してから**この CAS を発行する（自分の failed 行が取消を塞がない。`failed` 以外の値（`sending` / `success` / `unknown` / `alt_contact` — `juku_notifications.result` の実値域）はいずれも「届いた可能性」を意味するため取消を塞ぐ）。**CAS 成功後、行に `stripe_session_id` が記録されていれば expire を試行**（過去に送達済みの不変トークン経由で並行発行された Session を取消後に支払可能なまま残さない — §6-1 の原則。expire 失敗はログに残す — 支払われても §5-4 の 2 段 CAS が held で受ける）。さらに **④push の直前に決済行が live（pending/paid）であることを再確認**し、canceled 化されていたら push を中止して resolve failed（取消済み URL の送信防止。再確認直後の取消という残余窓は受容 — その場合もトークン不変のため §6-1 の再発行で同じ URL が復活し、実害は再送の手間に留まる）。④成功後の⑤のみ失敗 = 行を残す。④の結果不明（`sending` 残留）= 自動処理せず人の確認へ（既存 juku 通知と同じ）。当選（暦日期限）は失敗段階を問わず残してよい
- **失敗確定後の再送経路**: M3 の宛先 claim は `INSERT OR IGNORE`（`claimJukuNotificationTarget`）のため **failed 宛先の同一 type 再送は構造的に不可**。決済リンクの再送は **§12-1 の「決済リンク個別送信」**（`payment_notifications` kind='link' の単発経路 — M3 run 基盤とは独立）が担い、その時点の §6-1 発行が live 行不在なら新規発行する。alt-contact / `unknown`→手動成功の解消経路も同じ: トークンは応募に紐づき不変のため、**既発行行が残っていれば同じ URL がそのまま有効**（期限の調整は §12-3 の延長操作）
- **テスト送信**: 決済発行は行わず `payment_url` はプレースホルダ表示（判断 #9）。テスト/本送信の本文一致ゲート（3 hash）は自動変数ゆえ影響しない
- 期限延長時は `due_at` と `promotion_deadline` の両方を更新する（§12-3 の管理操作）

## 8. 後続作用（§6-4。effects claim + `juku_tuition` handler）

### 8-1. claim の枠組み（purpose 非依存）

- 対象: `status='paid' AND effects_status IN ('pending','failed') AND effects_attempts < 5 AND …`。claim = `pending|failed → running`（`effects_claimed_at` 記録・attempts+1）。**一時失敗**（push 失敗・rev 競合の残余等）は `failed` + `effects_error` で自動リトライ。`running` 10 分超（`effects_claimed_at` 基準）は stuck 回収で `failed` に戻す（再走 = at-least-once。各ステップの冪等化が前提）
- **終端規則**（無限再試行と再開不能の両方を塞ぐ）: **恒久条件はリトライではなく完了扱い** — (a) の遷移不能（withdrawn 競合等）は `integrity_error` に記録したうえで**残ステップを実行して `done`**（(c) は抑止 — 下記）。`effects_attempts` 5 到達で自動リトライ停止（`failed` のまま）→ 管理画面「滞留」の**再試行操作**（attempts リセット）で人が再開する
- **返金との競合ガード**: claim 直後と各外部作用（**(a) 遷移・(b) タグ付与・(c) push・(d) fireEvent のすべて** — (b) も `tag_change` の外部発火を伴う）の直前に `payments.status` を再読し、`'paid'` でなくなっていたら（返金の割り込み）残ステップを中断して `integrity_error` 記録（§5-4 の running 競合の受け側）
- 起動: paid 遷移直後の waitUntil + 毎分 cron

### 8-2. `juku_tuition` handler（(a)〜(d) は個別に冪等）

| 作用 | 実装 |
|---|---|
| (a) `accepted/promoted → confirmed` | **`canTransition`（`juku-state.ts`）で遷移可否を検証してから** `applyJukuTransition` を system actor で呼ぶ（DB 層は無検証 — バリデーションは呼び出し側責務という既存分離を踏襲）。rev は読み直して最大 3 回リトライ。既に `confirmed` = 成功扱い。それ以外の状態（`withdrawn` 競合等）= 遷移せず `integrity_error` 記録（**この場合 (c) は自動送信しない**）。遷移バッチに `resolveTransitionTagEffect` の `塾<期>_受講確定` タグ pending を同梱し、`completeTransitionTag` で完遂 |
| (b) `塾<期>_入金済み` タグ | `ensureTagByName(jukuTagName(cohort,'paid'))` → `attachFunnelTag`（契約 1〜3 は基盤が担保） |
| (c) 決済完了通知 | `payment_notifications` の `UNIQUE(payment_id,'paid')` claim → 本文構築 → push → resolve。**claim 規則**（kind='link'/'reminder' も共通）: `INSERT OR IGNORE` が不成立のとき、既存行が `result='failed'` なら `failed → sending` の CAS 再 claim を許す（effects 再試行が通知を再送できる唯一の経路。`sending`/`unknown`/`success` は再 claim 不可 — push 取消不能のため）。**M3 の一括通知基盤（renderForTargets・3 hash ゲート・run claim）には載せない** — 決済通知は 1 件ずつの単発送信で、テストゲートは不要かつ過剰。**CRM が当該応募の診断結果（現在結果）を取り込み済みかつ `result_url` 保存済みの場合のみ結果 URL を同梱**し完全版の開放を伝える。**未取り込みの場合は本文構築前にオンデマンド個別照会（§11-5 — timeout 2 秒・1 回のみ）を試行し**、取得できれば同梱・失敗なら同梱なしで送る（取り込みを待って通知を遅らせない、の範囲内の 1 回試行。診断同期が 6h tick のため入金ラッシュ時に「URL なし完了通知 + 後から C6a の URL 単独 push」という二重通知感が大半になるのを防ぐ）。**(c) 経由のオンデマンド照会は取り込み処理の C6a inline push を発火させず**（suppress オプション — 発火させると (c) の送信前に URL 単独 push が先着し得る）、**同梱送信が成功した resolve と当該現在結果の `result_url_send_state` NULL → 'sent' CAS は同一 D1 バッチで発行する**（別文にして間で停止すると通知 success + state NULL が併存し、C6a runner の対象条件に合致して URL 単独 push が飛ぶ — この節が防ぐ二重送信そのもの）— これで C6a を恒久抑止する（抑止しないと「URL 同梱の完了通知 + C6a の URL 単独 push」の逆向き二重送信になる。(c) の push が失敗した場合は立てない — C6a runner が独立に URL を届ける fallback として残る）。**同梱前の一致再確認**: 結果の `line_user_id` == 応募の現在 `line_user_id` == push 先 — 不一致なら同梱なしで通知（紐づけ訂正後の結果 URL 誤送を防ぐ）。`sending` 残留は自動再送せず管理画面へ（§12-2 に一覧 + success/failed の手動確定操作）。本文は固定文面（判断 #10） |
| (d) `cv_fire` | claim 内で `fireEvent`。**payload は既存キー互換を維持**: `eventData` に既存フローと同じ `{ type: 'purchase', amount, stripeEventId }` を含め（`eventData.type` で分岐する automation ルール・outgoing webhook・広告 CV 連携を塾決済で沈黙させない — §17 の回帰境界は互換 handler だけでなくこの発火にも掛かる）、`payment_id` / `purpose` / `target_id` を追加（受け手 dedup の材料。保証は at-least-once） |

### 8-3. 自己修復への組み込み（ダッシュボード仕様 §5-2「実装方式」の要求）

`runJukuFunnelTagSelfHeal` の手順 4 の後に **手順 4.5: payments 由来の導出**を追加:

```sql
SELECT a.line_account_id, a.friend_id, a.cohort
  FROM payments p JOIN juku_applications a ON a.id = p.target_id
 WHERE p.purpose = 'juku_tuition' AND p.status = 'paid'
   AND p.effects_status != 'held'    -- 裁定待ち（canceled→paid 救済 — §5-4）は先行付与しない
   AND a.friend_id IS NOT NULL
```

→ `塾<期>_入金済み` を derived に加える（friend・cohort の正は応募側）。既存の共有予算（`JukuFunnelBudget`）から `spend(1)` で消費。**剥奪はしない**（返金・expired への転落でもタグは残る — タグは経験の記録。返金時の KPI とタグの期待差は P2 残課題のまま受容し §12-2 の決済記録が正を持つ）

## 9. 期限切れ・自動辞退・リマインド（§6-7）

- **毎分 cron**（`payment-expiry.ts`）:
  1. `status='pending' AND due_at < now` を `expired` へ（per-row UPDATE。**同時に `expired_at` を刻む** — §9-2 の猶予窓の起点。件数上限は判断 #19 の内訳）
  2. **自動辞退**（**tick 内の実行位置は層 1 の後** — 判断 #19 の実行順が正。期限切れ化（手順 1）とは別段で走り、間に挟まる層 1 の救済照会が「未反映入金の paid 化」を先に済ませる）: `expired` の `juku_tuition` 行のうち対象応募が `accepted/promoted` のまま、**かつ同一 `(purpose, target_id)` に live 行（pending/paid）が存在せず、かつ expired 化から猶予窓（判断 #23 — 既定 20 分・層 1 周期より長い。**起点は `expired_at` 列**（§2-1。手順 1 の expired 化と同時に刻む）— `updated_at` は Session 欄クリア・integrity 書き込み・層 1 照会でも動くため、起点に流用すると窓が再スタートし続けて辞退が恒久停止する）を経過した**ものへ `withdraw` 遷移（再発行済みの応募を旧 expired 行を根拠に辞退させない。**猶予窓は締切直前に開始された決済（3-D セキュア等の処理中）の `checkout.session.completed` 到着を待つ** — 期限内に開始された支払いを数分差で自動辞退に巻き込まない。§5-4 の `expired → paid` 救済が猶予中に効けば live 行条件で辞退対象から自然に外れる）
  - **withdrawn 競合の回復手順（§12-2 ② の解消操作に含める）**: それでも「paid 受信済み・応募 withdrawn」の競合が起きた場合、運営は **admin 任意遷移（`checkAdminTransition` — 遷移表バイパス・理由必須・実在確認済み）で `withdrawn → confirmed` へ戻し**、effects の「再試行」で後続作用（タグ・完了通知・cv_fire）を完遂できる（回復不能ではない — Phase 1 §6-4「席の再配置か返金かは人が決める」の「席の再配置」の実体）。**注意: withdraw 時に `effectsFor` の `releaseClassCode` で配席は解放済み** — 復帰の任意遷移では配席の再指定が必要で、元の席が埋まっていれば定員超過を承知で押し込むか別クラスにするかの運用判断になる（system actor・detail に自動辞退の根拠。**遷移経路の共通規則どおり `resolveTransitionTagEffect` + `tagEffect` 同梱 + `completeTransitionTag` を通す** — `塾<期>_辞退` タグを 6 時間後の自己修復に遅らせない）。expired 化と withdraw は「1 つの**業務**単位」（Phase 1 §6-7 — 配席が永久に解放されない事態を防ぐ完遂保証）だが、**tick 内では別段**（間に層 1 の救済照会 — 判断 #19 の実行順・猶予窓 20 分）。**毎分の 2 が「expired かつ未 withdraw かつ猶予経過」を検出して完遂を保証する**（滞留③の自動回復。管理画面にも出す — §12-2）
  3. **リマインド**（Phase B・M-B1 — **8/25 までに本番稼働**）: `status='pending' AND due_at BETWEEN now AND now+24h` の行に claim → push → resolve（`payment_notifications(kind='reminder')`）。**claim は `INSERT … SELECT` 形で `payments.status='pending'` と期限窓を同一文の条件に含め、push 直前にも行が `pending` のままであることを再確認する**（事前抽出後に paid / canceled / expired / refunded へ変わった決済に未入金通知を送らない — 個別送信③と同じガード）。文面固定（判断 #10）。**期限延長後の再送は不可**（`UNIQUE(payment_id,kind)` — Phase 1 の確定契約。延長時の再案内は §12-1 の個別送信で運用し、本書では変更しない）。**8/25 より前に期限を迎える繰り上げ層（8/19〜の連絡 + 48h = 8/21 前後）にはリマインドが無い期間が生じる** — Phase B 配置の受容された帰結（当選通知本文の「48 時間以内」明記が一次の告知。M-A の実装が早く終わればリマインドの前倒しは可）
- **サブリクエスト予算**: 毎分 tick の決済ジョブ群（反映・effects・期限切れ/自動辞退・層 1（優先枠含む）・C6a）は**決済ブロック共有の文数予算 300** を 1 カウンタで消費する（invocation ごとに作る — funnel 予算と同じ規則。既存毎分ジョブ群に 700 残す。**層 1 の優先枠 30 件もこの財布の内数** — 内訳・実行順は判断 #19 が唯一の正）。各ジョブの件数上限（**判断 #19 の内訳**）は予算内に収まる安全弁として併置。6h tick には決済ジョブを載せない（毎分 tick が同時に走るため二重予算を作らない）
- 繰り上げの実行（誰を繰り上げるか）は管理者操作のまま（M2/M3 実装済み）。決済側の新規はない

## 10. entitlement API・資格喪失・ハンドオフ（診断連携の CRM 側）

### 10-1. `GET /api/juku/entitlement`（§6-9・docs/50 §5-3 契約）

- 認証: `Authorization: Bearer` を `ENTITLEMENT_TOKEN_CURRENT` / `_PREVIOUS` の 2 値とコンスタントタイム比較（**2 世代併存の無停止ローテーション** — docs/51 §6 が前提）。管理 API キーでは通さない。`rateLimitMiddleware` + `Cache-Control: no-store`。トークン値をログに出さない
- 判定:
  1. `externalId` が `juku_diagnosis_results` に存在（取り込み済み）→ **basis=result**: その行の `application_id`（superseded を含む現在の紐づき。NULL = 紐づけなし → `none`。**`archived=1`（対象外処分済み — 053 の既存列）も「紐づけなし」扱いで `none`** — 処分済みの結果に開放の権利を残さない。同期の自動差し替え（§11-3）・解除（§11-9）・C6a も archived 行を対象外とする）が判定基準の応募
  2. 未知の `externalId` → **basis=application**: リクエストの `jukuApplicationId` の応募で暫定判定（応募も未知なら `none`）
  3. **共通照合条件（両 basis）**: 判定基準の応募の現在の `line_user_id` == リクエスト `lineUserId`。不一致は `none`（越境防止）
  4. status（**判定は confirmed「経験」ベース** — `reachedStatusesOf` を使用）: confirmed 経験あり かつ `entitlement_revoked_at` 非 null → `revoked` / **confirmed 経験あり かつ `entitlement_revoked_at` NULL → `confirmed`（現在 status が `withdrawn` 等でも維持** — 確定後辞退が資格喪失に当たるかは運営の裁定事項であり、裁定前に完全版を自動失効させない — Phase 1 §6-8 の「自動で選考状態を戻さない」と同じ原則）/ confirmed 経験なし → `none`
  - **この判定は docs/50 §5-3 の契約値変更ではなく境界解釈である（宣言）**: docs/50 自身が「資格喪失かどうかの判定は CRM 側の業務判断であり、entitlement はその写像」と定めており、`revoked` の定義（「一度 confirmed になった後に資格を失った」）は裁定操作を経て成立する。裁定前の確定後辞退は「資格喪失が未確定」の状態であり、`confirmed` の継続はこの規定の素直な適用（診断側の台帳遷移（docs/51 §6-2）も `revoked` 応答のみに反応するため無害）。診断側が異なる解釈を取る場合は docs/50 の改訂裁定へ差し戻す（裁定 #17 の手続き）
- 応答: `{ status, basis, cohort, jukuApplicationId }`（`none` は cohort/jukuApplicationId を null）。未知 ID にも `none`（存在を漏らさない）。応募内容・氏名は含めない
- **アクセス監査**: リクエスト（externalId・jukuApplicationId・判定結果 status/basis・時刻・トークン世代）を構造化ログに記録する（docs/50 §10 の「アクセスをログに残す」要件。**トークン値・lineUserId 生値は書かない** — lineUserId は照合結果 bool のみ）

### 10-2. 受講資格喪失の裁定操作（§6-8 最小形 — Phase A）

- `POST /api/juku/applications/:id/entitlement-revoke`（owner/admin・理由必須）/ `…/entitlement-restore`。ガード: **confirmed 経験のある応募のみ**（`reachedStatusesOf` で判定 — revoked の意味論「一度 confirmed になった後」の実装）。`entitlement_revoked_at/_reason` を設定/解除し **`juku_entitlement_adjudications`**（§2-1）に記録。楽観 rev 適用
- 運用画面の拡充（返金記録との統合等）は Phase B 以降（本書では API + 選考ボード詳細のボタンまで）

### 10-3. 診断案内ハンドオフトークンの署名（C3 の CRM 側・結合検証の依存）

- `juku-handoff-token.ts`: HS256 JWT。ヘッダ `kid`（`HANDOFF_SIGNING_KID`）、クレーム `{ iss:"line-harness-juku", aud:"school-fit-diagnosis", v:2, kind:"juku", lineUserId, jukuApplicationId, cohort, iat, exp(=iat+60日) }`（docs/50 §4-1 / docs/51 §3-4 と同値）。秘密は `HANDOFF_SECRETS` の kid 対応値。トークン値をログに出さない
- 案内リンク形: `https://liff.line.me/{DIAGNOSIS_LIFF_ID}/apply?handoff=<JWT>`（docs/51 §2 で確定。LIFF_ID は env — §3）
- 発行 API（owner/admin・応募 id 指定で URL を返す）のガード: **friend 紐づけ済みの応募のみ**（docs/50 C3「未紐づけ応募には送信不可」）。トークンの `lineUserId` クレームは**応募の現在の `line_user_id`** から採る（リクエスト入力からは受けない）
- 本書のスコープは**署名サービス + 結合検証用の発行 API**まで。**F6（応募完了メッセージへの案内リンク自動組み込み）は診断公開トラックへ**（§16 — 診断公開と応募受付の分離運用が Phase 1 で確定済みのため、決済の期限に縛られない）

## 11. 診断 adapter の docs/50 v3 適合改修（impl-handoff §4-6 の 7 ギャップ）

1. **本番接続の実装**: `resolveJukuDiagnosisAdapter` を env（`DIAGNOSIS_RESULTS_URL/TOKEN`）から構成する HTTP adapter に置き換え（未設定 = no-op 縮退は維持）。`GET /api/integrations/juku/results` の一覧（`from/to/cursor/limit` + `nextCursor` ページング）と個別（`lineUserId`）に対応。401/429/5xx はリトライ可否を分類し連携状態記録へ
2. **突合キーの置き換え**: `line_user_id` 集約突合を廃止し、**封筒の `jukuApplicationId` 完全一致 + 応募の現在 `line_user_id` と封筒 `lineUserId` の照合**に変更。**現行の突合成立時の `診断_受診済み` タグ付与（`juku-diagnosis-sync.ts:310` 付近の `attachDiagnosisTag` — `ensureTagByName(DIAGNOSIS_TAG)` → `attachFunnelTag`）は新経路でも維持する**（回帰境界 — §17。§11-3 の「古い後着の superseded 直接紐づけ」でも同タグを付与する: タグは経験の記録で受診単位に依らない。欠けても自己修復 手順 4 が最大 6 時間後に補う）。不一致・応募不存在は自動紐づけせず未突合プールへ — **行は保存し（`application_id` NULL・`envelope_application_id` に原文保持）、事由を `integrity_error`（§2-3 の新列・生文字列・CAS 解消）に永続化**（発生自体が異常の信号）。手動解除済みの再自動紐づけ禁止は維持
3. **再受診の自動差し替えと最新選択**: 一致先応募に現在結果がある場合、**新結果へ自動差し替え**（旧結果は `superseded=1` へ降格・応募参照維持 — 部分 UNIQUE `idx_juku_diagnosis_current` と同一バッチ）。現行の `expectedCurrentDiagnosisId: null` CAS の「差し替え拒否」は同期経路では撤去（手動経路の CAS は不変）。**差し替え条件は「新結果の `takenAt` が現在結果より新しい」場合のみ**（tie は `externalId` 辞書順の大きい方）— バッチ内複数結果・個別照会（新しい順で届く）・バッチ跨ぎの順序逆転でも古い結果が current に戻らない。**current より古い結果の後着は「未突合」にしない** — 突合条件（`jukuApplicationId` 一致 + `lineUserId` 照合）を満たす限り **`application_id` 付き・`superseded=1` の過去受診として直接紐づける**（current は動かさない。docs/50 §4-3「課金・開示層は応募単位で一つ」— 紐づいた全スナップショットが同じ entitlement に解決されるための要件。未突合に落とすと当該 externalId の basis=result が `none` になり契約違反）
4. **不変スナップショット**: `upsertJukuDiagnosisResult` の上書きを廃止。同一 `externalId` の再受信は保存内容を変えず、内容差分を検出したら integrity 記録（人が検出）。旧「原則更新・updatedAt 単調性・tombstone 自動処理」は失効済み — 実装からも撤去
5. **取得窓とチェックポイント**: `from = 前回 to − 5 分`・`to = now − 60 秒`。**チェックポイントに保存するのは実際に照会した `to` の値**（現行の `lastSuccessAt = now` 保存では重なり窓が契約より 1 分短くなる — 保存値の意味を変更する）。**更新は全ページ完走時のみ**（`nextCursor` を辿る途中で失敗したら `to` を保存しない — 部分取得は破棄し次回同じ窓を再照会する。保存すると未取得ページが恒久的に飛ぶ。再受信は `externalId` 一意性で無害）。オンデマンド個別照会（選考ビュー表示・手動更新・`/juku/links` の「今すぐ同期」→ `lineUserId` 照会）に窓制約なし
6. **封筒メタデータ 7 項目の保存**（§2-3 の新列）+ **保存前の封筒検証**: 必須項目（externalId UUID 形式・lineUserId・jukuApplicationId・cohort・schemaVersion=2・**takenAt の ISO 8601 パース可能性**（最新選択の判定基準のため必須）・**engineVersion・datasetVersion・respondentDisplayName の存在**（docs/50 §5-1 の必須封筒フィールド）・resultUrl の URL 形式・childGender の値域）を検証し、（**schemaVersion の完全一致は前方非互換で正しい**: 診断側の版上げは docs/50 経由の契約更改を伴う取り決めのため、未知バージョンは取り込まず `intake_errors` に積んで契約更改を待つ — 黙って別スキーマを parse しない）不備の封筒は保存せず **`juku_diagnosis_intake_errors` 台帳**（§2-3 — 行を作れない異常でも消失しない）に記録してスキップ（本人性に関わる値を未検証で取り込まない）。**C6a: 突合成立時の結果 URL 自動送信** — **自動紐づけ成立時と手動突合（`POST /api/juku/diagnosis/:id/link` — `juku.ts:3044`。応募↔友だちの link-friend とは別物）成立時の両方**で `result_url` を本人 LINE へ push（docs/50 の「突合成立時」は手動を含む）。1 回性・再試行・stuck 検出・上限は §2-3 の claim 規則（attempts 5・claimed_at 10 分・結果不明は人が確定）に従う。**走行場所は毎分 tick の決済ブロック**（`payment-expiry.ts` と並置の小ジョブ・§9 の共有予算から消費 — 6h の診断同期 tick では配信が遅すぎる）。**runner の対象は §2-3 のとおり `state IS NULL`（claim 前停止の回収 — 突合成立時の inline push は最適化で、欠けても runner が完遂を保証する）と `failed`（attempts<5）の両方**。送信直前に結果の `line_user_id` == 応募の現在 `line_user_id` を再確認（不一致は送信せず integrity 記録）
7. **表示 parser の schemaVersion 2 対応**: web の診断カードを新 payload（reading 各カード・synthesis・tension・candidates・rawAnswers）に更改（後方互換不要 — データ 0 件）。**保存した全量に運営が管理画面から常に到達できること**（生回答の見せ方は判断 #13）。fitScore 数値は表示しない（保持はする）
8. **応募の `line_user_id` 訂正時**: 紐づけ済み結果の `lineUserId` との不一致を integrity 記録に出す（訂正 API に検査を追加。後始末は運営判断）
9. **紐づけ解除の過去受診対応**: 現行の unlink は `superseded=1` の結果を拒否するが、docs/50 C4 は**現在結果・過去受診の双方への解除適用**を要求する — 診断の解除経路（`POST /api/juku/diagnosis/:id/unlink` — `juku.ts:3148`）を過去受診にも適用できるよう変更する（解除された過去受診は entitlement 判定から自動で外れる — `application_id` NULL 化の帰結）。**解除時は `superseded=0` に戻す**: `application_id` NULL のまま `superseded=1` を残すと応募別一覧（application 起点）にも未突合プール（superseded=0 想定）にも現れず、「保存全量に管理画面から常に到達できる」契約（docs/50 §5-2）に違反する — 解除後は独立スナップショットとして未突合プールに出す（部分 UNIQUE `idx_juku_diagnosis_current` は `application_id IS NOT NULL` 条件のため衝突しない）

## 12. 管理画面・可視化

### 12-1. 選考ボード（`/juku/seats`）

- 専用 API は新設しない: `GET /api/juku/applications`（`juku.ts:1219-1289`）の view 組み立て（`toBoardRow` 相当）に決済サマリ（live 行の status / due_at / paid_at / 発行有無）を追加し、seats 画面が決済状態列を表示
- **「資格喪失の裁定待ち」バッジ**: confirmed 経験あり・現在非 confirmed・`entitlement_revoked_at` NULL の応募に表示（entitlement は裁定まで `confirmed` を返し続けるため — §10-1 — 運営が裁定の要否に気づける導線）
- **未入金の応募への手動 confirm は従来どおり許すが警告表示を添える**（§6-4 手動 confirm の override 契約）
- 応募詳細に: 決済発行ボタン（§6-1）・リンク URL 表示（コピー）・**決済リンク個別送信**・資格喪失の裁定ボタン（§10-2）
- **個別送信の手順**（`payment_notifications` kind='link' の単発経路。当落通知の push 失敗確定後の再送経路 — §7）: ①live 行の解決（無ければ §6-1 発行。**`payment_links.revoked=1` なら 409 で拒否** — 無効化中の URL を送らない）②claim は `INSERT … SELECT` 形で **`payments.status IN ('pending','paid')` と revoked 非該当を同一文の条件に含める**（取消・無効化との read-then-claim 競合を原子的に排除）③**push 直前に行の live + 非 revoked 再確認**（§7 の M3 側と同じガード — 該当したら中止して resolve failed）④push ⑤resolve。**⑤成功時、対象が繰り上げ（`promoted`）かつ `promotion_deadline` が未同期（NULL — リンク初送達）なら `due_at` と `promotion_deadline` を送信成功時刻 + 48h へ更新**（M3 の ⑤resolve と同じ規則 — 判定は「新規発行かどうか」ではなく **promotion_deadline の未同期**で行う: 初回 push 失敗 → failed 再 claim → 再送成功のケースでは行が「既存」でも初送達であり、同期しないと発行時刻起点の暫定期限が残る。既に同期済みの行は動かさない — 延長は §12-3 の管理操作）

### 12-2. 整合エラー一覧の拡張（`GET /api/juku/integrity` + 画面）

既存応答（`applications` / `orphans` / `seminar` — `juku.ts:2063-2121`）に **`payments` と `diagnosis` の 2 キー**を追加する。

`payments` は 4 サブセクション: ①**未処理イベント**（`process_status='failed' AND attempts>=10`。「再処理」= `pending` + `attempts=0` + `next_attempt_at` NULL にリセット — §5-3。**legacy 行の再処理可否は `legacy_applied` で分ける**（`attempts` は一覧条件が `>=10` のため区別に使えない）: `legacy_applied=0` = マーカー設定前に失敗し続けた行 — **作用未実行が確定しているので再処理は安全**（リセット → 再 claim → マーカー CAS が実行門番）/ `legacy_applied=1` = マーカー後の失敗 — 作用の実行有無が不明なため**再処理を拒否**し（リセットすると「作用スキップのまま done」という成功の痕跡だけが残る）、「欠落の可能性 — Stripe ダッシュボードで手当て」の注記を出す）②**決済の整合エラー**（`integrity_error IS NOT NULL`。「解消済みにする」= `integrity_error` の**生文字列を CAS 条件**にクリア — seminar の `rawError` と同じ規則（解析済み JSON から組み直すとキー順・空白差で 409 になるため生文字列を保持して返す）。expired→paid 競合の解消操作 = 新 pending の取消 + **stripe_events に記録済みの paid イベントを根拠とする旧行の paid 化（イベント再適用 — 管理者の自由入力による手動 paid 化ではない）**、または返金の記録)③**滞留**（`pending` かつ `due_at` 超過 = cron 停止兆候 / `effects_status='running'` 10 分超 / `effects_attempts` 上限到達の `failed` / **`effects_status='held'` = canceled→paid 救済の裁定待ち（§5-4）** / `expired` かつ応募が `accepted/promoted` のまま = 自動辞退未完了 / **target 応募が存在しない live 行（polymorphic 孤児の検出）** / **live 行があるのに応募の friend が NULL または決済行 friend と不一致 = `/pay` 利用不可状態**（紐づけ整理の巻き添えで支払えないまま自動辞退へ進む前に人が気づける — 検知経路をユーザー問い合わせだけにしない）。effects の「再試行」（`failed` の attempts リセット）と「effects 実行」（`held → pending` — 裁定後の起動）と**「決済行 friend の付け替え」**（friend 不一致の是正 — 付け替えが正当な場合（OA 再追加で新 friend 行になった等）の Phase A で打てる唯一の手。条件: `pending` かつ生きた Session なし、または Session を expire してから。Customer は新 friend で get-or-create — 保存カードは新 friend 側に無ければ再入力）の操作付き）④**通知の結果不明**（`payment_notifications.result IN ('sending','unknown')` の一覧 + success / failed の手動確定操作 — 既存 juku 通知の運用と同型）

`diagnosis`: `juku_diagnosis_results.integrity_error IS NOT NULL` の一覧（未突合・内容差分・lineUserId 不一致）+ **`juku_diagnosis_intake_errors` の未解決一覧**（行を作れなかった封筒検証エラー）+ 生文字列 CAS の解消操作 + **C6a の結果不明一覧（'sending' かつ claimed_at 10 分超 — 人が sent / failed を確定）と attempts 上限到達一覧 + 再試行リセット操作**

### 12-3. 管理操作（Phase B・M-B2）

- **期限延長**: `due_at` UPDATE（繰り上げは `promotion_deadline` も同値更新。**入力の正規化は §6-1 の規則をそのまま適用** — date-only は 23:59:59 JST 展開・オフセット付きは JST 変換・**保存書式は `toJstString` 形式 `YYYY-MM-DDTHH:mm:ss.sss+09:00`**（§6-1 と同一 — サフィックス無し書式は epoch 変換 sink で 9 時間ずれるため不可）。管理 UI が `Z` 付きを素通しすると延長直後に自動辞退が発火する）。既送 URL はそのまま生きる
- **expired 行の再有効化**: 締切超過後の救済は延長では効かない（`/pay` は live 行が無いと「受付終了」）— **`expired → pending` の復帰操作**を設ける（`due_at` の延長と同時・同一 CAS で「同一 (purpose, target_id) に他の live 行が無い」ことを条件に部分 UNIQUE との衝突を防ぐ。応募が自動辞退済みなら admin 任意遷移での復帰とセットで運用 — §9 の回復手順）
- **リンクトークンの再生成**（漏洩対応）: `payment_links` の行を DELETE + 新トークンで INSERT（既送 URL は無効化される — 意図どおり。revoke と違い本人には新 URL を個別送信で届け直す）
- **リンク無効化 / 決済取消の操作順序（新規発行との競合を遮断する 3 段）**: ①**先に状態を変える**（`revoked=1` / `canceled` 化 + **`canceled_at` を刻む**（§7 の補償取消も同様 — 層 1 の 7 日判定の起点）— 以後 `/pay` の claim・確定 CAS（§6-2 ④ の status/revoked 再確認）が新 Session の発行・公開を弾く）→ ②既知の生きた Session を expire（**失敗したら操作全体をエラーで返し再試行** — 状態変更済みなので新規発行は起きず、旧 Session だけが残る）→ ③行の Session 欄をクリア（id 一致 CAS。欄を残すと再有効化時に失効済み URL を生存中と誤判定する）。Phase 1 §6-1 の「失効させてから状態を変える」の意図（取消後に支払える穴を塞ぐ）は、①が新規経路を遮断し②の必須完遂が旧 Session を閉じることで満たす — ①〜②間の数秒窓で滑り込んだ支払いは §6-4 の `canceled → paid` 救済が事実として記録し、`integrity_error` で人へ（金銭事実を消さない）
- **決済取消後の再発行**: §6-1 の発行がそのまま担う（部分 UNIQUE の外）
- **手動 paid 化（管理者の自由入力で paid にする操作）は設けない** — paid の根拠は webhook / 層 1 照合 / §12-2 ②の記録済みイベント再適用の 3 経路のみ（※手動 confirm は応募側の override として存在）

### 12-4. KPI 8 カード（ダッシュボード実装 判断 #12 の引き受け）

- dashboard API に決済完了数を追加: **`payments.status='paid' AND purpose='juku_tuition'`（上流ダッシュボード仕様 §4-1 の KPI 8 定義そのまま — held の除外はしない**: held でも入金は完了しており、金額指標を狭めるのは上流仕様の変更に当たる。タグ（§8-3 は held を除外）との乖離は上流 §4-3「数字の正はカード側・タグは配信の道具・両者は乖離し得る」の原則どおり）かつ target が当該 cohort の応募（distinct target_id）。カードは既存 KPI カードと同型・クリックで `塾<期>_入金済み` タグ絞り込みの友だち一覧へ

### 12-5. リコンシリエーション層 1（**Phase A・M-A5** — §6-6）

- **毎分 tick**（判断 #15。6h では「webhook 欠落 → 15 分以内に補正」の上流要件を満たせない）: `pending` かつ Session 発行済み、および**直近 7 日に `expired` または `canceled` へ落ちた Session 発行済みの行**（判定はそれぞれ `expired_at` / `canceled_at` 列 — `updated_at` は他の書き込みで動くため使わない。取消・無効化と支払いの競合の入金事実も webhook 欠落時に回収する — §5-4 の 2 段 CAS が held で受ける）のうち、**`session_checked_at IS NULL OR session_checked_at < now − 15 分`** の行を選択し（**「expired かつ応募が accepted/promoted（= 自動辞退候補・猶予窓進行中）」は通常上限の外の優先枠（判断 #15）で全件照会し**、残りを `session_checked_at` 昇順 — 優先順位だけだと候補数が 1 tick 上限を超えた分が次 tick へ回り、実効一巡が「周期 + 順番待ち」に伸びて猶予窓に入らない）、`GET /v1/checkout/sessions/{id}` で照会 → `payment_status='paid'` なら §5-4 の paid 遷移 / Session 失効なら欄クリア（**クリアは照会した session id と行の `stripe_session_id` の一致を CAS 条件にする** — 照会中に新 Session が確定した行の欄を旧応答で消さない。§5-4 の expired イベントと同じ id 一致規則）。**照会したら結果を問わず `session_checked_at = now` を更新する**（未決済でも行が後ろへ回り、上限 10 件でも全行が 15 分周期で巡回する — 同じ行が毎分再選択される飢餓を防ぐ。`updated_at` は業務更新の意味を保つため流用しない）。対象は当選者数で頭打ち（全件スイープしない）。§9 の決済ブロック予算から消費・1 tick 上限あり（**判断 #15** — 層 1 10 件。判断 #11 は期限切れ cron の話で別物）

## 13. 実装順（1 PR = `feat/juku-payment`・1 項目 = 1 コミット）

| # | 項目 | 対応節 | 期限区分 |
|---|---|---|---|
| M-A1 | migration 056 + shared 型 + db ヘルパー（payments / stripe 拡張） | §2 | Phase A |
| M-A2 | stripe-client + 署名検証書き直し + 記録/反映パイプライン + 互換 handler 移設 | §4 §5 | Phase A |
| M-A3 | 発行 API + `/pay/:token`（LIFF ページ・Session 発行直列化・Customer） | §6 | Phase A |
| M-A4 | 通知組み込み（payment_url・5 手・繰り上げ暫定 due_at・テスト送信） | §7 | Phase A |
| M-A5 | 後続作用 handler + 自己修復 4.5 + 期限切れ/自動辞退 cron + **リコンシリエーション層 1**（§12-5 — **Phase A へ前倒し**: 入金は 8/19 の当選連絡直後から発生し得るため、webhook のエンドポイント誤設定・購読漏れ・反映失敗を 15 分以内に補正する網を初日から張る。Phase B に置くと 8/19〜24 の欠落は Stripe ダッシュボード目視でしか気づけない） | §8 §9 §12-5 | Phase A |
| M-A6 | entitlement API + 資格喪失操作 + ハンドオフ署名 | §10 | Phase A |
| M-A7 | 診断 adapter 適合改修（接続・突合・差し替え・不変・窓・封筒・C6a・parser） | §11 | Phase A |
| M-A8 | 選考ボード決済列 + 個別送信 + integrity 拡張 + KPI 8 + api.ts | §12-1・§12-2・§12-4 | Phase A |
| M-B1 | リマインド | §9 | Phase B（**8/25 まで**） |
| M-B2 | 管理操作（延長・無効化・取消 — §12-3）+ 資格喪失の運用画面拡充 | §12-3 | Phase B（8/26） |

依存: M-A2 → M-A3 → M-A4 / M-A5。M-A6・M-A7 は M-A1 後に並行可。各コミット前にコードレビューゲート（呼び出し元の運用）。

**返金・dispute 受信処理（§5-4）を M-A2 = Phase A に置く根拠**: Phase 1 §6-8 の「実装は後日で可」は**返金の運用（記録 UI・積極的対応）**を指す。webhook 受信自体は本番稼働と同時にイベントが届き得るため、**受信時に安全に記録・状態反映する処理**（refunded 単調更新・dispute の integrity 記録）は webhook 基盤（M-A2）から分離できない — 返金操作 UI・返金起点の運用は従来どおり Phase C（§16）。

## 14. 検証コマンド（必須要素②）

```bash
pnpm --filter @line-crm/shared build   # 最初に実行（worker typecheck が gitignore された dist に依存）
pnpm --filter worker typecheck
pnpm --filter worker build             # vite build — pay クライアント含む実バンドル・静的アセット生成の検証
pnpm --filter worker test              # 基準線 1200 通過 + 新規分
pnpm --filter @line-crm/db test        # 基準線 363 通過 + 新規分
NEXT_PUBLIC_API_URL=http://localhost:8787 pnpm --filter web build
pnpm --filter web test                 # 基準線 103 通過
pnpm --dir packages/db generate:bootstrap && pnpm db:bootstrap:local
```

**テスト計画の要点**（P2 残課題「受け入れテスト計画」の引き受け。すべて時刻・fetcher 注入で決定的に）:

- 署名検証: 正常 / 改ざん / timestamp ±300 秒境界 / 複数 v1（ローテーション）/ secret 未設定 503 / `jstNow` 混入検知（UTC 固定のテスト）
- paid 遷移: イベント順序の全順列（completed → succeeded / 逆順 / expired 遅着 / 再送重複）で最終状態が同一・金額不一致 / metadata 不一致は integrity
- 反映 claim: 10 回目の処理が `processing` stuck → `failed` 回収 → 未処理一覧に載る・「再処理」リセット後に自動取得へ戻る
- 返金系: `charge.refunded` の順序逆転で `refunded_amount` が巻き戻らない・全額到達で `refunded`・dispute は金額 / status 不変で integrity のみ・effects 未実行のまま refunded 化 → effects 抑止 + integrity・返金系の行解決 3 経路（metadata / PI / charge）
- 部分 UNIQUE: 二重発行拒否・expired 後の再発行・refunded 後の再発行・`expired → paid` 救済と再発行済み競合
- Session 直列化: 並行 claim で勝者 1 人・stuck 回収の**同キー同パラメータ**再送・確定 CAS 失敗（取消 / revoke 割り込み）で作成済み Session の expire 補償・expires_at クランプ（残 30 分未満は発行しない）・**金額 98000 の目視 assert**
- Customer: get-or-create の並行収束・Idempotency-Key・**test/live（livemode）切替で Customer を再作成し混用しない**
- 発行ガード: `accepted/promoted/confirmed` 以外への発行拒否・date-only `dueAt` の 23:59:59 JST 正規化
- effects: 冪等（同一 claim 完走の再実行で遷移 / タグ / 通知が増えない。cv_fire は stuck 回収の再走でのみ再発火し得る = at-least-once — 完走済み claim の再実行では発火しない）・withdrawn 競合で integrity + 通知抑止 + 残ステップ完遂で `done`・attempts 上限到達 → 滞留一覧 → 再試行リセット・**running 中の返金割り込みで残ステップ中断 + integrity**・**(c) の failed 行を effects 再試行が `failed → sending` 再 claim で再送できる**
- 期限切れ: expired 化 + withdraw の再試行収束・withdraw 遷移の `_辞退` タグ即時付与・繰り上げ 48h の暫定 → resolve 更新
- 通知 5 手: 各段階の失敗と補償（取消 / 残置 / 人渡し）が §7 の表どおり・run claim 失敗 / 定員中断で未到達宛先に決済行が作られない・個別送信（kind='link'）の claim 1 回性
- 公開 API: `/api/pay/session` と entitlement の IP キーレート制限・GET `/pay/:token` の無副作用
- entitlement: 判定行列（basis × status × 照合条件 × revoked）+ 未知 ID の `none` + 2 世代トークン + 監査ログにトークン値が出ない
- handoff JWT: kid 選択・署名検証（診断側検証コードとの相互試験は結合検証で）・60 日境界・未紐づけ応募への発行拒否
- adapter: ページング・重なり窓（チェックポイント = 照会 to）・不変スナップショット差分 integrity・封筒検証不備のスキップ + integrity・**再受診の最新選択（takenAt 逆転・同時刻 tie）**・過去受診の解除・lineUserId 不一致・オンデマンド
- C6a: claim 1 回性・push 失敗 → failed → 自動再試行・sending stuck・手動突合でも送信・送信直前の本人一致再確認
- 表示: schemaVersion 2 payload の全量表示（reading 各カード・candidates・rawAnswers 80 問）
- 追加分岐: `refunded` 行への後着 paid イベント（補完のみ・done）・payload 900KB 超行の再処理不可・archived 結果への entitlement `none`・**`診断_受診済み` タグの回帰（新突合経路 + superseded 直接紐づけの両方で付与）**・決済ブロック予算到達時の縮退（次 tick 持ち越しの件数記録）・C6a が superseded / archived 行に送信しないこと
- 第 2〜3 巡追加分: 自動辞退の猶予窓（`expired_at` 起点・**判断 #23 の 20 分**（層 1 周期 + 5 分の下限を下回らないこと自体も assert）・猶予中の `expired → paid` で辞退対象から外れる）・§6-2 手順 4 の expire 失敗 3 分岐（429/5xx = claim 解放 + snapshot 破棄 / 4xx + complete = 「確認中」+ claim 解放 / 4xx + expired = 欄クリア続行）・friend NULL の照合不能経路（状態非開示の汎用メッセージ）・(c) の C6a suppress + `result_url_send_state` NULL→'sent' CAS（push 失敗時は立てず C6a fallback）・**オフセット付き `dueAt` 入力の JST 変換と `+09:00` 付き保存書式の assert**・legacy 行の再処理可否（legacy_applied=0 は安全・=1 は拒否）
- 結合検証（test モード・手動）: 発行 → LIFF → Checkout（test カード）→ webhook → confirmed + タグ + 通知 + entitlement `confirmed`、2 決済目のカードプリフィル確認

## 15. 実装時判断リスト（必須要素③）

| # | 論点 | 既定の扱い |
|---|---|---|
| 1 | `Stripe-Version` | 実装時点の最新安定版に固定しコードに明記（挙動差はテストで検出） |
| 2 | 反映 cron のバックオフ係数 | 既定: `next_attempt_at = now + min(2^attempts, 60) 分`。**1 tick の件数上限は判断 #19 の内訳（反映 20 件）が唯一の正** |
| 3 | Session claim の stuck 閾値 | 既定: 10 分（effects と同値。Stripe 呼び出しは数秒のため十分な余裕） |
| 4 | 保存カード再表示の適合組 | `setup_future_usage=on_session` + `saved_payment_method_options[payment_method_save]` 等を Stripe 仕様に対して検証して確定（受け入れ条件 = 2 回目の再入力ゼロ。§14 で実測） |
| 5 | `success_url` / `cancel_url` | 既定: `https://<worker>/?page=pay&token={token}&liffId={PAY_LIFF_ID}&done=1` / `…&canceled=1`（**`?page=` 直接形式** — `/pay/:token` の 302 を経由せず、既存 `getPage()` の `?page=` ディスパッチだけで完了 / 中断表示に到達する。**`liffId` の付与必須** — 無いと Stripe から戻った ¥98,000 支払い済みユーザーが旧 LIFF へ飛ばされ完了画面に到達できない）。`client/pay.ts` が `done` / `canceled` パラメータを見て表示分岐 |
| 6 | `/pay` の案内文言一式（10 種） | 既定: Phase 1 §6-1 の文言をベースに実装時確定（トンマナは既存 LIFF に合わせる）。分岐の全数: 本人不一致 / 期限切れ / 支払済み / 無効化 / 受付終了 / Stripe 障害 / 検証一時エラー（⓪）/ 利用不可（friend NULL — ④）/ 支払確認中（手順 4 の 4xx+complete）/ 混み合っています（claim 敗者） |
| 7 | `payment_url` の許可種別 | 既定: `accepted` / `promoted` のみ。他種別での使用は検証エラー（`FORBIDDEN_VARIABLE_KEYS` の逆 = 許可リスト方式の追加実装） |
| 8 | 発行フックの実装位置 | 既定: **送信ループ（`executeNotificationSend` の宛先処理）内で発行**し、実レンダリングの変数 map へ注入（§7 の 2 段階レンダリングが正 — `renderForTargets` は事前検証専用でプレースホルダのみ・発行しない）。`buildAutoVariables` は同期のまま |
| 9 | テスト送信のプレースホルダ表現 | 既定: 固定文字列 URL 風表示 + 注記。実 URL 形へ寄せるかは画面で判断 |
| 10 | 完了通知・リマインドの文面 | 既定: 固定文面（結果 URL 同梱条件は §8-2 (c) が正）。テンプレート化は将来 |
| 11 | 期限切れ cron の 1 tick 上限 | **判断 #19 の内訳（期限切れ 50 行）が唯一の正**（当選者数で頭打ち。超過分は次分） |
| 12 | C6a の failed 自動再試行の上限 | 既定: 5 回で停止 → 管理画面へ（push 未達の失敗は再送安全 — §11-6。上限は無限再送の安全弁） |
| 13 | 生回答（80 問）の表示 | 既定: 診断カード詳細の折りたたみで全量表示（設問マスタなしの素の qid:値 + 読み解きカードの引用で足りる想定 — docs/50 §5-2） |
| 14 | 決済管理 UI の置き場 | 既定: 独立ページを作らず integrity 画面拡張 + 選考ボード内。決済一覧・商品マスタ UI は Phase C |
| 15 | 層 1 ポーリングの件数上限 | **判断 #19 の内訳（層 1 10 件）が通常枠の正**（毎分 tick — §12-5。対象は `session_checked_at` 15 分条件で自然に絞られる）。**自動辞退候補（expired + accepted/promoted）は通常枠の外の優先枠 30 件で全件照会**（順番待ちで猶予窓を踏み越えないため — 30 件超は console 警告 + 窓の実効延長を §12-2 ③で可視化） |
| 16 | entitlement のトークン比較 | 既定: HMAC-SHA256 でダイジェスト化して `crypto.subtle.verify` 比較（timingSafeEqual 不在の Workers での定数時間比較） |
| 17 | 資格喪失ガードの confirmed 経験判定 | 既定: `reachedStatusesOf`（activity_log + 現在値）。ログ欠落時は現在 confirmed のみ許可 |
| 18 | 診断 adapter の同期 tick | 既定: 既存 6h tick + オンデマンド（Phase 1 §4-2。取り込み鮮度 7h 要件を満たす）。共有予算に参加 |
| 19 | 決済ブロック予算の内訳と実行順 | 既定: 反映 20 イベント / effects 10 件 / 期限切れ 50 行 / 層 1 通常 10 件 + **優先枠 30 件（判断 #15 — 同じ財布から出るため内訳に計上）** / C6a 再試行 5 件を上限とし、合計が予算 300 に収まる（§9。1 件あたり平均 2 文の概算で計 250 文水準 — 数値は運用で調整可・上限到達は console に件数を出す）。**実行順は「反映 → effects → 期限切れ化（§9-1・`expired_at` 刻印のみ）→ 層 1（優先枠 → 通常）→ 自動辞退（§9-2）→ C6a」に固定** — 期限切れジョブを 2 段に分割し、**救済照会（層 1）が辞退判定（§9-2）より tick 内でも必ず先に走ることを構造的に保証する**（マージン頼みにしない）。締切直後の混雑時も、受信済み入金の反映と未反映入金の救済照会が予算を先に取り、「入金未反映のまま辞退だけ進む」方向に倒れない |
| 20 | 資格喪失の裁定記録の置き場 | 既定: 専用台帳 `juku_entitlement_adjudications`（§2-1）。`juku_activity_log` の CHECK 拡張（再構築）は不可逆リスクが目的に釣り合わないため不採用 |
| 21 | 自動変数名の表記 | 既定: `payment_url` のまま（既存 `AUTO_VARIABLE_KEYS` の camelCase 慣習とは揃わないが、**Phase 1 §6-2 が `{{payment_url}}` を契約値として明記済み**のため変更しない — 変更は spec 差し戻し事項） |
| 22 | 選考ボード応答への決済サマリの取得方式 | 既定: cohort 全件を 1 回の JOIN（または IN 句一括）で取得して view に合成する（応募ごとの追加照会 = N+1 はサブリクエスト予算を圧迫するため不可） |
| 23 | 自動辞退の猶予窓 | 既定: expired 化から **20 分**（3-D セキュア等の completed 到着待ち + **層 1 の巡回周期 15 分より長くする** — 窓が周期より短いと webhook 欠落時の救済照会が窓内に間に合わない — §9-2。運用で調整可・下限は層 1 周期 + 5 分。**順番待ちの項は判断 #15 の優先枠（自動辞退候補は上限外で全件照会）が消す前提** — 優先枠を撤去する場合は下限式に `ceil(候補数 / 上限)` 分を足すこと） |
| 24 | 通知 run の 1 invocation 宛先上限 | 既定: 80 宛先（5 手化でサブリクエストが約 2 倍のため。上限到達は定員中断と同じ打ち切り経路 — §7） |

## 15-2. P2 残課題の処置（Phase 1 decision log の 9 件）

| 残課題 | 処置 |
|---|---|
| link preview の GET 先読み | **本書で解消**（§6-3 GET 無副作用） |
| 受け入れテスト計画 | **本書で引き受け**（§14） |
| 期限延長後のリマインド再送不可 | **受容**（§9。手動送信で運用） |
| 返金時の KPI とタグの期待差 | **受容**（§8-3。決済記録が正） |
| payload バリデーション詳細 | **一部引き受け**（§11-6 の封筒検証 + §2-2 の payload サイズ上限）。応答 payload の項目別バリデーション詳細は残課題 |
| プライバシー影響整理 | **一部引き受け**（§2-2 生 payload の保持・閲覧規則、§10-1 監査ログの生値排除。生回答・郵便番号の保持は Phase 1 §7 の「応募データと同一ライフサイクル」+ crm-spec §8.3 改訂（C8）の管轄）。包括的な影響整理は残課題 |
| キャッシュ SLA / 監視 SLA / 結果 URL の認可 | 残課題のまま（結果 URL の認可は診断側 docs/51 の管轄。他は運用フェーズで扱う） |

## 16. スコープ外

- **Stripe 本番プロビジョニング（Shu 作業）**: 本番アカウントの API キー・webhook エンドポイント登録（**エンドポイントの API version は §4 で固定する `Stripe-Version` と同一値に設定する** — 版ずれの payload 差異を作らない。イベント購読は §5 の処理対象型）・`STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` の GitHub Secrets 投入（**投入 → デプロイの順** — fail-closed のため逆順は webhook 全滅）。実装・検証は test モードで完結させる
- 診断側の実装（docs/51 L1〜L6）・LIFF_ID / 3 系統秘密の受け渡し実務（運用手順。kid 採番は CRM 側 = 本書 §10-3 の env 設計まで）
- F6 応募完了メッセージへの診断案内リンクの自動組み込み（診断公開トラック — §10-3）
- イベント sweep 層 2・購入型（`self_serve`）の購入開始入口・`entitlements` テーブル・決済一覧 / 商品マスタ UI・返金操作 UI（Phase C — 返金は Stripe ダッシュボードで実行し CRM は記録のみ）
- maginavi export API・空席定義の裁定（別トラック）

## 17. リスクと注意（実装者向け）

- **回帰境界**: 既存 `payment_intent.succeeded` / `customer.subscription.deleted` の挙動（scoring・`purchased_` タグ・cv_fire）は互換 handler で 1 bit も変えない（friend 実在検証の追加のみ）。M3 通知の 3 hash ゲート・既存自動変数・juku 遷移バッチの規則・6h tick の既存ジョブ・イベント一覧 API・**診断突合成立時の `診断_受診済み` タグ付与（§11-2 — 突合経路の書き換えで落とさない）**を壊さない
- **金額**: JPY は zero-decimal。`unit_amount=98000` をそのまま（100 倍で ¥9,800,000 になる — §14 で目視 assert 固定）
- **時刻の 2 系統**: 署名検証・`stripe_created` は **UTC epoch 秒**、DB の TEXT 時刻は JST。変換を 1 箇所のユーティリティに集約し、`jstNow()` を署名検証に混ぜない（W3 の 9 時間ズレ事故）
- `routes/stripe.ts` の全面改修（M-A2）では、PR #16 が入れた `stripe.test.ts` の既存テスト（503 fail-closed 等）を落とさず新検証仕様（W2〜W4）のテストへ発展させる
- **決済ジョブの `scheduled` 内配置**: 既存ジョブと同じく**個別 try/catch で隔離**する（`scheduled` 冒頭の `getLineAccounts`（index.ts:867）と動的 import は無防備で、そこが落ちると tick 全体が空振りになる既存構造 — 決済ジョブはその後段に置かれるため、自身の例外で他ジョブを道連れにしない規律のみ守る）
- 一度 push した migration は変更しない（修正は新番号）。`bootstrap.sql` は生成物 — 手編集しない
- 秘密（Stripe キー・entitlement トークン・HANDOFF_SECRETS）の値をコード・ログ・チャット・doc に書かない
- worktree 方式・メイン checkout のブランチを切り替えない。コミットは呼び出し元（メイン）が行う

## 18. 変更履歴

- v0.1（2026-07-31）: 起草
