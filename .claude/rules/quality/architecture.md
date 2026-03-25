# Architecture Rules

## Go API - Clean Architecture

### ディレクトリ構造

```
apps/api/internal/
├── domain/           # ドメイン層（最内層）
│   ├── model/        # エンティティ・値オブジェクト
│   ├── repository/   # リポジトリインターフェース
│   ├── gateway/      # 外部サービスインターフェース
│   └── service/      # ドメインサービス
├── usecase/          # ユースケース層
│   ├── auth/         # 認証関連
│   ├── patient/      # 患者関連
│   └── staff/        # スタッフ関連
├── handler/          # プレゼンテーション層
│   ├── middleware/   # HTTP ミドルウェア
│   └── response/     # レスポンスヘルパー
├── infra/            # インフラ層（最外層）
│   ├── postgres/     # DB 実装
│   └── firebase/     # Firebase 実装
└── mocks/            # テスト用モック
    ├── repository/
    └── gateway/
```

### レイヤー責務

| レイヤー | 責務 | 禁止事項 |
|----------|------|----------|
| `domain/model` | ビジネスルールの表現、バリデーション | 外部依存、I/O |
| `domain/repository` | 永続化の抽象化（interface 定義） | 実装の詳細 |
| `domain/gateway` | 外部サービスの抽象化（interface 定義） | 実装の詳細 |
| `usecase` | ビジネスロジックの実行、トランザクション管理 | HTTP 依存、直接的な DB アクセス |
| `handler` | HTTP リクエスト/レスポンス処理 | ビジネスロジック |
| `infra` | interface の実装、外部サービスとの通信 | ビジネスロジック、デフォルト値設定 |

### 命名規則

| 種類 | 規則 | 例 |
|------|------|-----|
| Repository interface | `{Resource}Repository` | `UserRepository` |
| Gateway interface | `{Service}Gateway` | `AuthGateway` |
| UseCase struct | `{Action}{Resource}UseCase` | `RegisterPatientUseCase` |
| Handler struct | `{Resource}Handler` | `PatientHandler` |
| Infra 実装 | `{resource}Repo`, `{service}Gateway` | `userRepo`, `authGateway` |

### エラー定義

- UseCase 層で `errors.go` にセンチネルエラーを定義
- Infra 層ではエラーをラップせずそのまま返す
- Handler 層で UseCase エラーを HTTP ステータスにマッピング

---

## Frontend - Next.js App Router

### ディレクトリ構造

```
apps/web/src/
├── app/                    # App Router
│   ├── patient/            # 患者向けページ
│   │   └── {feature}/
│   │       ├── _components/  # ページ固有コンポーネント
│   │       │   └── {name}/
│   │       │       ├── index.tsx      # エクスポート
│   │       │       ├── presenter.tsx  # Stateless UI
│   │       │       ├── container.tsx  # State 管理
│   │       │       ├── hooks.ts       # カスタムフック
│   │       │       ├── actions.ts     # Server Actions
│   │       │       └── schema.ts      # Zod スキーマ
│   │       └── page.tsx
│   └── staff/              # スタッフ向けページ
├── components/             # 共通コンポーネント
│   ├── ui/                 # shadcn/ui ベース
│   └── common/             # プロジェクト共通
└── lib/                    # ユーティリティ
    ├── api/                # API クライアント
    └── firebase/           # Firebase 設定
```

### コンポーネントパターン

#### Presenter/Container パターン

```
{component}/
├── index.tsx       # 公開インターフェース
├── presenter.tsx   # 純粋な UI（props のみ依存）
├── container.tsx   # State・副作用の管理
├── hooks.ts        # カスタムフック
├── actions.ts      # Server Actions
└── schema.ts       # バリデーションスキーマ
```

| ファイル | 責務 | テスト対象 |
|----------|------|-----------|
| `presenter.tsx` | 純粋な UI 描画 | ✅ Storybook + Unit |
| `container.tsx` | State 管理、hooks 呼び出し | - |
| `hooks.ts` | カスタムフック | ✅ Unit |
| `actions.ts` | Server Actions | ✅ Integration |
| `schema.ts` | Zod スキーマ | ✅ Unit |

### Server Component vs Client Component

| 判断基準 | Server Component | Client Component |
|----------|-----------------|------------------|
| データフェッチ | ✅ | - |
| 静的コンテンツ | ✅ | - |
| SEO 重要 | ✅ | - |
| インタラクション | - | ✅ |
| ブラウザ API | - | ✅ |
| フォーム送信 | ✅ (Server Actions) | - |

### 禁止パターン

- ❌ `_components/` 外でのページ固有コンポーネント定義
- ❌ `useEffect` での API 呼び出し（Server Component を優先）
- ❌ グローバル状態管理（URL state or props drilling を優先）
- ❌ `page.tsx` 内での複雑なロジック

---

## レビューチェックリスト

### Go API

- [ ] レイヤー間の依存関係が正しいか
- [ ] Repository/Gateway は interface のみを定義しているか
- [ ] UseCase にビジネスロジックが集約されているか
- [ ] Infra 層でビジネスロジックを実装していないか
- [ ] エラーは適切な層で定義・ハンドリングされているか

### Frontend

- [ ] Server Component で実装可能なものを Client Component にしていないか
- [ ] Presenter は純粋な props のみに依存しているか
- [ ] `_components/` 配下にコロケーションされているか
- [ ] `useEffect` を不必要に使用していないか
- [ ] URL state で管理可能なものをグローバル状態にしていないか
