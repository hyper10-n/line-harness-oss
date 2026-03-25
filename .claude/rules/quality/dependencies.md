# Dependencies Rules

## Go (apps/api)

### 許可された依存関係

| カテゴリ | パッケージ | 用途 |
|----------|-----------|------|
| DB | `github.com/lib/pq` | PostgreSQL ドライバ |
| ORM | `github.com/volatiletech/sqlboiler/v4` | 型安全な ORM |
| Auth | `firebase.google.com/go/v4` | Firebase Admin SDK |
| Config | `github.com/joho/godotenv` | 環境変数読み込み |
| UUID | `github.com/google/uuid` | UUID 生成 |
| Mock | `go.uber.org/mock` | テスト用モック生成 |

### 禁止事項

- ❌ Web フレームワーク（Echo, Gin, Chi 等）は使用しない → 標準 `net/http` を使用
- ❌ バリデーションライブラリ（go-playground/validator 等）→ 手動バリデーション or ドメインモデル内で実装
- ❌ ロギングライブラリ（zap, logrus 等）→ 標準 `log/slog` を使用
- ❌ HTTP クライアントライブラリ → 標準 `net/http` を使用

### レイヤー間の依存ルール

```
handler → usecase → domain ← infra
              ↓
           gateway (interface)
```

- `domain` は他のレイヤーに依存しない
- `usecase` は `domain` のみに依存
- `handler` は `usecase` と `domain` に依存
- `infra` は `domain` の interface を実装

---

## Frontend (apps/web)

### 許可された依存関係

| カテゴリ | パッケージ | 用途 |
|----------|-----------|------|
| Framework | `next` (v16+) | App Router |
| UI | `@radix-ui/*` | ヘッドレス UI |
| Styling | `tailwindcss` (v4+), `tailwind-merge`, `clsx`, `class-variance-authority` | スタイリング |
| Auth | `firebase` | クライアント認証 |
| Form | `zod` (v4+) | スキーマバリデーション |
| URL State | `nuqs` | URL クエリパラメータ管理 |
| Env | `@t3-oss/env-nextjs` | 型安全な環境変数 |

### 禁止事項

- ❌ 状態管理ライブラリ（Redux, Zustand, Jotai 等）→ Server Component + URL state を優先
- ❌ フォームライブラリ（react-hook-form 等）→ `useActionState` + `zod` を使用
- ❌ データフェッチライブラリ（SWR, TanStack Query 等）→ Server Component を優先
- ❌ CSS-in-JS（styled-components, emotion 等）→ Tailwind CSS を使用
- ❌ アニメーションライブラリ（framer-motion 等）→ CSS transitions を優先

### 例外

- Infinite scroll 等、クライアント側でのデータ取得が必須の場合は TanStack Query を検討可

---

## 新規依存追加時のチェックリスト

1. [ ] 標準ライブラリで代替できないか確認
2. [ ] 既存の依存で代替できないか確認
3. [ ] メンテナンス状況（最終更新、Issue 数）を確認
4. [ ] バンドルサイズへの影響を確認（Frontend）
5. [ ] セキュリティ脆弱性がないか確認
