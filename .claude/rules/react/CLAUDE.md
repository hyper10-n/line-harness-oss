# React Development Rules

- React v19 以降の API・ベストプラクティスに従う
- Client Component (`"use client"`) は最小限に抑え、Server Component (`"use server"`) を優先する
- `useEffect` の使用は極力避ける
  - Promise の解決には `use()` を使用
  - Server Actions の state には `useActionState()` を使用
  - infinite scroll 等が必要な場合はクエリライブラリを使用
- UI コンポーネントは Presenter/Container パターン等を活用し、テストや Storybook で mock を最小限に抑える
  - テスト対象は hooks に依存しない Stateless なコンポーネントとして定義
