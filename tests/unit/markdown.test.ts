import { describe, expect, it } from 'vitest';
import { markdownText, parseInline, parseMarkdown, safeHref } from '@/chat/markdown';

describe('parseMarkdown', () => {
  it('reads paragraphs, headings, lists and code blocks', () => {
    const blocks = parseMarkdown(
      '## Results\n\nFound **3** trips:\n- Lisbon, `LIS-1`\n- Porto\n\n1. First\n2) Second\n\n```\nraw *text*\n```\nDone.',
    );
    expect(blocks.map((block) => block.type)).toEqual([
      'heading',
      'paragraph',
      'list',
      'list',
      'code',
      'paragraph',
    ]);
    expect(blocks[2]).toMatchObject({ type: 'list', ordered: false });
    expect(blocks[3]).toMatchObject({ type: 'list', ordered: true, start: 1 });
    expect(blocks[4]).toEqual({ type: 'code', text: 'raw *text*' });
  });

  it('keeps line breaks inside a paragraph, and joins a list item’s continuation', () => {
    const [paragraph, list] = parseMarkdown('Line one\nLine two\n\n- An item\n  that goes on');
    expect(paragraph).toMatchObject({
      children: [
        { type: 'text', text: 'Line one' },
        { type: 'break' },
        { type: 'text', text: 'Line two' },
      ],
    });
    expect(list).toMatchObject({ items: [[{ type: 'text', text: 'An item that goes on' }]] });
  });

  it('reads tables, with markup in cells, escaped pipes, and rows fitted to the header', () => {
    const blocks = parseMarkdown(
      [
        'Key facts:',
        '| Detail | Value |',
        '|--------|:------|',
        '| **Launch** | 25 December 2021 |',
        '| Odds \\| ends | 1 | extra |',
        '| Short |',
        '',
        'After.',
      ].join('\n'),
    );
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'table', 'paragraph']);
    const table = blocks[1] as Extract<(typeof blocks)[number], { type: 'table' }>;
    expect(table.header).toEqual([
      [{ type: 'text', text: 'Detail' }],
      [{ type: 'text', text: 'Value' }],
    ]);
    expect(table.rows).toEqual([
      [
        [{ type: 'strong', children: [{ type: 'text', text: 'Launch' }] }],
        [{ type: 'text', text: '25 December 2021' }],
      ],
      [[{ type: 'text', text: 'Odds | ends' }], [{ type: 'text', text: '1' }]],
      [[{ type: 'text', text: 'Short' }], []],
    ]);
    // A pipe in a sentence, without a divider under it, isn't a table.
    expect(parseMarkdown('Either 1|2 works.').map((block) => block.type)).toEqual(['paragraph']);
    expect(markdownText('| A | B |\n|---|---|\n| 1 | 2 |')).toBe('A, B\n1, 2');
  });
});

describe('parseInline', () => {
  it('reads code, bold, italics and links', () => {
    expect(parseInline('Use `npm i` then **run** it *now*')).toEqual([
      { type: 'text', text: 'Use ' },
      { type: 'code', text: 'npm i' },
      { type: 'text', text: ' then ' },
      { type: 'strong', children: [{ type: 'text', text: 'run' }] },
      { type: 'text', text: ' it ' },
      { type: 'em', children: [{ type: 'text', text: 'now' }] },
    ]);
    expect(parseInline('See [the docs](https://example.com/a) or https://example.org/b.')).toEqual([
      { type: 'text', text: 'See ' },
      {
        type: 'link',
        href: 'https://example.com/a',
        children: [{ type: 'text', text: 'the docs' }],
      },
      { type: 'text', text: ' or ' },
      {
        type: 'link',
        href: 'https://example.org/b',
        children: [{ type: 'text', text: 'https://example.org/b' }],
      },
      { type: 'text', text: '.' },
    ]);
  });

  it('never makes a link of anything but http and https', () => {
    for (const href of [
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      '/relative',
      'file:///etc',
    ]) {
      expect(safeHref(href)).toBeNull();
      expect(parseInline(`[click](${href})`).some((node) => node.type === 'link')).toBe(false);
    }
  });

  it('leaves snake_case, lone stars and arithmetic alone', () => {
    expect(parseInline('trip_id and seat_count')).toEqual([
      { type: 'text', text: 'trip_id and seat_count' },
    ]);
    expect(parseInline('2 * 3 * 4 = 24')).toEqual([{ type: 'text', text: '2 * 3 * 4 = 24' }]);
  });

  it('keeps markup-looking page text as text: there is no HTML', () => {
    expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([
      { type: 'text', text: '<img src=x onerror=alert(1)>' },
    ]);
  });
});

describe('markdownText', () => {
  it('drops the markup, for screen readers', () => {
    expect(markdownText('**Done.** Booked `LIS-1`:\n- 2 seats')).toBe(
      'Done. Booked LIS-1:\n2 seats',
    );
  });
});
