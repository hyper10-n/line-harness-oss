## コーディング原則

- 仕様に基づく TDD（Red-Green-Refactor）を原則とする
- テスト設計ではカバレッジツールを活用し、準正常系・異常系を重点的にカバーする
- テストファイルは実装ファイルと同階層に配置する（`__tests__` 等のディレクトリは使用しない）
- マジックナンバーを避け、意味のある名前の定数として定義する
- 命名をセマンティックにし、名前から自明な内容はコメントしない
- コメントには WHY NOT やワークアラウンドの理由を記載する
- git commit message には WHAT だけでなく WHY を含める

## Knowledge

When performing web searches, always retrieve the latest information instead of relying on knowledge cutoff dates.

**DON'T:** Include specific years like "2025" in search queries
**DO:** Use terms like "latest" to get current information

**DON'T:** Perform generic keyword web searches
**DO:** Prefer MCP tools (Context7, DeepWiki) or CLI tools (`go get`, `npm view`) when available

## Library Documentation

Always use Context7 MCP when I need library/API documentation, code generation, setup or configuration steps without me having to explicitly ask.

## Browser Automation

Use `agent-browser` for web automation. Run `agent-browser --help` for all commands.

Core workflow:

1. `agent-browser open <url>` - Navigate to page
2. `agent-browser snapshot -i` - Get interactive elements with refs (@e1, @e2)
3. `agent-browser click @e1` / `fill @e2 "text"` - Interact using refs
4. Re-snapshot after page changes
