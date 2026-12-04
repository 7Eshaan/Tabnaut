/**
 * Text that is in the page but can't be seen: a common way to plant
 * instructions for AI agents ("white text on a white background"). The
 * snapshot already skips `display: none`, `visibility: hidden`, `opacity: 0`,
 * `aria-hidden` and off-page content; these catch the tricks that remain.
 *
 * Screen-reader-only text (the "sr-only" clip pattern) is kept on purpose:
 * people using assistive technology read it, so it is part of the page.
 */

/** Fonts smaller than this many pixels can't be read. */
const MIN_FONT_PX = 3;
/** Colours closer than this (0–255 per channel, summed) look the same. */
const SAME_COLOUR = 24;

export type Rgba = [number, number, number, number];
/** Backdrop colours already worked out, per element (one walk's worth). */
export type BackdropCache = Map<Element, Rgba | null>;

/** Parses the `rgb()`/`rgba()` strings that getComputedStyle returns. */
export function parseColour(value: string): Rgba | null {
  if (value === 'transparent') return [0, 0, 0, 0];
  const match = /^rgba?\(([^)]+)\)$/.exec(value.trim());
  if (!match) return null;
  const parts = (match[1] as string)
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number.parseFloat);
  if (parts.length < 3 || parts.some(Number.isNaN)) return null;
  const [r, g, b, a = 1] = parts as [number, number, number, number?];
  return [r, g, b, a];
}

/**
 * The colour painted behind `element`: the nearest ancestor with an opaque
 * background colour, or white. Returns null when a background image is in the
 * way, since the text may be readable against it.
 */
function backdropOf(element: Element, cache?: BackdropCache): Rgba | null {
  const cached = cache?.get(element);
  if (cached !== undefined) return cached;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  let result: Rgba | null;
  if (!style || (style.backgroundImage && style.backgroundImage !== 'none')) {
    result = null;
  } else {
    const colour = parseColour(style.backgroundColor);
    if (colour && colour[3] >= 0.9) result = colour;
    else if (colour && colour[3] > 0)
      result = null; // Translucent: can't tell reliably.
    else {
      const parent =
        element.parentElement ??
        ((element.getRootNode() as Partial<ShadowRoot>).host as Element | undefined) ??
        null;
      // The top of the document paints the canvas: white, unless the page
      // asks for a dark scheme, where the browser's choice can't be known here.
      result = parent
        ? backdropOf(parent, cache)
        : style.colorScheme?.includes('dark')
          ? null
          : [255, 255, 255, 1];
    }
  }
  cache?.set(element, result);
  return result;
}

/** Why text styled with `style` (on `element`) can't be seen, or null if it can. */
export function invisibleTextReason(
  element: Element,
  style: CSSStyleDeclaration,
  cache?: BackdropCache,
): string | null {
  const size = Number.parseFloat(style.fontSize);
  if (!Number.isNaN(size) && size < MIN_FONT_PX) return 'tiny font';
  const colour = parseColour(style.color);
  if (!colour) return null;
  if (colour[3] === 0) return 'transparent text';
  if (colour[3] < 0.9) return null;
  const backdrop = backdropOf(element, cache);
  if (!backdrop) return null;
  const distance =
    Math.abs(colour[0] - backdrop[0]) +
    Math.abs(colour[1] - backdrop[1]) +
    Math.abs(colour[2] - backdrop[2]);
  return distance < SAME_COLOUR ? 'same colour as the background' : null;
}

/** Whether an element hides itself and its contents from sight. */
export function hidesContent(style: CSSStyleDeclaration): boolean {
  return (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.opacity === '0' ||
    style.contentVisibility === 'hidden'
  );
}

/**
 * Whether a positioned or transformed element sits entirely off the page
 * (above or left of the document), where no one can scroll to it: the
 * `left: -9999px` trick.
 */
export function placedOffPage(element: Element, style: CSSStyleDeclaration): boolean {
  const moved =
    style.position === 'absolute' || style.position === 'fixed' || style.transform !== 'none';
  if (!moved) return false;
  const view = element.ownerDocument.defaultView;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.right + (view?.scrollX ?? 0) <= 0 || rect.bottom + (view?.scrollY ?? 0) <= 0;
}
