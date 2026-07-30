#!/usr/bin/env bash
# GitHub Secrets を SSOT として Worker secrets を同期する（deploy.yml から呼ばれる）。
# 未設定の secret はスキップし、Worker 側の現在値を保持する（空文字で上書きしない）
set -euo pipefail

for name in LINE_CHANNEL_SECRET LSTEP_WEBHOOK_URL LINE_HARNESS_WEBHOOK_URL MAGITAKU_WEBHOOK_URL MAGINAVI_WEBHOOK_URL; do
  if [ -z "${!name:-}" ]; then
    echo "::warning::$name is not set in GitHub Secrets — skipped (worker keeps its current value)"
  fi
done

secrets_file="$(mktemp)"
jq -n 'env | {LINE_CHANNEL_SECRET, LSTEP_WEBHOOK_URL, LINE_HARNESS_WEBHOOK_URL, MAGITAKU_WEBHOOK_URL, MAGINAVI_WEBHOOK_URL} | with_entries(select(.value != null and .value != ""))' > "$secrets_file"
if [ "$(jq length "$secrets_file")" -gt 0 ]; then
  npx wrangler secret bulk "$secrets_file"
fi
