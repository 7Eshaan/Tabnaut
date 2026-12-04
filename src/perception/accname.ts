/**
 * A fast, simplified version of the accessible name algorithm
 * (https://www.w3.org/TR/accname-1.2/). It covers the cases that matter for
 * choosing what to click: aria-labelledby, aria-label, <label>, alt, title,
 * placeholder and text content. Names are capped so huge clickable cards
 * don't blow the token budget.
 */
import { composedChildren, isElement, isText, shadowRootOf, squash, truncate } from './dom';
import { NAME_FROM_CONTENT } from './roles';

export const MAX_NAME = 100;

/** Stops collecting text once this many characters have been gathered. */
const COLLECT_LIMIT = MAX_NAME * 2;

function byId(element: Element, id: string): Element | null {
  const root = element.getRootNode() as Document | ShadowRoot;
  return root.getElementById?.(id) ?? element.ownerDocument.getElementById(id);
}

function labelledBy(element: Element): string {
  const ids = element.getAttribute('aria-labelledby');
  if (!ids) return '';
  return squash(
    ids
      .split(/\s+/)
      .map((id) => {
        const target = id ? byId(element, id) : null;
        return target ? textOf(target, true) : '';
      })
      .join(' '),
  );
}

function isHiddenForName(element: Element): boolean {
  if (element.getAttribute('aria-hidden') === 'true' || element.hasAttribute('hidden')) return true;
  const tag = element.localName;
  if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return true;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return style?.display === 'none' || style?.visibility === 'hidden';
}

/** Text an element contributes to a name, following aria-label, alt and SVG titles. */
function textOf(root: Element, includeHidden = false): string {
  const parts: string[] = [];
  let length = 0;

  const visit = (node: Node) => {
    if (length > COLLECT_LIMIT) return;
    if (isText(node)) {
      const text = node.data;
      if (text.trim()) {
        parts.push(text);
        length += text.length;
      }
      return;
    }
    if (!isElement(node)) return;
    if (node !== root && !includeHidden && isHiddenForName(node)) return;

    const label = node !== root ? node.getAttribute('aria-label')?.trim() : undefined;
    if (label) {
      parts.push(` ${label} `);
      length += label.length;
      return;
    }
    const tag = node.localName;
    if (tag === 'img' || (tag === 'input' && (node as HTMLInputElement).type === 'image')) {
      const alt = node.getAttribute('alt')?.trim();
      if (alt) parts.push(` ${alt} `);
      return;
    }
    if (tag === 'svg') {
      const title = node.querySelector('title')?.textContent?.trim();
      if (title) parts.push(` ${title} `);
      return;
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      // A field inside a label contributes its value, which reads oddly; skip it.
      return;
    }
    const block = node !== root && isBlock(node);
    if (block) parts.push(' ');
    for (const child of composedChildren(node)) visit(child);
    if (block) parts.push(' ');
  };

  visit(root);
  return squash(parts.join(''));
}

function isBlock(element: Element): boolean {
  const display = element.ownerDocument.defaultView?.getComputedStyle(element).display ?? '';
  return display !== '' && !display.startsWith('inline') && display !== 'contents';
}

function labelsText(element: Element): string {
  const labels = (element as HTMLInputElement).labels;
  if (!labels || labels.length === 0) return '';
  return squash(Array.from(labels, (label) => textOf(label)).join(' '));
}

const DEFAULT_BUTTON_LABELS: Record<string, string> = {
  submit: 'Submit',
  reset: 'Reset',
};

/** A best-effort name for an element with role `role`. */
export function accessibleName(element: Element, role: string): string {
  return truncate(computeName(element, role), MAX_NAME);
}

function computeName(element: Element, role: string): string {
  const fromLabelledBy = labelledBy(element);
  if (fromLabelledBy) return fromLabelledBy;
  const ariaLabel = squash(element.getAttribute('aria-label') ?? '');
  if (ariaLabel) return ariaLabel;

  const tag = element.localName;
  if (tag === 'input') {
    const input = element as HTMLInputElement;
    if (['submit', 'reset', 'button'].includes(input.type)) {
      return squash(input.value) || DEFAULT_BUTTON_LABELS[input.type] || '';
    }
    if (input.type === 'image') return squash(input.alt) || 'Submit';
  }
  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    const fromLabels = labelsText(element);
    if (fromLabels) return fromLabels;
  }
  if (tag === 'img' || tag === 'area') {
    const alt = squash(element.getAttribute('alt') ?? '');
    if (alt) return alt;
  }
  if (tag === 'fieldset') {
    const legend = element.querySelector(':scope > legend');
    if (legend) return textOf(legend);
  }
  if (tag === 'table') {
    const caption = (element as HTMLTableElement).caption;
    if (caption) return textOf(caption);
  }

  if (NAME_FROM_CONTENT.has(role)) {
    const fromContent = textOf(element);
    if (fromContent) return fromContent;
  }

  const title = squash(element.getAttribute('title') ?? '');
  if (title) return title;
  const placeholder = squash(
    element.getAttribute('placeholder') ?? element.getAttribute('aria-placeholder') ?? '',
  );
  if (placeholder) return placeholder;
  return '';
}

/**
 * When a control has no name, a hint from its markup, such as the icon it
 * shows or its field name. Better than nothing for icon-only buttons.
 */
export function nameHint(element: Element): string {
  const attributes = ['data-tooltip', 'data-title', 'data-testid', 'name', 'id'];
  for (const attribute of attributes) {
    const value = element.getAttribute(attribute)?.trim();
    if (value && value.length <= 40) return value;
  }
  const scope = shadowRootOf(element) ?? element;
  const use = scope.querySelector('svg use');
  const href = use?.getAttribute('href') ?? use?.getAttribute('xlink:href');
  if (href?.includes('#')) return href.slice(href.indexOf('#') + 1);
  const img = scope.querySelector('img[src]');
  const file = img?.getAttribute('src')?.split(/[?#]/)[0]?.split('/').pop();
  if (file) return file;
  return '';
}
