---
name: gh-pr-review-resolver
description: GitHub PRのレビューコメントを1件ずつ確認・修正・返信して解決するスキル。「PRのレビューを修正して」等の依頼時に使用。
---

# GitHub PR Review Resolver

## Workflow

### 1. PR特定

```sh
gh pr view --json number -q '.number'
```

### 2. コメント取得

**Inline comments**:
```sh
gh api /repos/{OWNER}/{REPO}/pulls/{PR}/comments --paginate \
  | jq '.[] | select(.user.login=="coderabbitai[bot]") | {id, path, line, body}'
```

**Review 本文** (nitpick は `🧹 Nitpick comments` セクション内):
```sh
gh api /repos/{OWNER}/{REPO}/pulls/{PR}/reviews \
  | jq '.[] | select(.user.login=="coderabbitai[bot]") | {id, body}'
```

### 3. 各コメント処理

- **妥当な指摘**: 修正 → 1コメント = 1コミット
- **妥当でない**: ユーザーに説明してスキップ確認

### 4. Push → 返信

**⚠️ 必ず push 完了後に返信（push 前に commit hash を返信しない）**

```sh
git push

# Inline comment への返信
gh api --method POST /repos/{OWNER}/{REPO}/pulls/{PR}/comments/{ID}/replies \
  -f body='修正しました！ {COMMIT_HASH}'

# Review 本文の nitpicks は PR コメントでまとめて報告
gh pr comment {PR} --body '## Nitpick 対応報告
- [ファイル名] 指摘内容 → {COMMIT_HASH}'
```

---

## ルール

- Co-Authored-By は付けない
- `gh api` コマンド（コメント取得・返信）はユーザー確認不要で実行可
- **スコープ外判断は勝手にせず、必ずユーザー確認**
