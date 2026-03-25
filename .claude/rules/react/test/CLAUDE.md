# React Testing Rules

## Testing Library

- UI の仕様（多言語対応等）に依存しないよう `data-testid` を使用する
  - `getByText`, `findByText` は避け、`getByTestId`, `queryByTestId` を使用
- アサーションは `toHaveTextContent` より `toBeInTheDocument` を優先
  - `toHaveAttribute` が使える場合はそちらを優先
- 状態を更新する操作は `act()` でラップする
  - `vi.advanceTimersByTime` を使用するとき
  - `renderHook` で取得した `result.current` の関数を呼び出すとき
  - `@testing-library/user-event` の操作（`click`, `type` 等）は内部で `act()` が呼ばれるため不要
- `waitFor` 内で DOM 属性の変化を確認する場合は、要素を再取得する
