/**
 * Finding where to act on an element: bringing it into view, the point a
 * click lands on, what covers it, and a short description for messages.
 * Shared by the actions (`act.ts`), the gestures (`gestures.ts`) and the
 * safety facts (`facts.ts`). Runs in the content script.
 */
import { shadowRootOf, squash, truncate, visibleCenter } from './dom';
import type { TargetPoint } from './types';

/** Inputs that are buttons: Enter and Space press them. */
export const BUTTON_INPUTS = /^(submit|image|button|reset)$/;

/** A short description of an element for messages: `button "Save"`. */
export function describeElement(element: Element): string {
  const role = element.getAttribute('role') ?? element.localName;
  const input = element.localName === 'input' ? (element as HTMLInputElement) : null;
  const label =
    element.getAttribute('aria-label') ||
    (input && BUTTON_INPUTS.test(input.type) ? input.value : '') ||
    input?.placeholder ||
    element.textContent ||
    element.getAttribute('title') ||
    '';
  const name = truncate(squash(label), 40);
  return name ? `${role} "${name}"` : role;
}

/** Whether `inner` is `outer` or inside it, looking through shadow roots. */
export function composedContains(outer: Element, inner: Node | null): boolean {
  let node: Node | null = inner;
  while (node) {
    if (node === outer) return true;
    node = node.parentNode ?? (node as ShadowRoot).host ?? null;
  }
  return false;
}

/** The element at a point of `doc`'s viewport, looking inside shadow roots. */
export function deepElementFromPoint(doc: Document, x: number, y: number): Element | null {
  let hit = doc.elementFromPoint(x, y);
  for (let depth = 0; hit && depth < 20; depth++) {
    const root = shadowRootOf(hit);
    const inner = root?.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function inView(rect: DOMRect, win: Window): boolean {
  return (
    rect.top >= 0 &&
    rect.left >= 0 &&
    rect.bottom <= win.innerHeight &&
    rect.right <= win.innerWidth
  );
}

/** Scrolls the element to the middle of its frame's viewport, unless it's all in view already. */
export function bringIntoView(element: Element): void {
  const win = element.ownerDocument.defaultView ?? window;
  if (!inView(element.getBoundingClientRect(), win)) {
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }
}

/** Scrolls the element just into view (the least scrolling), unless it's all in view already. */
export function bringNear(element: Element): void {
  const win = element.ownerDocument.defaultView ?? window;
  if (!inView(element.getBoundingClientRect(), win)) {
    element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }
}

/** Whether input at a point where `hit` is reaches `element`: it is it, is in it, or labels it. */
export function reaches(element: Element, hit: Element | null): boolean {
  const label = hit?.closest('label') as HTMLLabelElement | null;
  return (
    !hit ||
    composedContains(element, hit) ||
    composedContains(hit, element) ||
    (label !== null && label.control === element)
  );
}

/** Scrolls the element into view if needed and returns a point on it, in its own frame. */
export function targetPoint(element: Element): TargetPoint {
  bringIntoView(element);
  const { x, y } = visibleCenter(element);
  const point: TargetPoint = { x: Math.round(x), y: Math.round(y) };
  const hit = deepElementFromPoint(element.ownerDocument, x, y);
  if (!reaches(element, hit) && hit) point.covered = describeElement(hit);
  return point;
}

/** Focuses what a press on `element` would focus: it, or the control around it. */
export function focusFor(element: Element): void {
  const focusable = (element as HTMLElement).closest?.(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]',
  ) as HTMLElement | null;
  focusable?.focus({ preventScroll: true });
}

export function isDisabled(element: Element): boolean {
  return (
    (element as HTMLButtonElement).disabled === true ||
    element.closest('fieldset:disabled') !== null ||
    element.getAttribute('aria-disabled') === 'true'
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
