/**
 * フォームの説明文 (プレーンテキスト) を描画ブロックに構造化する純関数。
 *
 * 説明文は運営が書いたベタ書きのテキストで、行頭の記号や「キー：値」の並びに
 * 意味が宿っている。ここではその規約だけを読み取り、HTML の組み立ては呼び出し側
 * (form.ts) に任せる。DOM に触れないので vitest からそのまま検証できる。
 *
 * 規約:
 *   【...】 で始まる行        → 見出し
 *   ・ で始まる行 (連続)      → 箇条書き
 *   ※ で始まる行 (連続)      → 注記
 *   「キー：値」が 2 行以上連続 → キーバリュー表
 *   「A｜B｜C」(全角の縦棒区切り 3 セル以上) が 2 行以上連続 → 一覧表 (クラス開催日程など)
 *   それ以外                  → 段落 (連続行は 1 段落にまとめる)
 *
 * 規約に合致しない行は必ず段落として残す。マーカー以外の文字を落とさないこと
 * (form-text.test.ts が全文一致で固定している)。
 */

export interface KeyValueRow {
  key: string;
  value: string;
}

export type DescriptionBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: string[] }
  | { kind: 'note'; lines: string[] }
  | { kind: 'keyValue'; rows: KeyValueRow[] }
  | { kind: 'table'; rows: string[][] };

/** キーバリュー表とみなす最小の連続行数。1 行だけの「キー：値」は文章の一部 */
const KEY_VALUE_MIN_ROWS = 2;

/** キーとして許す最大長。これを超える左辺は文章の途中の「：」とみなす */
const KEY_MAX_LENGTH = 12;

/** 半角 ":" は時刻 (23:59) と衝突するので、区切りは全角の「：」だけを見る */
const KEY_VALUE_SEPARATOR = '：';

/** 句読点・括弧を含む左辺は文章。キーバリューの誤検出を防ぐ */
const NON_KEY_CHARS = /[。、，．！？!?()（）「」『』【】]/;

/** データ由来のエスケープ済み改行 (\\n) も改行として扱う (nl2br と同じ扱い) */
const LINE_BREAK = /\\n|\r\n|\r|\n/;

const HEADING_PATTERN = /^【([^】]*)】(.*)$/;
const LIST_PATTERN = /^・(.*)$/;
const NOTE_PATTERN = /^※/;

/** 一覧表の区切りは全角の縦棒のみ (クラス選択肢の「A1｜月曜…｜10/5…」表記に合わせる) */
const TABLE_SEPARATOR = '｜';

/** 一覧表とみなす最小の連続行数。1 行だけの縦棒入りは文章の一部 */
const TABLE_MIN_ROWS = 2;

/** 1 行に要る最小セル数。「AとBの比較｜補足」のような 2 セルは文章とみなす */
const TABLE_MIN_CELLS = 3;

function splitTableCells(line: string): string[] {
  // セル両端の空白は splitKeyValue の key/value と同じ扱いで落とす (整形であって
  // 本文の欠落とはみなさない。忠実性テストも空白は比較対象から除外している)
  return line.split(TABLE_SEPARATOR).map((cell) => cell.trim());
}

function isTableLine(line: string): boolean {
  const cells = splitTableCells(line);
  return cells.length >= TABLE_MIN_CELLS && cells.every((cell) => cell !== '');
}

function splitKeyValue(line: string): KeyValueRow {
  const index = line.indexOf(KEY_VALUE_SEPARATOR);
  return {
    key: line.slice(0, index).trim(),
    value: line.slice(index + KEY_VALUE_SEPARATOR.length).trim(),
  };
}

function isKeyValueLine(line: string): boolean {
  const index = line.indexOf(KEY_VALUE_SEPARATOR);
  if (index <= 0) return false;
  const { key, value } = splitKeyValue(line);
  if (!key || !value) return false;
  if (key.length > KEY_MAX_LENGTH) return false;
  return !NON_KEY_CHARS.test(key);
}

export function parseDescriptionBlocks(text: string): DescriptionBlock[] {
  // 既存フォームの JSON には description に非文字列が入り得る。
  // ここで落とすとフォーム全体が描画されなくなるので、説明文なし扱いにする
  if (typeof text !== 'string') return [];

  const blocks: DescriptionBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let note: string[] = [];
  /** 「キー：値」候補の保留行。連続数が確定するまで段落かどうか決められない */
  let keyValue: string[] = [];
  /** 一覧表候補の保留行。keyValue と同じく連続数の確定を待つ */
  let table: string[] = [];

  function flushParagraph(): void {
    if (paragraph.length === 0) return;
    blocks.push({ kind: 'paragraph', lines: paragraph });
    paragraph = [];
  }

  function flushList(): void {
    if (list.length === 0) return;
    blocks.push({ kind: 'list', items: list });
    list = [];
  }

  function flushNote(): void {
    if (note.length === 0) return;
    blocks.push({ kind: 'note', lines: note });
    note = [];
  }

  /** 連続数が足りない「キー：値」は表にせず、直前の段落に続けて戻す */
  function flushKeyValue(): void {
    if (keyValue.length === 0) return;
    if (keyValue.length < KEY_VALUE_MIN_ROWS) {
      paragraph.push(...keyValue);
      keyValue = [];
      return;
    }
    flushParagraph();
    blocks.push({ kind: 'keyValue', rows: keyValue.map(splitKeyValue) });
    keyValue = [];
  }

  /** 連続数が足りない縦棒行も同様に段落へ戻す */
  function flushTable(): void {
    if (table.length === 0) return;
    if (table.length < TABLE_MIN_ROWS) {
      paragraph.push(...table);
      table = [];
      return;
    }
    flushParagraph();
    blocks.push({ kind: 'table', rows: table.map(splitTableCells) });
    table = [];
  }

  function flushAll(): void {
    flushTable();
    flushKeyValue();
    flushParagraph();
    flushList();
    flushNote();
  }

  for (const rawLine of text.split(LINE_BREAK)) {
    const line = rawLine.trim();

    if (!line) {
      flushAll();
      continue;
    }

    const heading = HEADING_PATTERN.exec(line);
    if (heading) {
      flushAll();
      const headingText = `${heading[1]}${heading[2]}`.trim();
      if (headingText) blocks.push({ kind: 'heading', text: headingText });
      continue;
    }

    const listItem = LIST_PATTERN.exec(line);
    if (listItem) {
      flushTable();
      flushKeyValue();
      flushParagraph();
      flushNote();
      const item = listItem[1].trim();
      if (item) list.push(item);
      continue;
    }

    if (NOTE_PATTERN.test(line)) {
      flushTable();
      flushKeyValue();
      flushParagraph();
      flushList();
      // ※ は読み手にとっても注記の合図なので本文に残す
      note.push(line);
      continue;
    }

    if (isTableLine(line)) {
      flushKeyValue();
      flushList();
      flushNote();
      table.push(line);
      continue;
    }

    if (isKeyValueLine(line)) {
      flushTable();
      flushList();
      flushNote();
      keyValue.push(line);
      continue;
    }

    flushTable();
    flushKeyValue();
    flushList();
    flushNote();
    paragraph.push(line);
  }

  flushAll();
  return blocks;
}

// ========== HTML 化 ==========

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * HTML エスケープ。属性値にも埋めるので引用符も落とす。
 * DOM (textContent → innerHTML) を使わないのは、
 * (1) この層を node のテストで検証できるようにするため
 * (2) DOM 版は引用符を落とさず、属性値に埋めた瞬間に壊れるため
 */
export function escapeHtml(str: string): string {
  return String(str).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

function renderBlock(block: DescriptionBlock): string {
  switch (block.kind) {
    case 'heading':
      return `<h3 class="fd-heading">${escapeHtml(block.text)}</h3>`;
    case 'list':
      return `<ul class="fd-list">${block.items
        .map((item) => `<li>${escapeHtml(item)}</li>`)
        .join('')}</ul>`;
    case 'note':
      return `<p class="fd-note">${block.lines.map((line) => escapeHtml(line)).join('<br>')}</p>`;
    case 'keyValue':
      return `<dl class="fd-kv">${block.rows
        .map(
          (row) =>
            `<div class="fd-kv-row"><dt>${escapeHtml(row.key)}</dt><dd>${escapeHtml(row.value)}</dd></div>`,
        )
        .join('')}</dl>`;
    case 'table':
      // 先頭セルをバッジ (クラス名など)、2 セル目を主情報、残りを補足として描画する
      return `<div class="fd-sched">${block.rows
        .map((cells) => {
          const [head, main, ...rest] = cells;
          const detail = rest.join(TABLE_SEPARATOR);
          return `<div class="fd-sched-row"><span class="fd-sched-badge">${escapeHtml(head)}</span><span class="fd-sched-body"><span class="fd-sched-main">${escapeHtml(main)}</span>${detail ? `<span class="fd-sched-detail">${escapeHtml(detail)}</span>` : ''}</span></div>`;
        })
        .join('')}</div>`;
    case 'paragraph':
      return `<p class="fd-para">${block.lines.map((line) => escapeHtml(line)).join('<br>')}</p>`;
  }
}

/**
 * 説明文を構造化して HTML にする。空なら何も出さない。
 * 本文は運営が書いたテキストなので、全リーフを escapeHtml に通す
 */
export function renderDescriptionHtml(text: string | undefined | null, className: string): string {
  if (!text) return '';
  const blocks = parseDescriptionBlocks(text);
  if (blocks.length === 0) return '';
  return `<div class="${escapeHtml(className)}">${blocks.map(renderBlock).join('')}</div>`;
}
