import { DRAFT_SAVED_AT_KEY as SERVER_DRAFT_SAVED_AT_KEY } from '@line-crm/db';
import { describe, expect, test } from 'vitest';
import { DRAFT_SAVED_AT_KEY as CLIENT_DRAFT_SAVED_AT_KEY } from '../client/form-draft.js';

/**
 * クライアント (form-draft.ts) とサーバー (@line-crm/db juku-drafts.ts) は
 * 保存順の刻印キーをそれぞれ定義している (クライアントバンドルに db パッケージを
 * 入れない・client tsconfig の型空間を分離したままにするための意図的な二重定義)。
 * 片方だけ変えると単調ガードが常に「刻印なし」となり後着上書きを防げなくなるため、
 * 一致をここで固定する。client 側の tsconfig からは db を import できないので、
 * このテストはサーバー側に置いている
 */
describe('draft 刻印キーの契約', () => {
  test('クライアントとサーバーで同じキー名であるべき', () => {
    expect(CLIENT_DRAFT_SAVED_AT_KEY).toBe(SERVER_DRAFT_SAVED_AT_KEY);
  });
});
