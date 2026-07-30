import { describe, expect, test } from 'vitest';
import { DRAFT_SAVED_AT_KEY, buildDraftClearBody, readDraftAnswers } from './form-draft.js';

describe('readDraftAnswers', () => {
  test('保存済みの回答を復元し、再開の案内を出すべき', () => {
    const result = readDraftAnswers({
      motivation: '志望校選びの軸を作りたい',
      applicant_name: '高木 花子',
      [DRAFT_SAVED_AT_KEY]: 1_700_000_000_000,
    });

    expect(result.answers).toEqual({
      motivation: '志望校選びの軸を作りたい',
      applicant_name: '高木 花子',
    });
    expect(result.resumed).toBe(true);
  });

  test('保存順の刻印を回答に混ぜないべき (送信時に未知キーで弾かれるため)', () => {
    const result = readDraftAnswers({ email: 'parent@example.com', [DRAFT_SAVED_AT_KEY]: 1 });
    expect(Object.keys(result.answers)).not.toContain(DRAFT_SAVED_AT_KEY);
  });

  test('刻印しか持たない draft では復元も再開の案内もしないべき', () => {
    // 行は在るが回答は 1 件も持たない状態。空の回答で「前回の続き」を開かせない
    const result = readDraftAnswers({ [DRAFT_SAVED_AT_KEY]: 1_700_000_300_000 });

    expect(result.answers).toEqual({});
    expect(result.resumed).toBe(false);
  });

  test('刻印を持たない旧ドラフトもそのまま復元すべき', () => {
    const result = readDraftAnswers({ motivation: '刻印なしの保存' });
    expect(result.answers).toEqual({ motivation: '刻印なしの保存' });
    expect(result.resumed).toBe(true);
  });

  test('ドラフトが空・未定義・想定外の形でも空で返すべき', () => {
    for (const input of [undefined, null, {}, [], 'draft', 42]) {
      expect(readDraftAnswers(input)).toEqual({ answers: {}, resumed: false });
    }
  });
});

describe('buildDraftClearBody', () => {
  test('回答を持たず刻印だけの本文を作るべき', () => {
    expect(buildDraftClearBody(1_700_000_000_000)).toEqual({
      data: { [DRAFT_SAVED_AT_KEY]: 1_700_000_000_000 },
      sectionIndex: 0,
    });
  });

  test('この本文で上書きされたドラフトは復元も再開の案内もしないべき', () => {
    // 送信成立時のクリア PUT。本人確認が取れないまま応募が成立して draft が
    // 残る経路でも、これで上書きできれば再訪時に空の回答を開かせない
    const body = buildDraftClearBody(Date.now());

    expect(readDraftAnswers(body.data)).toEqual({ answers: {}, resumed: false });
  });

  test('刻印は保存順の判定に使えるよう数値であるべき', () => {
    // 文字列だとサーバー側の型ガードに落ちて「刻印なし」扱いになる
    expect(typeof buildDraftClearBody(1_700_000_000_000).data[DRAFT_SAVED_AT_KEY]).toBe('number');
  });
});
