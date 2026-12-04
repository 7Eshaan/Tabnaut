// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { toMarkdown } from '@/perception/readable';
import { ElementRegistry } from '@/perception/registry';

function html(markup: string): Element {
  const doc = new DOMParser().parseFromString(`<div id="root">${markup}</div>`, 'text/html');
  return doc.getElementById('root') as Element;
}

describe('toMarkdown', () => {
  it('converts headings, paragraphs, lists, quotes, code and tables', () => {
    const text = toMarkdown(
      html(`
        <h2>Title</h2>
        <p>Some <strong>bold</strong> and <a href="#">linked</a> text.</p>
        <ul><li>One</li><li>Two<ol><li>Nested</li></ol></li></ul>
        <blockquote><p>Quoted</p></blockquote>
        <pre>let x = 1;\nlet y = 2;</pre>
        <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
        <img alt="ignored">
      `),
    );
    expect(text).toBe(
      [
        '## Title',
        '',
        'Some bold and linked text.',
        '',
        '- One',
        '- Two',
        '  1. Nested',
        '',
        '> Quoted',
        '',
        '```',
        'let x = 1;',
        'let y = 2;',
        '```',
        '',
        '| A | B |',
        '| 1 | 2 |',
      ].join('\n'),
    );
  });
});

describe('ElementRegistry', () => {
  it('keeps IDs stable and forgets removed elements', () => {
    const registry = new ElementRegistry();
    const a = document.createElement('button');
    const b = document.createElement('button');
    document.body.append(a, b);
    const idA = registry.idFor(a);
    expect(registry.idFor(a)).toBe(idA);
    expect(registry.idFor(b)).toBe(idA + 1);
    expect(registry.resolve(idA)).toBe(a);

    a.remove();
    expect(registry.resolve(idA)).toBeUndefined();
    // Put back, it keeps its old ID.
    document.body.append(a);
    expect(registry.idFor(a)).toBe(idA);
    expect(registry.resolve(idA)).toBe(a);
  });
});
