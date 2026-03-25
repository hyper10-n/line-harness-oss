# Go Development Rules

## Clean Architecture

### Repository

- 責務：永続化層（DB、外部 API）へのアクセスを抽象化
- エラーは変換・ラップせずそのまま返す
- ビジネスロジック、デフォルト値、フォールバック処理を含めない
- データ変換・集約は呼び出し元または DataMapper で行う
- トランザクション管理は UseCase 層で行う
- ファイル構成：リソースと 1:1（`repository/{resource}.go`）

## コーディング規約

### コメント

- WHAT のコメントは書かない（❌ `// レスポンス` `// ユーザー取得`）
- WHY NOT や複雑なロジックの意図を説明する
- コメントが必要になったら、まず命名の改善を検討する

### 標準ライブラリ優先

- go.mod の Go バージョンで利用可能な標準ライブラリを優先
- `slices`, `maps` 等が使える場合、カスタムヘルパーを作らない

### エラーハンドリング

- エラーは必ずハンドリングする（`_ = ...` で無視しない）
- エラーラッピングには `fmt.Errorf("...: %w", err)` を使用
- センチネルエラーは `errors.Is()`, `errors.As()` で比較

### 補償トランザクション（Saga パターン）

外部サービスの連続操作では、途中失敗時のロールバック処理を実装する。

```go
token, err := r.client.CreateToken(ctx, user.UID)
if err != nil {
    if rollbackErr := r.client.DeleteUser(ctx, user.UID); rollbackErr != nil {
        return nil, errors.Join(err, fmt.Errorf("rollback failed: %w", rollbackErr))
    }
    return nil, err
}
```
