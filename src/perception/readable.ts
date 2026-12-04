/**
 * The main text of a page, for questions like "summarise this article".
 * Uses Mozilla's Readability (the engine behind Firefox Reader View) on a
 * copy of the document, then turns the result into light Markdown.
 */
import { isProbablyReaderable, Readability } from '@mozilla/readability';
import { squash } from './dom';
import type { ReadableText } from './types';

export function readable(doc: Document): ReadableText {
  const title = squash(doc.title);
  if (isProbablyReaderable(doc)) {
    // Readability rewrites the document it is given, so it gets a copy.
    const copy = doc.cloneNode(true) as Document;
    const article = new Readability<Node>(copy, { serializer: (node) => node }).parse();
    if (article?.content) {
      const text = toMarkdown(article.content);
      if (text) {
        const result: ReadableText = {
          title: squash(article.title ?? '') || title,
          text,
          isArticle: true,
        };
        const byline = squash(article.byline ?? '');
        if (byline) result.byline = byline;
        return result;
      }
    }
  }
  // Not an article: fall back to the rendered text of the whole page.
  const body = doc.body as HTMLElement | null;
  // biome-ignore lint/performance/useDomNodeTextContent: innerText keeps the rendered line breaks and skips hidden text.
  const text = (body?.innerText ?? '')
    .split('\n')
    .map((line) => squash(line))
    .filter(Boolean)
    .join('\n');
  return { title, text, isArticle: false };
}

const HEADINGS = /^h([1-6])$/;
const PARAGRAPHS = new Set(['p', 'figcaption', 'caption', 'dt', 'dd', 'summary', 'address']);
const INLINE = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'i',
  'ins',
  'kbd',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
  'font',
  'label',
]);
const SKIP = new Set([
  'img',
  'svg',
  'picture',
  'video',
  'audio',
  'canvas',
  'iframe',
  'script',
  'style',
]);

/** Converts article HTML into compact Markdown-like text. */
export function toMarkdown(root: Node): string {
  const lines: string[] = [];
  renderBlock(root, lines, '');
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inlineText(node: Node): string {
  return squash(node.textContent ?? '');
}

function renderBlock(node: Node, lines: string[], prefix: string): void {
  let buffer = '';
  const flush = () => {
    const text = squash(buffer);
    if (text) lines.push(prefix + text, '');
    buffer = '';
  };

  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      buffer += child.textContent ?? '';
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    const tag = element.localName;
    if (SKIP.has(tag)) continue;

    if (INLINE.has(tag)) {
      buffer += ` ${element.textContent ?? ''} `;
      continue;
    }
    if (tag === 'br') {
      buffer += '\n';
      flush();
      continue;
    }

    flush();
    const heading = HEADINGS.exec(tag);
    if (heading) {
      const text = inlineText(element);
      if (text) lines.push(`${prefix}${'#'.repeat(Number(heading[1]))} ${text}`, '');
    } else if (PARAGRAPHS.has(tag)) {
      const text = inlineText(element);
      if (text) lines.push(prefix + text, '');
    } else if (tag === 'ul' || tag === 'ol') {
      renderList(element, lines, prefix, tag === 'ol');
      lines.push('');
    } else if (tag === 'pre') {
      lines.push(
        `${prefix}\`\`\``,
        ...(element.textContent ?? '')
          .trimEnd()
          .split('\n')
          .map((line) => prefix + line),
        `${prefix}\`\`\``,
        '',
      );
    } else if (tag === 'blockquote') {
      renderBlock(element, lines, `${prefix}> `);
    } else if (tag === 'table') {
      for (const row of Array.from(element.querySelectorAll('tr'))) {
        const cells = Array.from(row.children, (cell) => inlineText(cell));
        if (cells.some(Boolean)) lines.push(`${prefix}| ${cells.join(' | ')} |`);
      }
      lines.push('');
    } else if (tag === 'hr') {
      lines.push(`${prefix}---`, '');
    } else {
      renderBlock(element, lines, prefix);
    }
  }
  flush();
}

function renderList(list: Element, lines: string[], prefix: string, ordered: boolean): void {
  let index = 1;
  for (const item of Array.from(list.children)) {
    if (item.localName !== 'li') continue;
    const marker = ordered ? `${index++}. ` : '- ';
    let text = '';
    const nested: Element[] = [];
    for (const child of Array.from(item.childNodes)) {
      if (
        child.nodeType === Node.ELEMENT_NODE &&
        ['ul', 'ol'].includes((child as Element).localName)
      ) {
        nested.push(child as Element);
      } else {
        text += ` ${child.textContent ?? ''}`;
      }
    }
    const squashed = squash(text);
    if (squashed) lines.push(`${prefix}${marker}${squashed}`);
    for (const sub of nested) renderList(sub, lines, `${prefix}  `, sub.localName === 'ol');
  }
}
