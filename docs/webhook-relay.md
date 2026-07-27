# Webhook Relay — Lステップ + LINE Harness + マジタク 並行運用

## 背景

LINE公式アカウントのWebhook URLは1つしか設定できない。
現在はLステップに向いており、line-mp（LINE Harness）とマジタクAPIにはWebhookが届いていない。

Webhook Relay Workerを間に挟み、3系統へ転送する。

```text
LINE Platform
    │
    │ POST /webhook (X-Line-Signature付き)
    ▼
Webhook Relay Worker (wh.magical-pass.com)
    │
    ├──→ Lステップ (rcv.linestep.net/v3/call/1657898203)
    │    ※ 既存の運用に影響なし
    │
    ├──→ LINE Harness (mk.magical-pass.com/webhook)
    │    ※ 友だち追加・メッセージ等のイベントを受信開始
    │
    └──→ マジタク API (/line/webhook)
         ※ LINE 連携・通知用の friend/postback イベントを受信
```

## セットアップ手順

デプロイは CI/CD（`.github/workflows/deploy.yml`）が既定。main への push で
テスト → `wrangler deploy` → シークレット同期まで自動で走る。

### 1. GitHub Secrets を登録

シークレットの SSOT は GitHub Secrets。デプロイごとに `wrangler secret bulk` で
Worker へ同期される。未設定のシークレットはスキップされ Worker 側の現在値が
保持される（空文字で上書きされる事故はない）。

```bash
# Messaging APIチャネルシークレット（relay自身の署名検証用。LINE Developers Consoleから取得）
gh secret set LINE_CHANNEL_SECRET --repo MagicAlPass/line-harness

# Lステップの現在のWebhook URL
gh secret set LSTEP_WEBHOOK_URL --repo MagicAlPass/line-harness \
  --body "https://rcv.linestep.net/v3/call/1657898203"

# line-mpのWebhook URL（workers.dev URL を使う。理由は下記）
gh secret set LINE_HARNESS_WEBHOOK_URL --repo MagicAlPass/line-harness \
  --body "https://line-crm-worker.{subdomain}.workers.dev/webhook"

# マジタクAPIのWebhook URL
gh secret set MAGITAKU_WEBHOOK_URL --repo MagicAlPass/line-harness \
  --body "https://webhook-production.magical-pass.app/line/webhook"
```

**`LINE_HARNESS_WEBHOOK_URL` に `https://mk.magical-pass.com/webhook` を設定しないこと。**
mk.magical-pass.com は同一Cloudflareゾーン（magical-pass.com）の plain Route であり、
CloudflareはWorkerからの同一ゾーンRouteへのサブリクエストで相手のWorkerを起動しない
（リクエストはDNSのオリジンへ素通りする）。line-crm-worker は `workers_dev = true` なので
workers.dev URL を経由すれば確実にWorkerへ届く。恒久対応としては mk を Workers Custom
Domain へ移行するか Service Binding 化する選択肢がある。いずれの場合もデプロイ後の
動作確認（手順5）で line-mp 側に友だち追加イベントが届くことを必ず確認する。

`MAGITAKU_WEBHOOK_URL` は、マジタク側の exported load balancer 設定で
`webhook-staging.magical-pass.app` / `webhook-production.magical-pass.app` が
Webhook 用 HTTPS 証明書の host として確認できる。deploy 前に Cloud Run /
Load Balancer / DNS / 証明書の現行状態を確認する。

現在の Relay Worker は `wh.magical-pass.com/*` の単一路線 worker で、secret
`MAGITAKU_WEBHOOK_URL` も active value は1つだけ。production LINE Messaging API
チャネルを `https://wh.magical-pass.com/webhook` に切り替える worker では production
URL を設定する。staging QA で `https://webhook-staging.magical-pass.app/line/webhook`
を使う場合は、production worker の secret を上書きせず、別 Cloudflare
environment / worker / route または staging LINE channel 用 Relay を用意する。

### 2. デプロイ

main へのマージ（push）で自動デプロイされる。緊急時の手動デプロイ:

```bash
pnpm deploy:webhook-relay
# シークレットも手動で入れる場合（通常はCIが同期するので不要）
cd apps/webhook-relay && wrangler secret put LINE_CHANNEL_SECRET  # ほか3つも同様
```

`workers_dev = false` にしているため workers.dev URL では公開されない。
入口は次手順のカスタムドメイン `wh.magical-pass.com` のみ。

### 3. カスタムドメインの設定

Cloudflare Dashboard → magical-pass.com のゾーンで：

1. **DNS → Records → Add record**
   - Type: `CNAME`
   - Name: `wh`
   - Target: `line-webhook-relay.{your-subdomain}.workers.dev`
   - Proxy status: Proxied (オレンジ雲)

2. wrangler.toml の routes 設定で `wh.magical-pass.com/*` を指定済みなので、
   DNS設定後にWorkerが自動でルーティングされる

### 4. LINE Developers Console の Webhook URL を変更

1. [LINE Developers Console](https://developers.line.biz/console/) にログイン
2. Messaging API チャネルを選択
3. **Messaging API → Webhook settings → Webhook URL** を変更:

```text
変更前: https://rcv.linestep.net/v3/call/1657898203
変更後: https://wh.magical-pass.com/webhook
```

4. **「Verify」ボタン**で疎通確認
5. **「Use webhook」**が ON になっていることを確認

### 5. 動作確認

1. LINE公式アカウントに友だち追加（テスト用アカウントで）
2. Cloudflare Workers のログで転送結果を確認:
   ```bash
   wrangler tail --config apps/webhook-relay/wrangler.toml
   ```
3. Lステップ側: 友だち追加が反映されていることを確認
4. line-mp側: `GET /api/friends/count` で友だち数が増えていることを確認
5. マジタク側: `/line/webhook` の受信ログと `line_webhook_event` への記録を確認

## ロールバック手順

問題が起きた場合、LINE Developers Console の Webhook URL を元に戻すだけ：

```text
https://rcv.linestep.net/v3/call/1657898203
```

line-mpには影響なし。Lステップは即座に復旧。

## 注意事項

- raw body と `X-Line-Signature` ヘッダーをそのまま転送するので、line-mp側・マジタク側の署名検証も通る
- relay 自身も `LINE_CHANNEL_SECRET` で署名検証し、`/webhook` 以外のパスや署名のない POST は転送しない（第三者による転送増幅・無料枠消費の防止）
- LINE Platform は Webhook 送信後 3秒以内にレスポンスを期待する。Relay Worker は即座に200を返し、転送は `waitUntil` で非同期実行
- Lステップ・line-mp・マジタクのいずれかの転送が失敗しても、他の転送先には影響しない（各転送は10秒でタイムアウト）
- **replyToken は1度しか使えない**: 同じイベントが3系統へ届くため、複数の系統が同じ replyToken で返信すると最初の1回以外は失敗する。line-mp側にはキーワード自動応答（`apps/worker/src/routes/webhook.ts` の `replyMessage`）があるので、Lステップ側の自動応答と条件が重ならないよう、返信責任をどちらか1系統に寄せる運用にする
- **転送は fire-and-forget**: 200を先に返すため転送失敗は LINE に伝わらず、LINE の再送も発動しない。`waitUntil` 中の Worker 停止や宛先障害でイベントが欠落しうる。欠落が許容できなくなったら Cloudflare Queues への投入 + 宛先別リトライ + デッドレター管理へ移行する
- line-mp 側に `webhookEventId` での重複排除はまだ無い。relay にリトライを入れる場合は先に重複排除を実装すること
- Cloudflare Workers の無料枠で十分（100,000 requests/day）
