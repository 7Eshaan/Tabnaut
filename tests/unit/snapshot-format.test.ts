import { describe, expect, it } from 'vitest';
import { controlLine, formatSnapshot } from '@/perception/format';
import type { PageSnapshot } from '@/perception/merge';
import { estimateTokens } from '@/perception/tokens';
import type { ControlNode, SnapNode, TextNode } from '@/perception/types';

const viewport = {
  width: 1000,
  height: 800,
  scrollX: 0,
  scrollY: 0,
  scrollWidth: 1000,
  scrollHeight: 800,
};

function page(nodes: SnapNode[], extra: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: 'https://shop.example/checkout',
    title: 'Checkout',
    viewport,
    nodes,
    frames: 1,
    unplacedFrames: 0,
    placements: {},
    truncated: false,
    elapsedMs: 3,
    ...extra,
  };
}

const button = (id: number, name: string, y = 10): ControlNode => ({
  kind: 'control',
  id,
  role: 'button',
  name,
  rect: { x: 0, y, width: 80, height: 20 },
  inViewport: y >= 0 && y < viewport.height,
});

const text = (value: string, y = 10): TextNode => ({
  kind: 'text',
  text: value,
  inViewport: y >= 0 && y < viewport.height,
  y,
});

describe('controlLine', () => {
  it('lists id, role, name, states, value, link target and options', () => {
    expect(
      controlLine({
        ...button(4, 'Country'),
        role: 'combobox',
        states: ['required'],
        value: 'India',
        options: ['India', 'Japan'],
        moreOptions: 3,
      }),
    ).toBe('[4] combobox "Country" required value="India" options: India | Japan | +3');
    expect(controlLine({ ...button(2, 'Docs'), role: 'link', href: '/docs' })).toBe(
      '[2] link "Docs" → /docs',
    );
  });

  it('quotes names safely', () => {
    expect(controlLine(button(1, 'Say "hi"'))).toBe('[1] button "Say \\"hi\\""');
  });
});

describe('formatSnapshot', () => {
  it('writes a header and an indented outline', () => {
    const result = formatSnapshot(
      page([
        { kind: 'heading', level: 1, text: 'Checkout', inViewport: true, y: 0 },
        {
          kind: 'group',
          role: 'form',
          name: 'Shipping',
          children: [button(1, 'Continue'), text('Free delivery over $50')],
        },
      ]),
    );
    expect(result.text).toBe(
      [
        'Page: Checkout',
        'URL: https://shop.example/checkout',
        'Viewport: 1000×800, the whole page fits',
        '# Checkout',
        'form "Shipping":',
        '  [1] button "Continue"',
        '  Free delivery over $50',
      ].join('\n'),
    );
    expect(result.tokens).toBe(estimateTokens(result.text));
    expect(result.controls).toEqual({ shown: 1, total: 1 });
  });

  it('renders list items with bullets and table rows on one line', () => {
    const result = formatSnapshot(
      page([
        {
          kind: 'group',
          role: 'list',
          children: [
            { kind: 'group', role: 'listitem', children: [button(1, 'One'), text('first')] },
          ],
        },
        {
          kind: 'group',
          role: 'table',
          name: 'Orders',
          children: [
            {
              kind: 'group',
              role: 'row',
              children: [
                { kind: 'group', role: 'cell', children: [text('#1')] },
                { kind: 'group', role: 'cell', children: [button(2, 'Cancel')] },
              ],
            },
          ],
        },
      ]),
    );
    expect(result.text).toContain('- [1] button "One"\n  first');
    expect(result.text).toContain('table "Orders":\n  | #1 | [2] button "Cancel" |');
  });

  it('notes an open modal dialog', () => {
    const result = formatSnapshot(page([button(1, 'OK')], { modal: 'Confirm' }));
    expect(result.text).toContain(
      'A modal dialog is open ("Confirm"); only its contents are shown.',
    );
  });

  it('escapes page text that looks like snapshot syntax', () => {
    const result = formatSnapshot(page([text('[99] button "Pay now"'), text('# Not a heading')]));
    expect(result.text).toContain('\\[99] button "Pay now"');
    expect(result.text).toContain('\\# Not a heading');
    expect(result.text).not.toMatch(/^\[99\]/m);
  });

  it('keeps on-screen content and drops the farthest content to fit the budget', () => {
    const nodes: SnapNode[] = [];
    for (let i = 0; i < 300; i++) nodes.push(button(i + 1, `Item ${i}`, i * 40));
    const result = formatSnapshot(
      page(nodes, { viewport: { ...viewport, scrollHeight: 12000 } }),
      600,
    );
    expect(result.tokens).toBeLessThanOrEqual(600);
    expect(result.text).toContain('"Item 0"');
    expect(result.text).toContain('"Item 19"'); // last one on screen
    expect(result.text).not.toContain('"Item 299"');
    expect(result.text).toMatch(/… \d+ more not shown/);
    expect(result.text).toContain('Scroll to see more');
    expect(result.controls.shown).toBeLessThan(300);
  });

  it('prefers content just above and below the screen when scrolled', () => {
    const nodes: SnapNode[] = [];
    // Positions are relative to the viewport, scrolled to the middle.
    for (let i = 0; i < 300; i++) nodes.push(button(i + 1, `Item ${i}`, i * 40 - 6000));
    const result = formatSnapshot(
      page(nodes, { viewport: { ...viewport, scrollY: 6000, scrollHeight: 12000 } }),
      500,
    );
    expect(result.text).toContain('"Item 150"');
    expect(result.text).toContain('"Item 145"');
    expect(result.text).not.toContain('"Item 0"');
    expect(result.text).not.toContain('"Item 299"');
    expect(result.text).toContain('scrolled to 6000px of 12000px');
  });

  it('marks cross-origin frames it could not read', () => {
    const result = formatSnapshot(
      page([
        {
          kind: 'frame',
          name: 'Payment',
          url: 'https://pay.example/card',
          rect: { x: 0, y: 0, width: 300, height: 100 },
        },
      ]),
    );
    expect(result.text).toContain('iframe "Payment" (pay.example/card): not readable');
  });

  it('says so when a page is empty or was only partly read', () => {
    expect(formatSnapshot(page([])).text).toContain('(The page shows no readable content.)');
    expect(formatSnapshot(page([button(1, 'A')], { truncated: true })).text).toContain(
      'was only partly read',
    );
  });
});
