---
name: create-issue
description: GitHub Issue を作成するスキル。Issue を作りたい、チケットを切りたい、タスクを起票したい、といった依頼時に使う。アサインは自動で hyper10-n に設定される。
---

# Create Issue Skill

GitHub Issue を作成する。

## Workflow

### 1. ユーザーからの情報収集

以下を確認する（不足があれば質問する）:

- **タイトル**: Issue のタイトル
- **本文**: 背景・目的・やることの概要（ユーザーの説明をもとに構成する）
- **優先度**: `high` / `medium` / `low`（指定がなければ省略）
- **ラベル**: 任意（優先度以外のラベル。指定がなければ省略）

### 2. Issue 作成

```bash
gh issue create \
  --repo MagicAlPass/magicalpass \
  --title "<title>" \
  --body "<body>" \
  --assignee hyper10-n \
  --label "priority: <priority>"
```

- `--repo` はデフォルトで `MagicAlPass/magicalpass`。ユーザーが別リポを指定した場合はそちらを使う。
- `--assignee` は常に `hyper10-n` を設定する。
- 優先度が指定された場合は `--label "priority: high"` 等を付与する。
- 優先度以外のラベルが指定された場合も `--label` で追加する。

### 優先度ラベル一覧

| 指定値 | ラベル名 |
|--------|----------|
| `high` | `priority: high` |
| `medium` | `priority: medium` |
| `low` | `priority: low` |

### 3. 複数 Issue の一括作成

ユーザーがリスト形式で複数の Issue を依頼した場合は、1 件ずつ `gh issue create` を実行し、作成された Issue の URL をまとめて報告する。

## 本文のフォーマット

```markdown
## Background

<背景・目的>

## Tasks

- [ ] <やること1>
- [ ] <やること2>
```

ユーザーの説明が簡潔な場合は Background を省略し、Tasks のみでもよい。

## 完了報告

作成した Issue の URL を表示する。
