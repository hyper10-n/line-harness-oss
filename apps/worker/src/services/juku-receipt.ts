import { parseDescriptionBlocks } from '../client/form-text.js';

// =============================================================================
// 応募控え — 受付確認メッセージに追記するテキストを組み立てる。
//
// 応募者は送信後に「どのクラスを希望したか」「次にいつ連絡が来るか」を
// 見返せない (完了画面は数秒で閉じる) ので、トーク履歴に残る控えを送る。
// 日程はフォーム定義の「〜の予定」見出し直後のキーバリュー表から拾う —
// フォーム (form-fields.json) が日程の正典なので、募集要項を直したら
// 控えも自動で追従する (コード側に期別の日付を持たない)。
// =============================================================================

/** 希望クラスの設問。選考ボード・検証 (D1) と同じ並び */
const CLASS_CHOICE_ENTRIES: Array<[label: string, name: string]> = [
  ['第1希望', 'class_choice_1'],
  ['第2希望', 'class_choice_2'],
  ['第3希望', 'class_choice_3'],
];

/** 「10月期の予定」「1月期の予定」など、期が変わっても拾える見出しの形 */
const SCHEDULE_HEADING_PATTERN = /の予定$/;

/**
 * 希望クラス値の上限。juku 登録前の無検証 submit で保存された長大値が
 * orphan retry で流入しても push (5000 文字上限) を壊さないための防波堤
 */
const MAX_CLASS_VALUE_LENGTH = 100;

interface FormFieldLike {
  type?: string;
  description?: unknown;
}

/** フォーム定義から「〜の予定」見出し直後のキーバリュー表を取り出す */
export function extractScheduleRows(
  fields: unknown,
): Array<{ key: string; value: string }> {
  if (!Array.isArray(fields)) return [];
  for (const field of fields as FormFieldLike[]) {
    if (field?.type !== 'section' || typeof field.description !== 'string') continue;
    const blocks = parseDescriptionBlocks(field.description);
    for (let i = 0; i < blocks.length - 1; i++) {
      const block = blocks[i];
      const next = blocks[i + 1];
      if (block.kind !== 'heading' || !SCHEDULE_HEADING_PATTERN.test(block.text)) continue;
      if (next.kind === 'keyValue') return next.rows;
      // 日程を「｜」区切りの一覧表に書き直しても控えが静かに欠けないようにする
      if (next.kind === 'table') {
        return next.rows
          .filter((cells) => cells.length >= 2)
          .map((cells) => ({ key: cells[0] ?? '', value: cells.slice(1).join('｜') }));
      }
    }
  }
  return [];
}

/** LINE push の text メッセージ上限。超えると送信自体が失敗する */
const LINE_TEXT_MESSAGE_LIMIT = 5000;

/**
 * 確認本文に控えを追記する。全体が LINE の上限を超えるなら控えを諦めて
 * 本文だけを返す — 控えのせいで受付確認の配信を恒久失敗させない
 * (本文単体で上限超過している場合は従来どおり失敗し、整合一覧に乗る)
 */
export function appendReceiptWithinLimit(content: string, receipt: string): string {
  if (!receipt) return content;
  const combined = `${content}\n\n${receipt}`;
  return combined.length <= LINE_TEXT_MESSAGE_LIMIT ? combined : content;
}

/**
 * 応募控えのテキスト。控えにできる情報が何もなければ空文字を返す
 * (呼び出し側は空のとき追記しない)
 */
export function buildJukuReceiptText(
  fields: unknown,
  answers: Record<string, unknown>,
): string {
  const sections: string[] = [];

  const chosen = CLASS_CHOICE_ENTRIES.map(([label, name]) => {
    const value = answers[name];
    if (typeof value !== 'string' || value.trim() === '') return null;
    return `${label}: ${value.trim().slice(0, MAX_CLASS_VALUE_LENGTH)}`;
  }).filter((line): line is string => line !== null);
  if (chosen.length > 0) {
    sections.push(['■ご希望クラス', ...chosen].join('\n'));
  }

  const schedule = extractScheduleRows(fields);
  if (schedule.length > 0) {
    sections.push(
      ['■今後の予定', ...schedule.map((row) => `${row.key}: ${row.value}`)].join('\n'),
    );
  }

  return sections.join('\n\n');
}
