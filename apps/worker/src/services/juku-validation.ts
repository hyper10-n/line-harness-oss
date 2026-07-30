/**
 * 応募フォームのサーバー側検証 (spec §7.1.3)。
 *
 * LIFF を迂回した直接 POST でも同じ検証が成立することが要件なので、クライアントの
 * 検証とは独立に fields 定義だけを根拠に判定する。検証の範囲:
 *   必須 / requireAll / maxSelect / 選択肢外の値 / 型不正 / 未知キー /
 *   email・tel の形式 / text・textarea の最大長
 */

/** text 系の最大長 (spec §7.1.3 の目安値) */
export const MAX_TEXT_LENGTH = 200;
export const MAX_TEXTAREA_LENGTH = 4000;

/** 選択式の型。値が配列で来るのは checkbox だけ */
const MULTI_SELECT_TYPES = new Set(['checkbox']);
const SINGLE_SELECT_TYPES = new Set(['select', 'radio']);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** 国内・国際表記の電話番号 (数字・ハイフン・括弧・空白・先頭 +) */
const TEL_PATTERN = /^\+?[0-9][0-9\-() ]{7,19}$/;
const NUMBER_PATTERN = /^-?\d+(\.\d+)?$/;

export interface JukuFormField {
  name: string;
  label?: string;
  type: string;
  required?: boolean;
  options?: string[];
  description?: string;
  /** checkbox: 必須時に全選択肢のチェックを要求する */
  requireAll?: boolean;
  /** checkbox: 選択数の上限 */
  maxSelect?: number;
  placeholder?: string;
  columns?: number;
}

export interface JukuValidationError {
  /** 該当フィールドの name。未知キーなど特定できない場合は null */
  field: string | null;
  message: string;
}

/** 希望クラスの設問。3 つとも別のクラスでなければ配席できない */
const CLASS_CHOICE_LABELS: Record<string, string> = {
  class_choice_1: '第1希望',
  class_choice_2: '第2希望',
  class_choice_3: '第3希望',
};

/** 同業・教育事業関係者の申告と、その内容 */
const INDUSTRY_CHECK_FIELD = 'industry_check';
const INDUSTRY_DETAIL_FIELD = 'industry_detail';

function labelOf(field: JukuFormField): string {
  return field.label?.trim() || field.name;
}

/**
 * fields 定義に照らして回答を検証する。問題なければ null を返す。
 * section フィールドは見出しなので値を持たない (キーが来ても無視する)。
 */
export function validateJukuSubmission(
  fields: JukuFormField[],
  data: Record<string, unknown>,
): JukuValidationError | null {
  const known = new Set(fields.map((f) => f.name));

  for (const key of Object.keys(data)) {
    if (!known.has(key)) {
      return { field: key, message: `不明な項目が含まれています: ${key}` };
    }
  }

  for (const field of fields) {
    if (field.type === 'section') continue;
    const error = validateJukuField(field, data[field.name]);
    if (error) return error;
  }

  return validateJukuCrossFields(fields, data);
}

/**
 * 設問をまたいだ検証。単一フィールドの規則では表せない条件だけを見る。
 *
 * fields に対象の設問が揃っていなければ素通しする — クライアントは表示中の
 * セクションの fields だけを渡すので、まだ答えていない先のセクションの条件で
 * 止めない。サーバーは全 fields を渡すので、迂回した直接 POST では必ず効く。
 */
export function validateJukuCrossFields(
  fields: JukuFormField[],
  data: Record<string, unknown>,
): JukuValidationError | null {
  const present = new Set(fields.map((f) => f.name));

  const picked: Array<{ name: string; value: string }> = [];
  for (const name of Object.keys(CLASS_CHOICE_LABELS)) {
    if (!present.has(name)) continue;
    const value = data[name];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const duplicate = picked.find((p) => p.value === value);
    if (duplicate) {
      return {
        field: name,
        message:
          `${CLASS_CHOICE_LABELS[duplicate.name]}と${CLASS_CHOICE_LABELS[name]}が同じクラスです。` +
          '第1希望〜第3希望は、それぞれ異なるクラスを選択してください',
      };
    }
    picked.push({ name, value });
  }

  if (present.has(INDUSTRY_CHECK_FIELD) && present.has(INDUSTRY_DETAIL_FIELD)) {
    // 先頭の選択肢が「関わっていません」。それ以外を選んだら内容の記入を求める。
    // 基準の選択肢が取れないフォーム定義では判定せず素通しする (誤って全員に
    // 詳細記入を強制しないため。選択肢の妥当性は単一フィールド検証が見る)
    const notInvolved = fields.find((f) => f.name === INDUSTRY_CHECK_FIELD)?.options?.[0];
    const selected = data[INDUSTRY_CHECK_FIELD];
    const detail = data[INDUSTRY_DETAIL_FIELD];
    const applies =
      typeof notInvolved === 'string' &&
      typeof selected === 'string' &&
      selected.trim() !== '' &&
      selected !== notInvolved;
    if (applies && (typeof detail !== 'string' || detail.trim() === '')) {
      return {
        field: INDUSTRY_DETAIL_FIELD,
        message: '同業・教育事業関係者に該当する場合は、関わっている内容をご記入ください',
      };
    }
  }

  return null;
}

/**
 * 単一フィールドの検証。LIFF クライアントのセクション通過時検証も同じ関数を
 * 呼ぶので、画面とサーバーで規則がずれない (このモジュールは DOM も D1 も
 * 参照しない純粋関数のみ)。
 */
export function validateJukuField(
  field: JukuFormField,
  value: unknown,
): JukuValidationError | null {
  const label = labelOf(field);
  const options = field.options ?? [];

  if (MULTI_SELECT_TYPES.has(field.type)) {
    if (value === undefined || value === null) {
      return field.required ? { field: field.name, message: `${label} は必須項目です` } : null;
    }
    if (!Array.isArray(value)) {
      return { field: field.name, message: `${label} の形式が不正です` };
    }
    for (const item of value) {
      if (typeof item !== 'string' || !options.includes(item)) {
        return { field: field.name, message: `${label} に選択できない値が含まれています` };
      }
    }
    if (field.required && value.length === 0) {
      return { field: field.name, message: `${label} は必須項目です` };
    }
    if (field.requireAll && (field.required || value.length > 0)) {
      const missing = options.filter((o) => !value.includes(o));
      if (missing.length > 0) {
        return { field: field.name, message: `${label} はすべての項目にチェックが必要です` };
      }
    }
    if (field.maxSelect !== undefined && value.length > field.maxSelect) {
      return {
        field: field.name,
        message: `${label} は最大 ${field.maxSelect} つまで選択できます`,
      };
    }
    return null;
  }

  if (value === undefined || value === null) {
    return field.required ? { field: field.name, message: `${label} は必須項目です` } : null;
  }

  // number は input.value 由来の文字列で届くが、JSON で数値が来ても受ける。
  // NaN / Infinity は JSON では出ないが、経路次第で現れるので明示的に弾く
  if (field.type === 'number' && typeof value === 'number') {
    return Number.isFinite(value)
      ? null
      : { field: field.name, message: `${label} は数値で入力してください` };
  }

  if (typeof value !== 'string') {
    return { field: field.name, message: `${label} の形式が不正です` };
  }

  const trimmed = value.trim();
  if (trimmed === '') {
    return field.required ? { field: field.name, message: `${label} は必須項目です` } : null;
  }

  if (SINGLE_SELECT_TYPES.has(field.type)) {
    if (!options.includes(value)) {
      return { field: field.name, message: `${label} に選択できない値が指定されています` };
    }
    return null;
  }

  switch (field.type) {
    case 'email':
      if (!EMAIL_PATTERN.test(trimmed)) {
        return { field: field.name, message: `${label} の形式が正しくありません` };
      }
      break;
    case 'tel':
      if (!TEL_PATTERN.test(trimmed)) {
        return { field: field.name, message: `${label} の形式が正しくありません` };
      }
      break;
    case 'number':
      if (!NUMBER_PATTERN.test(trimmed) || !Number.isFinite(Number(trimmed))) {
        return { field: field.name, message: `${label} は数値で入力してください` };
      }
      break;
    case 'textarea':
      if (value.length > MAX_TEXTAREA_LENGTH) {
        return {
          field: field.name,
          message: `${label} は ${MAX_TEXTAREA_LENGTH} 文字以内で入力してください`,
        };
      }
      break;
    default:
      if (value.length > MAX_TEXT_LENGTH) {
        return {
          field: field.name,
          message: `${label} は ${MAX_TEXT_LENGTH} 文字以内で入力してください`,
        };
      }
      break;
  }

  return null;
}

/** fields に section が 1 つでもあれば段階表示のフォーム (クライアントの判定と同じ規則) */
export function hasSections(fields: JukuFormField[]): boolean {
  return fields.some((f) => f.type === 'section');
}
