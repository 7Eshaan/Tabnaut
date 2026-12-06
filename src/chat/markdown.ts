/**
 * A small, safe Markdown subset for replies: paragraphs, headings (shown as
 * bold lines), lists, tables, code, bold, italics and links. It builds a tree that
 * the panel renders as DOM nodes, never HTML, because replies can carry text
 * from web pages. Links must be http or https.
 */

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'link'; href: string; children: Inline[] }
  | { type: 'break' };

export type Block =
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'heading'; children: Inline[] }
  | { type: 'list'; ordered: boolean; start: number; items: Inline[][] }
  | { type: 'table'; header: Inline[][]; rows: Inline[][][] }
  | { type: 'code'; text: string };

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const BLANK = /^\s*$/;
const DIVIDER = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;

/** Whether a line is a Markdown table's divider row, such as `|---|:---:|`. */
export function isTableDivider(line: string): boolean {
  return DIVIDER.test(line.trim());
}

/** A table row's cells: split on pipes, except escaped ones (`\|`), without the outer pipes. */
function tableCells(line: string): string[] {
  const row = line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '');
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

/** Only web links; anything else (javascript:, data:, relative) stays text. */
export function safeHref(href: string): string | null {
  try {
    const url = new URL(href.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; start: number; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', children: parseLines(paragraph) });
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      blocks.push({
        type: 'list',
        ordered: list.ordered,
        start: list.start,
        items: list.items.map((item) => parseInline(item)),
      });
    }
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (FENCE.test(line)) {
      flushParagraph();
      flushList();
      const fence = (FENCE.exec(line) as RegExpExecArray)[1] as string;
      const code: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).trimStart().startsWith(fence)) {
        code.push(lines[i] as string);
        i++;
      }
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    if (BLANK.test(line)) {
      flushParagraph();
      // A blank line inside a list ends it only if what follows isn't another item.
      const next = lines.slice(i + 1).find((later) => !BLANK.test(later));
      if (list && !(next && (BULLET.test(next) || NUMBERED.test(next)))) flushList();
      continue;
    }
    if (line.includes('|') && isTableDivider(lines[i + 1] ?? '')) {
      flushParagraph();
      flushList();
      const header = tableCells(line);
      const rows: Inline[][][] = [];
      i += 2;
      while (
        i < lines.length &&
        !BLANK.test(lines[i] as string) &&
        (lines[i] as string).includes('|')
      ) {
        const cells = tableCells(lines[i] as string);
        rows.push(header.map((_, at) => parseInline(cells[at] ?? '')));
        i++;
      }
      i--;
      blocks.push({ type: 'table', header: header.map((cell) => parseInline(cell)), rows });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', children: parseInline(heading[1] as string) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = numbered !== null;
      if (list && list.ordered !== ordered) flushList();
      if (!list) list = { ordered, start: numbered ? Number(numbered[1]) : 1, items: [] };
      list.items.push(((bullet ? bullet[1] : (numbered as RegExpExecArray)[2]) as string).trim());
      continue;
    }
    if (list) {
      // A line under an item continues it.
      const last = list.items.length - 1;
      list.items[last] = `${list.items[last]} ${line.trim()}`;
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return blocks;
}

/** A paragraph's lines, with the line breaks kept. */
function parseLines(lines: string[]): Inline[] {
  const out: Inline[] = [];
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: 'break' });
    out.push(...parseInline(line.trim()));
  });
  return out;
}

const BARE_URL = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"”’]/y;

/** Inline Markdown: `code`, **bold**, *italic*, [text](url) and bare web addresses. */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let plain = '';
  const flush = () => {
    if (plain) out.push({ type: 'text', text: plain });
    plain = '';
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const char = text[i] as string;

    if (char === '\\' && i + 1 < text.length && /[\\`*_[\]()#+\-.!]/.test(text[i + 1] as string)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (char === '`') {
      const ticks = /^`+/.exec(rest)?.[0] as string;
      const end = text.indexOf(ticks, i + ticks.length);
      if (end > i) {
        flush();
        out.push({ type: 'code', text: text.slice(i + ticks.length, end).trim() });
        i = end + ticks.length;
        continue;
      }
    }
    if ((char === '*' || char === '_') && text[i + 1] === char) {
      const marker = char + char;
      const end = text.indexOf(marker, i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: 'strong', children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if ((char === '*' || char === '_') && text[i + 1] !== char && text[i + 1] !== ' ') {
      // Not inside a word for underscores (snake_case stays as it is).
      const wordBefore = i > 0 && /\w/.test(text[i - 1] as string);
      const end = findClosing(text, char, i + 1);
      if (end > i + 1 && !(char === '_' && wordBefore)) {
        flush();
        out.push({ type: 'em', children: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (char === '[') {
      const link = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      const href = link ? safeHref(link[2] as string) : null;
      if (link && href) {
        flush();
        out.push({ type: 'link', href, children: parseInline(link[1] as string) });
        i += link[0].length;
        continue;
      }
    }
    if (char === 'h') {
      BARE_URL.lastIndex = i;
      const bare = BARE_URL.exec(text);
      const href = bare ? safeHref(bare[0]) : null;
      if (bare && href && (i === 0 || !/\w/.test(text[i - 1] as string))) {
        flush();
        out.push({ type: 'link', href, children: [{ type: 'text', text: bare[0] }] });
        i += bare[0].length;
        continue;
      }
    }
    plain += char;
    i++;
  }
  flush();
  return out;
}

/** Where a single `*` or `_` closes, not counting doubled markers or one before a space. */
function findClosing(text: string, marker: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== marker) continue;
    if (text[i + 1] === marker) {
      i++;
      continue;
    }
    if (text[i - 1] === ' ') continue;
    if (marker === '_' && i + 1 < text.length && /\w/.test(text[i + 1] as string)) continue;
    return i;
  }
  return -1;
}

/** A reply's text without its markup, for screen-reader announcements. */
export function markdownText(source: string): string {
  return parseMarkdown(source)
    .map((block) =>
      block.type === 'code'
        ? block.text
        : block.type === 'list'
          ? block.items.map((item) => plainText(item)).join('\n')
          : block.type === 'table'
            ? [block.header, ...block.rows]
                .map((row) => row.map((cell) => plainText(cell)).join(', '))
                .join('\n')
            : plainText(block.children),
    )
    .join('\n');
}

/** The text of inline nodes, without markup (for tests and announcements). */
export function plainText(nodes: readonly Inline[]): string {
  return nodes
    .map((node) =>
      node.type === 'text' || node.type === 'code'
        ? node.text
        : node.type === 'break'
          ? '\n'
          : plainText(node.children),
    )
    .join('');
}
