#!/usr/bin/env bash
# GitHub Secrets を SSOT として Worker secrets を同期する（deploy.yml から呼ばれる）。
# 未設定の secret はスキップし、Worker 側の現在値を保持する（空文字で上書きしない）。
#
# apps/webhook-relay/sync-secrets.sh の同型。相違は対象 worker の指定だけで、
# 本体 worker は [env.production]（name = line-crm-worker）が実体のため
# migration ランナーと同じ `-c wrangler.toml --env production` で狙う。
set -euo pipefail

names=(
  STRIPE_SECRET_KEY
  STRIPE_WEBHOOK_SECRET
  PAY_LIFF_ID
  ENTITLEMENT_TOKEN_CURRENT
  ENTITLEMENT_TOKEN_PREVIOUS
  HANDOFF_SECRETS
  HANDOFF_SIGNING_KID
  DIAGNOSIS_LIFF_ID
  DIAGNOSIS_RESULTS_URL
  DIAGNOSIS_RESULTS_TOKEN
)

for name in "${names[@]}"; do
  if [ -z "${!name:-}" ]; then
    echo "::warning::$name is not set in GitHub Secrets — skipped (worker keeps its current value)"
  fi
done

secrets_file="$(mktemp)"
# 平文 secrets を書いた一時ファイルは、成功・失敗・中断のいずれで抜けても消す
# (set -e で途中終了しても runner のディスクに平文を残さない)
trap 'rm -f "$secrets_file"' EXIT
jq -n --args 'env as $e | reduce $ARGS.positional[] as $k ({}; .[$k] = $e[$k])
              | with_entries(select(.value != null and .value != ""))' \
  "${names[@]}" > "$secrets_file"
if [ "$(jq length "$secrets_file")" -gt 0 ]; then
  npx wrangler secret bulk "$secrets_file" -c wrangler.toml --env production
fi
