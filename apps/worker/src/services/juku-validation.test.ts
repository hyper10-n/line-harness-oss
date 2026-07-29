import { describe, expect, test } from 'vitest';
import {
  MAX_TEXT_LENGTH,
  MAX_TEXTAREA_LENGTH,
  hasSections,
  validateJukuSubmission,
  type JukuFormField,
} from './juku-validation.js';

// RD-13 (docs/maginavi-juku-crm-form-fields.json) の構造を縮約した fixture。
// LIFF を迂回した直接 POST でも同じ検証が成立することが要件なので、検証は
// fields 定義だけを根拠にする
const FIELDS: JukuFormField[] = [
  { type: 'section', name: '_section_1_basic', label: '基本情報', description: '講座概要' },
  { type: 'email', name: 'email', label: 'メールアドレス', required: true },
  { type: 'tel', name: 'phone', label: 'Q4. 電話番号', required: true },
  { type: 'text', name: 'applicant_name', label: 'Q2. お名前', required: true },
  { type: 'textarea', name: 'motivation', label: 'Q17. 応募理由', required: true },
  {
    type: 'radio',
    name: 'webinar_status',
    label: 'Q1. 視聴状況',
    required: true,
    options: ['視聴した', 'まだ視聴していない'],
  },
  {
    type: 'select',
    name: 'child_age',
    label: 'Q9. 年齢',
    required: true,
    options: ['3歳', '4歳', '5歳'],
  },
  {
    type: 'checkbox',
    name: 'expectations_check',
    label: 'Q24. 期待しないことの確認',
    required: true,
    requireAll: true,
    options: ['確認1', '確認2', '確認3'],
  },
  {
    type: 'checkbox',
    name: 'themes',
    label: 'Q21. 整理したいテーマ',
    required: true,
    maxSelect: 3,
    options: ['A', 'B', 'C', 'D'],
  },
  { type: 'text', name: 'themes_note', label: 'Q21 補足', required: false },
];

function validAnswers(): Record<string, unknown> {
  return {
    email: 'parent@example.com',
    phone: '090-1234-5678',
    applicant_name: '高木 花子',
    motivation: '志望校選びの軸を作りたいため',
    webinar_status: '視聴した',
    child_age: '4歳',
    expectations_check: ['確認1', '確認2', '確認3'],
    themes: ['A', 'B'],
  };
}

describe('validateJukuSubmission', () => {
  test('すべての必須項目が妥当なら null を返すべき', () => {
    expect(validateJukuSubmission(FIELDS, validAnswers())).toBeNull();
  });

  test('任意項目が未送信でも通過すべき', () => {
    const data = validAnswers();
    delete data.themes_note;
    expect(validateJukuSubmission(FIELDS, data)).toBeNull();
  });

  test('section フィールドは値を要求せず、キーが来ても未知扱いしないべき', () => {
    const data = { ...validAnswers(), _section_1_basic: '' };
    expect(validateJukuSubmission(FIELDS, data)).toBeNull();
  });

  test('fields 定義にないキーは拒否すべき', () => {
    const data = { ...validAnswers(), friendId: 'friend-999' };
    expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'friendId' });
  });

  describe('必須', () => {
    test('必須テキストが空文字の場合は項目名つきで拒否すべき', () => {
      const data = { ...validAnswers(), applicant_name: '   ' };
      const error = validateJukuSubmission(FIELDS, data);
      expect(error?.field).toBe('applicant_name');
      expect(error?.message).toContain('Q2. お名前');
    });

    test('必須ラジオが未送信の場合は拒否すべき', () => {
      const data = validAnswers();
      delete data.webinar_status;
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'webinar_status' });
    });

    test('必須チェックボックスが空配列の場合は拒否すべき', () => {
      const data = { ...validAnswers(), themes: [] };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'themes' });
    });
  });

  describe('requireAll', () => {
    test('全選択肢に満たない場合は拒否すべき', () => {
      const data = { ...validAnswers(), expectations_check: ['確認1', '確認2'] };
      const error = validateJukuSubmission(FIELDS, data);
      expect(error?.field).toBe('expectations_check');
      expect(error?.message).toContain('すべての項目');
    });

    test('全選択肢がそろっていれば通過すべき', () => {
      expect(validateJukuSubmission(FIELDS, validAnswers())).toBeNull();
    });
  });

  describe('maxSelect', () => {
    test('上限ちょうどは通過すべき', () => {
      const data = { ...validAnswers(), themes: ['A', 'B', 'C'] };
      expect(validateJukuSubmission(FIELDS, data)).toBeNull();
    });

    test('上限を 1 つ超えたら拒否すべき', () => {
      const data = { ...validAnswers(), themes: ['A', 'B', 'C', 'D'] };
      const error = validateJukuSubmission(FIELDS, data);
      expect(error?.field).toBe('themes');
      expect(error?.message).toContain('最大 3');
    });
  });

  describe('選択肢外の値', () => {
    test('ラジオの定義外の値は拒否すべき', () => {
      const data = { ...validAnswers(), webinar_status: '視聴していない(自作)' };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'webinar_status' });
    });

    test('セレクトの定義外の値は拒否すべき', () => {
      const data = { ...validAnswers(), child_age: '6歳' };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'child_age' });
    });

    test('チェックボックスに定義外の値が混ざる場合は拒否すべき', () => {
      const data = { ...validAnswers(), themes: ['A', 'Z'] };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'themes' });
    });
  });

  describe('型不正', () => {
    test('チェックボックスに文字列が来た場合は拒否すべき', () => {
      const data = { ...validAnswers(), themes: 'A' };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'themes' });
    });

    test('テキストに配列が来た場合は拒否すべき', () => {
      const data = { ...validAnswers(), applicant_name: ['高木'] };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'applicant_name' });
    });

    test('チェックボックスの要素が文字列でない場合は拒否すべき', () => {
      const data = { ...validAnswers(), themes: [1, 2] };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'themes' });
    });
  });

  describe('形式検証', () => {
    test('@ のないメールアドレスは拒否すべき', () => {
      const data = { ...validAnswers(), email: 'parent.example.com' };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'email' });
    });

    test('数字を含まない電話番号は拒否すべき', () => {
      const data = { ...validAnswers(), phone: 'でんわ' };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'phone' });
    });

    test('ハイフンなしの携帯番号は通過すべき', () => {
      const data = { ...validAnswers(), phone: '09012345678' };
      expect(validateJukuSubmission(FIELDS, data)).toBeNull();
    });
  });

  describe('最大長', () => {
    test('text が上限ちょうどなら通過し、1 文字超で拒否すべき', () => {
      const ok = { ...validAnswers(), applicant_name: 'あ'.repeat(MAX_TEXT_LENGTH) };
      expect(validateJukuSubmission(FIELDS, ok)).toBeNull();

      const ng = { ...validAnswers(), applicant_name: 'あ'.repeat(MAX_TEXT_LENGTH + 1) };
      expect(validateJukuSubmission(FIELDS, ng)).toMatchObject({ field: 'applicant_name' });
    });

    test('textarea が上限を超えたら拒否すべき', () => {
      const data = { ...validAnswers(), motivation: 'あ'.repeat(MAX_TEXTAREA_LENGTH + 1) };
      expect(validateJukuSubmission(FIELDS, data)).toMatchObject({ field: 'motivation' });
    });
  });
});

describe('hasSections', () => {
  test('section を含む fields では true を返すべき', () => {
    expect(hasSections(FIELDS)).toBe(true);
  });

  test('section を含まない既存フォームの fields では false を返すべき', () => {
    expect(hasSections([{ type: 'text', name: 'q1', label: 'Q1' }])).toBe(false);
  });
});
