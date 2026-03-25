---
name: commit-pr
description: Git diff を関心別にコミット分割し、PR作成または更新まで行うワークフロー。コミットメッセージ形式、PR説明文のチェックリストを提供。
---

# Git Commit & PR Skill

## Workflow

ベースブランチはデフォルト `main`（ユーザー指定があれば置き換え）

1. **差分確認**: `git diff --stat` / `git status --porcelain`
2. **コミット分割**: type が異なれば分割（feat/fix/test/refactor は別コミット）
3. **コミット実行**: 関心ごとに `git add` → `git commit`
4. **Push & PR**:
   - `git log main..HEAD --oneline` で全コミット確認
   - `git push -u origin <branch>`
   - `gh pr create --base main`

### PR 説明を書く前の必須チェック

- main からの最終状態を説明する（セッション内の作業履歴ではない）
- main に存在しない機能なら「修正」「リファクタ」ではなく「追加」

---

## Commit Message 形式

```
<type>(<scope>): <subject>

<why>
```

**Type**: `feat` / `fix` / `refactor` / `test` / `docs` / `chore`
**Scope**: `api`, `api/{cmd名}`, `order`, `webview`, `admin`, `infra`
**Subject**: 日本語で what を簡潔に
**Why** (推奨): body に変更理由「〜のため」

例:
```
feat(webview): 認証コード画面に戻る確認ダイアログを追加

誤って戻るボタンを押した際のメール再入力を防ぐため
```

---

## PR Description 形式

```markdown
## Summary

[What]: 何を変更したか
[Why]: なぜ必要か

## Test plan

[変更に応じて適切なものを記載]
```

### Test plan の書き方

差分に基づき、具体的・実行可能に:

- **Go**: `go test ./app/usecase/... -run TestName`
- **Node.js**: `npm test path/to/file.test.ts`
- **Storybook**: Story 名と確認内容
- **GraphQL**: Playground で実行する query/mutation
- **手動テスト**: `- [ ]` チェックリスト形式
