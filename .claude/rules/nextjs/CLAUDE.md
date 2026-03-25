# Next.js App Router Development Rules

- Next.js v16 以降の API・ベストプラクティスに従う
- コンポーネントやロジックは、共通化が不要であれば関連する page ディレクトリにコロケーションする
- Cache Component (`"use cache"`)、Data Cache (`fetch` w/cache, revalidate) は使用しない
- Route Handlers は極力避け、Server Actions/Functions を優先する
- サーバー専用モジュールには `import 'server-only'` を付与する
- 環境変数は `process.env` を避け、`@t3-oss/env-nextjs` + `zod` で type-safe かつ SSOT に管理する
