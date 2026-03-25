#!/usr/bin/env bash
#
# .claude/settings.json から有効なプラグインを読み取り、
# プロジェクトスコープでインストールするスクリプト
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SETTINGS_FILE="$REPO_ROOT/settings.json"

# 色付き出力
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

info() { echo -e "${GREEN}[INFO]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1" >&2; }

# settings.json の存在確認
if [[ ! -f "$SETTINGS_FILE" ]]; then
    error "設定ファイルが見つかりません: $SETTINGS_FILE"
    exit 1
fi

info "設定ファイルを読み込み中: $SETTINGS_FILE"

# Python で JSON をパース（macOS/Linux 標準搭載）
plugins=$(python3 -c "
import json, sys
with open('$SETTINGS_FILE') as f:
    data = json.load(f)
for key, enabled in data.get('enabledPlugins', {}).items():
    if enabled:
        print(key.split('@')[0])
")

if [[ -z "$plugins" ]]; then
    warn "有効なプラグインが見つかりませんでした。"
    exit 0
fi

info "以下のプラグインをインストールします:"
echo "$plugins" | while read -r plugin; do
    echo "  - $plugin"
done
echo ""

# 各プラグインをインストール
installed=0
failed=0

while read -r plugin; do
    info "インストール中: $plugin"
    if claude plugin install "$plugin" --scope project 2>/dev/null; then
        ((installed++)) || true
    else
        warn "skip: $plugin (既にインストール済み、または失敗)"
        ((failed++)) || true
    fi
done <<< "$plugins"

echo ""
info "完了: ${installed} 件インストール, ${failed} 件 skip"
