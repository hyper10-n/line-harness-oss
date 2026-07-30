/**
 * ドラフト (離脱 → 再開) の読み書きのうち、DOM に依らない部分。
 * ここに置いた分は node のテストからそのまま検証できる。
 */

/**
 * 保存順の刻印のキー。回答と同じ JSON に同居させるので、設問名 (snake_case) と
 * 衝突しない camelCase を使う。サーバー側の単調ガード
 * (packages/db/src/juku-drafts.ts) が同じキーを見る
 */
export const DRAFT_SAVED_AT_KEY = 'clientSavedAt';

export interface DraftRestore {
  /** 復元する回答。刻印は取り除いてある */
  answers: Record<string, unknown>;
  /** 復元した回答があるか (再開の案内を出すかの判定) */
  resumed: boolean;
}

/**
 * サーバーから受け取ったドラフトを、復元に使える形にする。
 *
 * 刻印は回答ではないので必ず取り除く — 混ざったまま送信すると「不明な項目が
 * 含まれています」で弾かれる。刻印しか持たないドラフトを受け取った場合も、
 * ここを通せば回答 0 件になり、復元も再開の案内も起きない
 */
export function readDraftAnswers(data: unknown): DraftRestore {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { answers: {}, resumed: false };
  }
  const { [DRAFT_SAVED_AT_KEY]: _savedAt, ...answers } = data as Record<string, unknown>;
  return { answers, resumed: Object.keys(answers).length > 0 };
}

export interface DraftClearBody {
  data: Record<string, unknown>;
  sectionIndex: number;
}

/**
 * 送信成立時に送る「クリア PUT」の本文。回答を 1 件も持たない draft で上書きする。
 *
 * 通常の経路ではサーバーが draft を削除済みで、この PUT は応募済みガードに
 * 棄却されるだけ。効くのは本人確認が取れないまま応募が成立した経路で、
 * そこでは削除もガードも line_user_id が一致せず素通りしてしまう。上書きが
 * 通れば再訪時に readDraftAnswers が回答 0 件と読み、復元も再開の案内も起きない。
 *
 * 刻印を入れるのは、同じ端末で飛んでいる保存との順序を単調ガードに委ねるため。
 * sectionIndex を 0 にするのは、万一この行が残っても先頭から開くようにするため
 */
export function buildDraftClearBody(now: number): DraftClearBody {
  return { data: { [DRAFT_SAVED_AT_KEY]: now }, sectionIndex: 0 };
}
