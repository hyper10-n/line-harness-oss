import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  appendReceiptWithinLimit,
  buildJukuReceiptText,
  extractScheduleRows,
} from './juku-receipt.js';

const FIELDS_PATH = fileURLToPath(
  new URL('../../../../docs/maginavi-juku-crm-form-fields.json', import.meta.url).href,
);
const REAL_FIELDS = (JSON.parse(readFileSync(FIELDS_PATH, 'utf8')) as { fields: unknown[] })
  .fields;

const CLASS_A1 = 'A1｜月曜12:00〜13:15｜10/5・10/19・11/2・11/16';
const CLASS_B1 = 'B1｜火曜12:00〜13:15｜10/6・10/20・11/10・11/24';
const CLASS_C1 = 'C1｜土曜9:00〜10:15｜10/10・10/24・11/7・11/21';

describe('extractScheduleRows', () => {
  test('実物の RD-13 定義から【10月期の予定】の表を取り出せるべき (契約テスト)', () => {
    // フォーム定義が控えの日程の正典。見出しや表の書き方を変えると控えから
    // 日程が消えるので、ここで固定する
    const rows = extractScheduleRows(REAL_FIELDS);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.map((r) => r.key)).toContain('第1次当選連絡');
    expect(rows.map((r) => r.key)).toContain('受講料');
  });

  test('「〜の予定」見出しがない定義では空を返すべき', () => {
    const fields = [{ type: 'section', description: '【概要】\nキー1：値1\nキー2：値2' }];
    expect(extractScheduleRows(fields)).toEqual([]);
  });

  test('日程が「｜」区切りの一覧表で書かれていても取り出せるべき (前方互換)', () => {
    const fields = [
      {
        type: 'section',
        description: '【1月期の予定】\n第1次応募締切｜11月18日（火）｜23:59\n第1次当選連絡｜11月21日（金）｜予定',
      },
    ];
    expect(extractScheduleRows(fields)).toEqual([
      { key: '第1次応募締切', value: '11月18日（火）｜23:59' },
      { key: '第1次当選連絡', value: '11月21日（金）｜予定' },
    ]);
  });

  test('配列でない・壊れた定義でもクラッシュせず空を返すべき', () => {
    for (const invalid of [undefined, null, 'fields', {}, [{ type: 'section', description: 42 }]]) {
      expect(extractScheduleRows(invalid)).toEqual([]);
    }
  });
});

describe('buildJukuReceiptText', () => {
  const answers = {
    class_choice_1: CLASS_A1,
    class_choice_2: CLASS_B1,
    class_choice_3: CLASS_C1,
  };

  test('希望クラス 3 つと今後の予定を含む控えを作るべき', () => {
    const receipt = buildJukuReceiptText(REAL_FIELDS, answers);
    expect(receipt).toContain('■ご希望クラス');
    expect(receipt).toContain(`第1希望: ${CLASS_A1}`);
    expect(receipt).toContain(`第2希望: ${CLASS_B1}`);
    expect(receipt).toContain(`第3希望: ${CLASS_C1}`);
    expect(receipt).toContain('■今後の予定');
    expect(receipt).toContain('第1次当選連絡');
  });

  test('クラス回答がなければ希望クラスの節を出さないべき', () => {
    const receipt = buildJukuReceiptText(REAL_FIELDS, {});
    expect(receipt).not.toContain('■ご希望クラス');
    expect(receipt).toContain('■今後の予定');
  });

  test('文字列でないクラス回答は控えに載せないべき', () => {
    const receipt = buildJukuReceiptText(REAL_FIELDS, {
      class_choice_1: ['A1'],
      class_choice_2: 42,
      class_choice_3: `  ${CLASS_C1}  `,
    });
    expect(receipt).not.toContain('第1希望');
    expect(receipt).not.toContain('第2希望');
    expect(receipt).toContain(`第3希望: ${CLASS_C1}`);
  });

  test('長大なクラス回答は 100 文字で打ち切るべき (push の文字数上限を壊さない)', () => {
    // juku 登録前の無検証 submit で保存された値が orphan retry で流入するケース
    const receipt = buildJukuReceiptText(REAL_FIELDS, { class_choice_1: 'あ'.repeat(5000) });
    const line = receipt.split('\n').find((l) => l.startsWith('第1希望'));
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThanOrEqual('第1希望: '.length + 100);
  });

  test('控えにできる情報が何もなければ空文字を返すべき', () => {
    expect(buildJukuReceiptText([], {})).toBe('');
  });
});

describe('appendReceiptWithinLimit', () => {
  test('上限内なら本文と控えを空行区切りで連結すべき', () => {
    expect(appendReceiptWithinLimit('本文', '■控え')).toBe('本文\n\n■控え');
  });

  test('控えが空なら本文をそのまま返すべき', () => {
    expect(appendReceiptWithinLimit('本文', '')).toBe('本文');
  });

  test('連結すると 5000 文字を超える場合は控えを諦めて本文だけ返すべき', () => {
    // 控えのせいで受付確認の配信 (retry しても同じ長さで失敗し続ける) を壊さない
    const longContent = 'あ'.repeat(4990);
    expect(appendReceiptWithinLimit(longContent, '■十文字を超える控え')).toBe(longContent);
  });

  test('連結後がちょうど 5000 文字なら控えを残すべき (境界)', () => {
    const content = 'あ'.repeat(4995);
    const receipt = 'い'.repeat(3);
    expect(appendReceiptWithinLimit(content, receipt)).toBe(`${content}\n\n${receipt}`);
  });
});
