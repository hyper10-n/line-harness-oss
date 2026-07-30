import { describe, expect, test } from 'vitest';
import {
  escapeHtml,
  parseDescriptionBlocks,
  renderDescriptionHtml,
  type DescriptionBlock,
} from './form-text.js';
import formFieldsDoc from '../../../../docs/maginavi-juku-crm-form-fields.json';

/**
 * 説明文の構造化と HTML 化 (form-text.ts) のテスト。
 *
 * 中心は 2 つ。
 * (1) 欠落ゼロ — 運営が書いた説明文の文字がレンダラーで消えないこと
 * (2) エスケープ漏れゼロ — 構造化しても素の HTML が出力に出ないこと
 */

/** ブロックが持つ本文を出現順に連結する (キーバリューは区切りの「：」を戻す) */
function collectText(blocks: DescriptionBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case 'heading':
          return block.text;
        case 'paragraph':
        case 'note':
          return block.lines.join('');
        case 'list':
          return block.items.join('');
        case 'keyValue':
          return block.rows.map((row) => `${row.key}：${row.value}`).join('');
        case 'table':
          return block.rows.map((cells) => cells.join('｜')).join('');
      }
    })
    .join('');
}

/**
 * 入力側の正規形。マーカーは「その位置にあるときだけ」落とす —
 * 行頭の ・ と、見出し行を括る 【】 の対のみ。
 * 行中の中黒・※・：は本文として残す (構造化しても消えてはいけない文字)。
 * 空白だけはパーサーが行を trim する仕様のため両側で落とす
 */
function normalizeInput(text: string): string {
  return text
    .split(/\\n|\r\n|\r|\n/)
    .map((rawLine) => {
      const line = rawLine.trim();
      const heading = /^【([^】]*)】(.*)$/.exec(line);
      if (heading) return `${heading[1]}${heading[2]}`;
      const item = /^・(.*)$/.exec(line);
      if (item) return item[1];
      return line;
    })
    .join('')
    .replace(/\s/g, '');
}

function assertNoTextLoss(input: string): void {
  const blocks = parseDescriptionBlocks(input);
  expect(collectText(blocks).replace(/\s/g, '')).toBe(normalizeInput(input));
}

/** レンダラー自身が出すタグを取り除いた残り。ここに山括弧が残れば漏れている */
function residualAfterOwnTags(html: string): string {
  return html.replace(/<\/?(?:div|h3|p|ul|li|dl|dt|dd|br|span)(?: class="[a-z-]+")?>/g, '');
}

const REAL_DESCRIPTIONS: string[] = (formFieldsDoc.fields as Array<{ description?: string }>)
  .map((field) => field.description)
  .filter((description): description is string => typeof description === 'string');

describe('parseDescriptionBlocks', () => {
  test('空文字・空白だけの入力はブロックを作らないべき', () => {
    expect(parseDescriptionBlocks('')).toEqual([]);
    expect(parseDescriptionBlocks('   \n \n')).toEqual([]);
  });

  test('非文字列の description を渡してもクラッシュせず空を返すべき', () => {
    // 既存フォームの JSON には description に数値・配列・null が入り得る。
    // ここで throw するとフォーム全体が描画されなくなる
    for (const invalid of [undefined, null, 42, true, ['・項目'], { text: 'x' }]) {
      expect(parseDescriptionBlocks(invalid as unknown as string)).toEqual([]);
      expect(renderDescriptionHtml(invalid as unknown as string, 'form-field-description')).toBe('');
    }
  });

  test('【】で始まる行は見出しになるべき', () => {
    expect(parseDescriptionBlocks('【10月期の予定】')).toEqual<DescriptionBlock[]>([
      { kind: 'heading', text: '10月期の予定' },
    ]);
  });

  test('【】の後ろに空白が続く行も見出しになるべき', () => {
    expect(parseDescriptionBlocks('【本講座に向いている方】 ')).toEqual<DescriptionBlock[]>([
      { kind: 'heading', text: '本講座に向いている方' },
    ]);
  });

  test('・で始まる連続行は 1 つの箇条書きになるべき', () => {
    expect(parseDescriptionBlocks('・一つ目\n・二つ目\n・三つ目')).toEqual<DescriptionBlock[]>([
      { kind: 'list', items: ['一つ目', '二つ目', '三つ目'] },
    ]);
  });

  test('行頭に空白がある・も箇条書きとして扱うべき', () => {
    expect(parseDescriptionBlocks(' ・9月15日までのキャンセル：一部返金\n ・10月1日以降：返金不可')).toEqual<
      DescriptionBlock[]
    >([{ kind: 'list', items: ['9月15日までのキャンセル：一部返金', '10月1日以降：返金不可'] }]);
  });

  test('※で始まる連続行は 1 つの注記になり ※ を残すべき', () => {
    expect(parseDescriptionBlocks('※注記の一行目\n※注記の二行目')).toEqual<DescriptionBlock[]>([
      { kind: 'note', lines: ['※注記の一行目', '※注記の二行目'] },
    ]);
  });

  test('「キー：値」が 2 行以上連続する場合はキーバリュー表になるべき', () => {
    expect(parseDescriptionBlocks('受講料：98,000円（税込）\n各回：75分')).toEqual<DescriptionBlock[]>([
      {
        kind: 'keyValue',
        rows: [
          { key: '受講料', value: '98,000円（税込）' },
          { key: '各回', value: '75分' },
        ],
      },
    ]);
  });

  test('値に時刻 (半角コロン) を含む行もキーバリュー表になるべき', () => {
    expect(parseDescriptionBlocks('第1次応募締切：8月18日（火）23:59\n第1次お支払い締切：8月26日（水）23:59')).toEqual<
      DescriptionBlock[]
    >([
      {
        kind: 'keyValue',
        rows: [
          { key: '第1次応募締切', value: '8月18日（火）23:59' },
          { key: '第1次お支払い締切', value: '8月26日（水）23:59' },
        ],
      },
    ]);
  });

  test('「キー：値」が 1 行だけなら前後の段落に混ぜるべき', () => {
    expect(parseDescriptionBlocks('本講座は有料講座です。\n受講料：98,000円（税込）\nお申し込みをお待ちしています。')).toEqual<
      DescriptionBlock[]
    >([
      {
        kind: 'paragraph',
        lines: ['本講座は有料講座です。', '受講料：98,000円（税込）', 'お申し込みをお待ちしています。'],
      },
    ]);
  });

  test('キーが長い行・句読点を含む行はキーバリューにせず段落にすべき', () => {
    const input =
      '本講座の受講にあたってのご案内：以下をご確認ください\n他の家庭を評価しない、否定しない：これが前提です';
    expect(parseDescriptionBlocks(input)).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: input.split('\n') },
    ]);
  });

  test('値が空の「キー：」は段落として残すべき', () => {
    expect(parseDescriptionBlocks('受講料：\n各回：')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['受講料：', '各回：'] },
    ]);
  });

  test('全角縦棒 3 セル以上の行が 2 行以上連続する場合は一覧表になるべき', () => {
    expect(
      parseDescriptionBlocks('A1｜月曜12:00〜13:15｜10/5・10/19・11/2・11/16\nA2｜月曜12:00〜13:15｜10/12・10/26・11/9・11/30'),
    ).toEqual<DescriptionBlock[]>([
      {
        kind: 'table',
        rows: [
          ['A1', '月曜12:00〜13:15', '10/5・10/19・11/2・11/16'],
          ['A2', '月曜12:00〜13:15', '10/12・10/26・11/9・11/30'],
        ],
      },
    ]);
  });

  test('縦棒入りの行が 1 行だけなら段落に混ぜるべき', () => {
    expect(parseDescriptionBlocks('前の文章です。\nA1｜月曜｜10/5\n次の文章です。')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['前の文章です。', 'A1｜月曜｜10/5', '次の文章です。'] },
    ]);
  });

  test('縦棒が 1 つ (2 セル) の行は一覧表にせず段落にすべき', () => {
    expect(parseDescriptionBlocks('AとBの比較｜補足\nCとDの比較｜補足')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['AとBの比較｜補足', 'CとDの比較｜補足'] },
    ]);
  });

  test('空セルを含む縦棒行は一覧表にせず段落にすべき', () => {
    expect(parseDescriptionBlocks('A1｜｜10/5\nA2｜｜10/12')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['A1｜｜10/5', 'A2｜｜10/12'] },
    ]);
  });

  test('連続する平文は 1 段落にまとめ、空行で段落を分けるべき', () => {
    expect(parseDescriptionBlocks('一行目です。\n二行目です。\n\n次の段落です。')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['一行目です。', '二行目です。'] },
      { kind: 'paragraph', lines: ['次の段落です。'] },
    ]);
  });

  test('エスケープされた改行 (\\n 表記) も改行として扱うべき', () => {
    expect(parseDescriptionBlocks('一行目です。\\n・箇条書き')).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['一行目です。'] },
      { kind: 'list', items: ['箇条書き'] },
    ]);
  });

  test('見出し・段落・表・箇条書き・注記が混在しても出現順を保つべき', () => {
    const input = [
      '本講座は有料講座です。',
      '※お席の確定はお支払いの確認をもって完了します。',
      '【10月期の予定】',
      'オンライン講義：全4回',
      '各回：75分',
      '【本講座に向いている方】',
      '・迷っている方',
      '・軸を作りたい方',
    ].join('\n');

    expect(parseDescriptionBlocks(input)).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['本講座は有料講座です。'] },
      { kind: 'note', lines: ['※お席の確定はお支払いの確認をもって完了します。'] },
      { kind: 'heading', text: '10月期の予定' },
      {
        kind: 'keyValue',
        rows: [
          { key: 'オンライン講義', value: '全4回' },
          { key: '各回', value: '75分' },
        ],
      },
      { kind: 'heading', text: '本講座に向いている方' },
      { kind: 'list', items: ['迷っている方', '軸を作りたい方'] },
    ]);
  });

  test('マーカーが 1 つも無いテキストは段落だけになり全文が残るべき', () => {
    const input = '学校情報をもとに整理します。\n全4回の少人数プログラムです。';
    expect(parseDescriptionBlocks(input)).toEqual<DescriptionBlock[]>([
      { kind: 'paragraph', lines: ['学校情報をもとに整理します。', '全4回の少人数プログラムです。'] },
    ]);
    assertNoTextLoss(input);
  });
});

describe('escapeHtml', () => {
  test('HTML の特殊文字 5 種をすべて実体参照にすべき', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  test('エスケープ済みの文字列も二重にエスケープすべき (復元されないため)', () => {
    expect(escapeHtml('&amp;')).toBe('&amp;amp;');
  });
});

describe('renderDescriptionHtml のエスケープ (XSS)', () => {
  const ATTACKS: Array<[string, string]> = [
    ['段落', '<script>alert(1)</script>'],
    ['見出し', '【<img src=x onerror=alert(1)>】'],
    ['箇条書き', '・<svg/onload=alert(1)>'],
    ['注記', '※" onmouseover="alert(1)'],
    ['キー', '<b>受講料</b>：98,000円'],
    ['値', '受講料：<iframe src="javascript:alert(1)"></iframe>'],
    ['閉じタグの注入', '</p><script>alert(1)</script><p>'],
  ];

  test.each(ATTACKS)('%s に仕込んだ HTML を実行可能な形で出力しないべき', (_where, payload) => {
    // キーバリューは 2 行連続が条件なので、表として描画させる相方を足す
    const html = renderDescriptionHtml(`${payload}\n各回：75分`, 'form-field-description');

    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<svg/i);
    expect(html).not.toMatch(/<iframe/i);
    // レンダラー自身のタグを除けば、山括弧も生の引用符も 1 つも残らない。
    // 本文中の " は必ず実体参照になるので、残っていれば属性を割る隙がある
    expect(residualAfterOwnTags(html)).not.toMatch(/[<>"]/);
  });

  test('攻撃文字列でも本文としては読める形で残すべき', () => {
    const html = renderDescriptionHtml('<script>alert(1)</script>', 'form-field-description');
    expect(html).toBe('<div class="form-field-description"><p class="fd-para">&lt;script&gt;alert(1)&lt;/script&gt;</p></div>');
  });

  test('一覧表の全セルをエスケープすべき', () => {
    const html = renderDescriptionHtml(
      '<b>A1</b>｜月曜"12:00"｜<i>10/5</i>\nA2｜月曜｜10/12',
      'form-field-description',
    );
    expect(html).toContain('&lt;b&gt;A1&lt;/b&gt;');
    expect(html).toContain('月曜&quot;12:00&quot;');
    expect(html).toContain('&lt;i&gt;10/5&lt;/i&gt;');
    expect(residualAfterOwnTags(html)).not.toMatch(/[<>"]/);
  });

  test('キーバリュー表の key / value 双方をエスケープすべき', () => {
    const html = renderDescriptionHtml('"x>：<b>値</b>\n各回：75分', 'form-field-description');
    expect(html).toContain('<dt>&quot;x&gt;</dt>');
    expect(html).toContain('<dd>&lt;b&gt;値&lt;/b&gt;</dd>');
  });

  test('class 名も属性値としてエスケープすべき', () => {
    const html = renderDescriptionHtml('本文', 'x" onmouseover="alert(1)');
    expect(html).not.toMatch(/onmouseover="alert/);
    expect(html).toContain('class="x&quot; onmouseover=&quot;alert(1)"');
  });

  test('ブロック 5 種が同時に出ても素の HTML を通さないべき', () => {
    const html = renderDescriptionHtml(
      [
        '【<h1>見出し</h1>】',
        '普通の<b>段落</b>です。',
        '※<i>注記</i>',
        '・<u>項目</u>',
        'キー1：<em>値1</em>',
        'キー2：<em>値2</em>',
      ].join('\n'),
      'form-section-desc',
    );
    expect(residualAfterOwnTags(html)).not.toMatch(/[<>]/);
    for (const tag of ['<h1', '<b>', '<i>', '<u>', '<em']) {
      expect(html).not.toContain(tag);
    }
  });
});

describe('欠落ゼロ (構造化しても本文が消えない)', () => {
  test('応募フォーム (RD-13) の説明文が 1 件以上あるべき', () => {
    expect(REAL_DESCRIPTIONS.length).toBeGreaterThan(0);
  });

  test.each(REAL_DESCRIPTIONS.map((description, index) => [index, description] as const))(
    'RD-13 の説明文 #%i がマーカー以外の全文字を保持すべき',
    (_index, description) => {
      assertNoTextLoss(description);
    },
  );

  test('マーカーを含む合成テキストでも全文字を保持すべき', () => {
    assertNoTextLoss(
      [
        '【見出し】',
        '・項目 A：補足あり',
        '※注記です。',
        'キー：値',
        '普通の文章です。',
        '',
        'キー1：値1',
        'キー2：値2',
        'A1｜月曜12:00〜13:15｜10/5・10/19',
        'A2｜月曜12:00〜13:15｜10/12・10/26',
      ].join('\n'),
    );
  });
});
