/** Helpers for walking the page as it is rendered: through shadow roots, slots and frames. */

interface ChromeDom {
  openOrClosedShadowRoot?: (element: Element) => ShadowRoot | null;
}

/**
 * The element's shadow root, including closed ones. Content scripts can see
 * closed roots through `chrome.dom` in Chrome and `openOrClosedShadowRoot`
 * in Firefox; ordinary pages cannot.
 */
export function shadowRootOf(element: Element): ShadowRoot | null {
  if (element.shadowRoot) return element.shadowRoot;
  try {
    const chromeDom = (globalThis as { chrome?: { dom?: ChromeDom } }).chrome?.dom;
    if (chromeDom?.openOrClosedShadowRoot) return chromeDom.openOrClosedShadowRoot(element);
    const firefox = (element as Element & { openOrClosedShadowRoot?: ShadowRoot | null })
      .openOrClosedShadowRoot;
    return firefox ?? null;
  } catch {
    return null;
  }
}

/** Children in rendering order: a host's shadow tree, a slot's assigned nodes. */
export function composedChildren(node: Node): Iterable<Node> {
  if (isElement(node)) {
    const element = node;
    const root = shadowRootOf(element);
    if (root) return root.childNodes;
    if (element.localName === 'slot') {
      const assigned = (element as HTMLSlotElement).assignedNodes({ flatten: true });
      return assigned.length > 0 ? assigned : element.childNodes;
    }
  }
  return node.childNodes;
}

/**
 * `instanceof Element` fails across frames (each has its own constructors),
 * so check the node type instead.
 */
export function isElement(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE;
}

export function isText(node: Node): node is Text {
  return node.nodeType === Node.TEXT_NODE;
}

/**
 * The same-origin document inside an iframe, or null when it is cross-origin
 * (or not loaded yet).
 */
export function frameDocument(frame: HTMLIFrameElement | HTMLFrameElement): Document | null {
  try {
    return frame.contentDocument;
  } catch {
    return null;
  }
}

/**
 * The middle of the element's first visible box (an inline element that wraps
 * has several), in its own frame's viewport and kept inside it: where a click
 * lands, and where the agent's pointer goes.
 */
export function visibleCenter(element: Element): { x: number; y: number } {
  const win = element.ownerDocument.defaultView;
  const width = win?.innerWidth ?? 0;
  const height = win?.innerHeight ?? 0;
  const boxes = [...element.getClientRects()].filter((box) => box.width > 0 && box.height > 0);
  const box =
    boxes.find((candidate) => candidate.bottom > 0 && candidate.top < height) ??
    boxes[0] ??
    element.getBoundingClientRect();
  return {
    x: Math.min(Math.max(box.left + box.width / 2, 0), Math.max(width - 1, 0)),
    y: Math.min(Math.max(box.top + box.height / 2, 0), Math.max(height - 1, 0)),
  };
}

/** Offset of `doc`'s viewport inside the top document of this walk. */
export function frameOffset(doc: Document, rootDoc: Document): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let current: Document = doc;
  while (current !== rootDoc) {
    const frame = current.defaultView?.frameElement;
    if (!frame) break;
    const rect = frame.getBoundingClientRect();
    x += rect.left + frame.clientLeft;
    y += rect.top + frame.clientTop;
    current = frame.ownerDocument;
  }
  return { x, y };
}

/** The element with focus, looking inside shadow roots and same-origin frames. */
export function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  for (;;) {
    if (!active) return null;
    const root = shadowRootOf(active);
    if (root?.activeElement) {
      active = root.activeElement;
      continue;
    }
    if (active.localName === 'iframe' || active.localName === 'frame') {
      const inner = frameDocument(active as HTMLIFrameElement);
      if (inner?.activeElement && inner.activeElement !== inner.body) {
        active = inner.activeElement;
        continue;
      }
    }
    return active;
  }
}

/** Collapses runs of whitespace and trims. */
export function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
