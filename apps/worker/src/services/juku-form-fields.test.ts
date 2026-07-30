import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  validateJukuField,
  validateJukuSubmission,
  type JukuFormField,
} from './juku-validation.js';

/**
 * 本番に投入する fields 定義 (RD-13) そのものを読み、バリデータとの乖離を CI で
 * 止める契約テスト。juku-validation.test.ts が縮約 fixture で検証規則そのものを
 * 確かめるのに対し、ここは「実物の JSON がその規則を満たすか」だけを見る。
 * typecheck / build はこの JSON を一切読まないので、ここが唯一の防波堤になる
 */
// worker の型は Workers 環境なので、node の fs に URL をそのまま渡すと型が合わない
const FIELDS_PATH = fileURLToPath(
  new URL('../../../../docs/maginavi-juku-crm-form-fields.json', import.meta.url).href,
);

const doc = JSON.parse(readFileSync(FIELDS_PATH, 'utf8')) as { fields: JukuFormField[] };
const FIELDS = doc.fields;

/** 応募フォームのエントリ数 (セクション 7 + 設問 48)。増減は Google フォームとの差分反映時だけ起きる */
const EXPECTED_ENTRY_COUNT = 55;

/** 希望クラスは相互に異なる必要がある (D1) ので、順に別の選択肢を割り当てる */
const CLASS_CHOICE_FIELDS = ['class_choice_1', 'class_choice_2', 'class_choice_3'];

/** 全設問を型・選択肢に沿った妥当な値で埋める */
function validAnswers(): Record<string, unknown> {
  const answers: Record<string, unknown> = {};

  for (const field of FIELDS) {
    if (field.type === 'section') continue;
    const options = field.options ?? [];
    const classChoiceIndex = CLASS_CHOICE_FIELDS.indexOf(field.name);

    if (field.type === 'checkbox') {
      if (field.requireAll) answers[field.name] = [...options];
      else if (field.required) answers[field.name] = [options[0]];
      else answers[field.name] = [];
    } else if (classChoiceIndex >= 0) {
      answers[field.name] = options[classChoiceIndex];
    } else if (field.type === 'select' || field.type === 'radio') {
      answers[field.name] = options[0];
    } else if (field.type === 'email') {
      answers[field.name] = 'parent@example.com';
    } else if (field.type === 'tel') {
      // 案内文どおりのハイフンなし表記を代表値にする (案内と検証規則の乖離を CI で止める)
      answers[field.name] = '09012345678';
    } else {
      answers[field.name] = field.required ? 'テスト回答' : '';
    }
  }

  return answers;
}

describe('応募フォームの fields 定義 (RD-13)', () => {
  test(`エントリ数が ${EXPECTED_ENTRY_COUNT} 件であるべき`, () => {
    expect(FIELDS).toHaveLength(EXPECTED_ENTRY_COUNT);
  });

  test('name が重複していないべき', () => {
    const names = FIELDS.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test('全項目を妥当な値で埋めた回答は検証を通過すべき', () => {
    expect(validateJukuSubmission(FIELDS, validAnswers())).toBeNull();
  });

  test('診断確認 (Q1-3) は一括同意型で、4 項目は説明文に載っているべき', () => {
    const field = FIELDS.find((f) => f.name === 'diagnosis_consent');
    expect(field).toBeDefined();

    const options = field!.options ?? [];
    expect(options).toEqual(['上記すべてを確認し、同意します']);
    expect(field!.requireAll).toBeUndefined();
    expect(field!.required).toBe(true);
    // 確認事項は選択肢から説明文の箇条書きへ移した (文言は保持する)
    const description = field!.description ?? '';
    expect(description.split('\n').filter((l) => l.startsWith('・'))).toHaveLength(4);
    expect(description).toContain('候補5校の校名や詳細レポートは表示されない');

    expect(validateJukuField(field!, [])).toMatchObject({ field: 'diagnosis_consent' });
    expect(validateJukuField(field!, options)).toBeNull();
  });

  test('期待しないことの確認 (Q24) は 4 項目であるべき', () => {
    const field = FIELDS.find((f) => f.name === 'expectations_check');
    expect(field!.options).toHaveLength(4);
    // 合格保証は免責事項に集約したので、ここには残っていない
    expect(field!.options?.some((o) => o.includes('合格保証'))).toBe(false);
  });

  test('お子さまの学年・年齢 (Q8) は 6歳まで選べるべき', () => {
    const field = FIELDS.find((f) => f.name === 'child_age');
    expect(field!.options).toEqual(['2歳以下', '3歳', '4歳', '5歳', '6歳']);
  });

  test('電話番号 (Q4) は案内どおりのハイフンなし表記を受けるべき', () => {
    const phone = FIELDS.find((f) => f.name === 'phone');
    expect(phone!.description).toContain('ハイフンなし');
    expect(validateJukuField(phone!, '09012345678')).toBeNull();
  });

  test('「入金」表記が残っていないべき (お支払いに統一)', () => {
    expect(JSON.stringify(doc)).not.toContain('入金');
  });

  test('選択肢は「します」形に統一されているべき', () => {
    // 説明文の「同意いただけますか」等は対象外。選択肢の語尾だけを見る
    const offenders = FIELDS.flatMap((field) =>
      (field.options ?? [])
        .filter((option) => option.includes('同意する') || option.includes('同意しない'))
        .map((option) => `${field.name}: ${option}`),
    );
    expect(offenders).toEqual([]);
  });

  test('希望クラスが重複する回答は拒否すべき (D1)', () => {
    const answers = validAnswers();
    const first = answers.class_choice_1;
    expect(validateJukuSubmission(FIELDS, { ...answers, class_choice_2: first })).toMatchObject({
      field: 'class_choice_2',
    });
  });

  test('同業に該当する申告で内容が空なら拒否すべき (D2)', () => {
    const industry = FIELDS.find((f) => f.name === 'industry_check');
    const answers = validAnswers();
    // 先頭 (関わっていません) 以外を選ぶと industry_detail が必須になる
    expect(
      validateJukuSubmission(FIELDS, { ...answers, industry_check: industry!.options![2] }),
    ).toMatchObject({ field: 'industry_detail' });
    expect(
      validateJukuSubmission(FIELDS, {
        ...answers,
        industry_check: industry!.options![2],
        industry_detail: '幼児教室を運営しています',
      }),
    ).toBeNull();
  });
});
