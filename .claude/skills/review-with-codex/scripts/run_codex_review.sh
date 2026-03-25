#!/usr/bin/env bash
#
# run_codex_review.sh
# Markdown仕様書をCodex CLIにレビューさせるスクリプト
#
# 使い方:
#   bash run_codex_review.sh --file path/to/spec.md
#   bash run_codex_review.sh --file spec.md --context src/handler.go
#   bash run_codex_review.sh --file spec.md --round 2 --previous round1.txt
#

set -euo pipefail

# デフォルト値
TARGET_FILE=""
CONTEXT_FILES=()
ROUND=1
PREVIOUS_FINDINGS=""

usage() {
  cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Options:
  --file PATH            Markdown file to review (required)
  --context PATH         Additional source files for context (repeatable)
  --round N              Round number (default: 1)
  --previous PATH        Previous round findings file
  -h, --help             Show this help
EOF
  exit 0
}

# 引数パース
while [[ $# -gt 0 ]]; do
  case "$1" in
    --file)      TARGET_FILE="$2"; shift 2 ;;
    --context)   CONTEXT_FILES+=("$2"); shift 2 ;;
    --round)     ROUND="$2"; shift 2 ;;
    --previous)  PREVIOUS_FINDINGS="$2"; shift 2 ;;
    -h|--help)   usage ;;
    *)           echo "Unknown option: $1"; usage ;;
  esac
done

# バリデーション
if [[ -z "$TARGET_FILE" ]]; then
  echo "ERROR: --file は必須です"
  usage
fi

if [[ ! -f "$TARGET_FILE" ]]; then
  echo "ERROR: ファイルが見つかりません: $TARGET_FILE"
  exit 1
fi

if ! command -v codex &>/dev/null; then
  echo "ERROR: codex CLI が見つかりません"
  echo "インストール: npm install -g @openai/codex"
  exit 1
fi

# ドキュメント内容を読み込み
DOC_CONTENT=$(cat "$TARGET_FILE")

# コンテキストファイルがあれば読み込み
CONTEXT_BLOCK=""
for cf in "${CONTEXT_FILES[@]+"${CONTEXT_FILES[@]}"}"; do
  if [[ -f "$cf" ]]; then
    CONTEXT_BLOCK="${CONTEXT_BLOCK}

--- Related file: ${cf} ---
$(cat "$cf")
--- End: ${cf} ---"
  else
    echo "WARNING: コンテキストファイルが見つかりません: $cf"
  fi
done

# 前回の指摘があれば追加
PREVIOUS_BLOCK=""
if [[ -n "$PREVIOUS_FINDINGS" && -f "$PREVIOUS_FINDINGS" ]]; then
  PREVIOUS_BLOCK="

IMPORTANT: The following issues were found in a previous review round.
Only report issues that STILL EXIST. Do NOT re-report fixed issues.
If all issues are resolved and no new ones found, respond with: NO_ISSUES_FOUND

--- Previous findings ---
$(cat "$PREVIOUS_FINDINGS")
--- End previous findings ---"
fi

# プロンプト構築
PROMPT="Review the following Markdown specification document thoroughly.

Review criteria:
1. Logical contradictions or gaps in the specification
2. Edge cases that are not considered
3. Ambiguous descriptions in implementation steps
4. Whether the impact analysis is sufficient
5. Whether the test plan is comprehensive
6. Errors in code changes (diffs, SQL, etc.) described in the document
7. Consistency between the document and any related source code provided

For each finding, output in this format:
[P1] Section name - description (for critical issues: logic errors, spec gaps, code errors)
[P2] Section name - description (for warnings: missing edge cases, ambiguity, insufficient tests)
[P3] Section name - description (for info: style improvements, formatting)

If there are NO issues, respond with exactly: NO_ISSUES_FOUND
${PREVIOUS_BLOCK}

--- Document to review: ${TARGET_FILE} ---
${DOC_CONTENT}
--- End document ---
${CONTEXT_BLOCK}"

# Codex実行
echo ">> Round ${ROUND}: Codex review を実行中..."
echo ">> 対象: ${TARGET_FILE}"
echo "---"

RESULT=$(codex exec --sandbox read-only "$PROMPT" 2>/dev/null || true)

echo "$RESULT"
echo "---"

# NO_ISSUES_FOUND チェック
if echo "$RESULT" | grep -q "NO_ISSUES_FOUND"; then
  echo ">> ✅ 指摘なし！レビューループ完了"
  exit 0
else
  echo ">> 指摘あり — 修正が必要です"
  exit 1
fi
