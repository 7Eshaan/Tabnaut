/**
 * Script-made versions of what a person does with a mouse: clicks (left,
 * right, double), hovering, dragging (with pointer events, or the browser's
 * drag and drop), dropping files, and finding what's at a point. Used where
 * Chrome's debugger can't send real input: in Firefox, with full control off,
 * and for the few things real input can't do (files). See `act.ts`.
 *
 * Script-made events have `isTrusted: false`, and they can't trigger CSS
 * `:hover`; most pages work with them anyway.
 */
import { frameDocument, frameOffset, shadowRootOf } from './dom';
import { deepElementFromPoint, describeElement, focusFor, sleep } from './targets';
import type {
  ActionResult,
  FrameBox,
  FrameMatch,
  PointHit,
  UploadFile,
  ViewportPoint,
} from './types';

export type Button = 'left' | 'right' | 'middle';

const BUTTON_CODE: Record<Button, number> = { left: 0, middle: 1, right: 2 };
const BUTTON_MASK: Record<Button, number> = { left: 1, middle: 4, right: 2 };
/** Steps a drag moves through, so drag libraries see the pointer travel. */
const DRAG_STEPS = 10;

const fail = (message: string): ActionResult => ({ ok: false, message, changed: false });

function mouseInit(at: ViewportPoint, button: Button = 'left') {
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: at.x,
    clientY: at.y,
    button: BUTTON_CODE[button],
  };
}

const pointerInit = (init: ReturnType<typeof mouseInit>) => ({
  ...init,
  pointerId: 1,
  pointerType: 'mouse',
  isPrimary: true,
});

/** The element and its ancestors, outermost first, through shadow roots. */
function chain(element: Element): Element[] {
  const out: Element[] = [];
  for (let node: Node | null = element; node; ) {
    if (node.nodeType === Node.ELEMENT_NODE) out.unshift(node as Element);
    node = node.parentNode ?? (node as ShadowRoot).host ?? null;
  }
  return out;
}

/** The element the pointer is over now, per document (so leaving it can be reported). */
const hovered = new WeakMap<Document, WeakRef<Element>>();

/**
 * Moves the pointer onto `element`: out of and leaving what it was over,
 * then over, entering (each ancestor not already entered) and moving.
 */
export function dispatchHover(element: Element, at: ViewportPoint): void {
  const doc = element.ownerDocument;
  const base = mouseInit(at);
  const previous = hovered.get(doc)?.deref();
  const now = chain(element);
  if (previous && previous !== element && previous.isConnected) {
    previous.dispatchEvent(new PointerEvent('pointerout', pointerInit(base)));
    previous.dispatchEvent(new MouseEvent('mouseout', base));
    const leaving = chain(previous).filter((node) => !now.includes(node));
    for (const node of leaving.reverse()) {
      const init = { ...base, bubbles: false };
      node.dispatchEvent(new PointerEvent('pointerleave', pointerInit(init)));
      node.dispatchEvent(new MouseEvent('mouseleave', init));
    }
  }
  const before = previous?.isConnected ? chain(previous) : [];
  element.dispatchEvent(new PointerEvent('pointerover', pointerInit(base)));
  element.dispatchEvent(new MouseEvent('mouseover', base));
  for (const node of now.filter((entry) => !before.includes(entry))) {
    const init = { ...base, bubbles: false };
    node.dispatchEvent(new PointerEvent('pointerenter', pointerInit(init)));
    node.dispatchEvent(new MouseEvent('mouseenter', init));
  }
  element.dispatchEvent(new PointerEvent('pointermove', pointerInit(base)));
  element.dispatchEvent(new MouseEvent('mousemove', base));
  hovered.set(doc, new WeakRef(element));
}

/**
 * The events of one click (or a double click) at a point on `element`, with
 * any button: a right click ends with `contextmenu`, a double with `dblclick`.
 */
export function dispatchClick(
  element: Element,
  at: ViewportPoint,
  { button = 'left', count = 1 }: { button?: Button; count?: number } = {},
): void {
  dispatchHover(element, at);
  for (let click = 1; click <= count; click++) {
    const base = { ...mouseInit(at, button), detail: click };
    const down = element.dispatchEvent(
      new PointerEvent('pointerdown', { ...pointerInit(base), buttons: BUTTON_MASK[button] }),
    );
    const mouseDown =
      down &&
      element.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: BUTTON_MASK[button] }));
    // A real mousedown focuses the element; an untrusted one doesn't.
    if (mouseDown && click === 1) focusFor(element);
    element.dispatchEvent(new PointerEvent('pointerup', pointerInit(base)));
    element.dispatchEvent(new MouseEvent('mouseup', base));
    if (button === 'left') element.dispatchEvent(new MouseEvent('click', base));
    else if (button === 'middle') element.dispatchEvent(new MouseEvent('auxclick', base));
  }
  if (button === 'left' && count >= 2) {
    element.dispatchEvent(new MouseEvent('dblclick', { ...mouseInit(at), detail: 2 }));
  }
  if (button === 'right') {
    element.dispatchEvent(new MouseEvent('contextmenu', { ...mouseInit(at, 'right'), detail: 1 }));
  }
}

/**
 * Drags `source` from `from` to `to` (points in its document's viewport).
 * Elements marked `draggable` get the browser's drag-and-drop events, with a
 * shared DataTransfer; others get the pointer and mouse events that drag
 * libraries listen for, sent to the source as if it held the pointer.
 */
export async function dragByEvents(
  source: Element,
  from: ViewportPoint,
  to: ViewportPoint,
): Promise<ActionResult> {
  const doc = source.ownerDocument;
  const draggable = source.closest('[draggable="true"]');
  const target = deepElementFromPoint(doc, to.x, to.y);
  const where = target ? describeElement(target) : 'the page';
  if (draggable) {
    const data = new DataTransfer();
    const fire = (element: Element, type: string, at: ViewportPoint) =>
      element.dispatchEvent(new DragEvent(type, { ...mouseInit(at), dataTransfer: data }));
    if (!fire(draggable, 'dragstart', from)) {
      return fail(`The page didn't let ${describeElement(draggable)} be dragged.`);
    }
    fire(draggable, 'drag', from);
    if (target) {
      fire(target, 'dragenter', to);
      // A drop is allowed only where the page cancels dragover.
      const allowed = !fire(target, 'dragover', to);
      if (allowed) fire(target, 'drop', to);
      fire(draggable, 'dragend', to);
      return allowed
        ? {
            ok: true,
            message: `Dragged ${describeElement(draggable)} onto ${where}.`,
            changed: true,
          }
        : fail(`${where} doesn't accept the drop.`);
    }
    fire(draggable, 'dragend', to);
    return fail('There is nothing at the drop point.');
  }

  dispatchHover(source, from);
  const press = mouseInit(from);
  source.dispatchEvent(new PointerEvent('pointerdown', { ...pointerInit(press), buttons: 1 }));
  source.dispatchEvent(new MouseEvent('mousedown', { ...press, buttons: 1 }));
  for (let step = 1; step <= DRAG_STEPS; step++) {
    const at = {
      x: from.x + ((to.x - from.x) * step) / DRAG_STEPS,
      y: from.y + ((to.y - from.y) * step) / DRAG_STEPS,
    };
    const move = mouseInit(at);
    source.dispatchEvent(new PointerEvent('pointermove', { ...pointerInit(move), buttons: 1 }));
    source.dispatchEvent(new MouseEvent('mousemove', { ...move, buttons: 1 }));
    // Let the page draw between moves, as it would for a hand on a mouse.
    await sleep(16);
  }
  const release = mouseInit(to);
  source.dispatchEvent(new PointerEvent('pointerup', pointerInit(release)));
  source.dispatchEvent(new MouseEvent('mouseup', release));
  return { ok: true, message: `Dragged ${describeElement(source)} to ${where}.`, changed: false };
}

/** The file input an upload goes to: the element, the one its label is for, or one inside or near it. */
export function fileInputFor(element: Element): HTMLInputElement | null {
  const isFile = (candidate: Element | null | undefined): candidate is HTMLInputElement =>
    candidate?.localName === 'input' && (candidate as HTMLInputElement).type === 'file';
  if (isFile(element)) return element;
  if (element.localName === 'label') {
    const control = (element as HTMLLabelElement).control;
    if (isFile(control)) return control;
  }
  const root = shadowRootOf(element);
  const inside =
    root?.querySelector('input[type="file"]') ?? element.querySelector('input[type="file"]');
  if (isFile(inside)) return inside;
  // A styled button next to a hidden input: the only file input in its form or section.
  const area = element.closest('form, section, fieldset, [role="dialog"], dialog');
  const near = area?.querySelectorAll('input[type="file"]');
  if (near?.length === 1 && isFile(near[0])) return near[0];
  return null;
}

function toFile(file: UploadFile): File {
  const bytes = Uint8Array.from(atob(file.data), (char) => char.charCodeAt(0));
  return new File([bytes], file.name, { type: file.type || 'application/octet-stream' });
}

const size = (file: File) => `${file.name} (${file.size.toLocaleString('en')} bytes)`;

/**
 * Gives the files the user chose to the file input `element` stands for, as
 * if picked in the browser's file dialog; or, with no file input, drops them
 * on the element, as a drop zone expects.
 */
export function setFiles(element: Element, uploads: readonly UploadFile[]): ActionResult {
  const files = uploads.map(toFile);
  if (files.length === 0) return fail('No file was chosen.');
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  const input = fileInputFor(element);
  if (input) {
    if (input.disabled) return fail(`${describeElement(input)} is disabled.`);
    if (files.length > 1 && !input.multiple)
      return fail(`${describeElement(input)} takes one file.`);
    input.files = data.files;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      ok: true,
      message: `Chose ${files.map(size).join(', ')} for ${describeElement(element)}.`,
      changed: true,
    };
  }
  const center = element.getBoundingClientRect();
  const at = { x: center.left + center.width / 2, y: center.top + center.height / 2 };
  const fire = (type: string) =>
    element.dispatchEvent(new DragEvent(type, { ...mouseInit(at), dataTransfer: data }));
  fire('dragenter');
  if (fire('dragover')) {
    return fail(`${describeElement(element)} isn't a file input or a place to drop files.`);
  }
  fire('drop');
  return {
    ok: true,
    message: `Dropped ${files.map(size).join(', ')} onto ${describeElement(element)}.`,
    changed: true,
  };
}

/**
 * What is at a point of `doc`'s viewport, looking into shadow roots and
 * same-origin frames. A frame from another site can't be looked into here.
 */
export function elementAt(doc: Document, at: ViewportPoint): Element | 'frame' | null {
  let current = doc;
  let x = at.x;
  let y = at.y;
  for (let depth = 0; depth < 10; depth++) {
    const hit = deepElementFromPoint(current, x, y);
    if (!hit) return null;
    if (hit.localName !== 'iframe' && hit.localName !== 'frame') return hit;
    const inner = frameDocument(hit as HTMLIFrameElement);
    if (!inner) return 'frame';
    const box = hit.getBoundingClientRect();
    x -= box.left + hit.clientLeft;
    y -= box.top + hit.clientTop;
    current = inner;
  }
  return null;
}

/** `elementAt`, for the panel: the element's ID (given one if it has none). */
export function hitAt(
  doc: Document,
  at: ViewportPoint,
  idFor: (element: Element) => number,
): PointHit {
  const hit = elementAt(doc, at);
  if (hit === 'frame') return { found: false, reason: 'frame' };
  if (!hit) return { found: false, reason: 'nothing' };
  return { found: true, id: idFor(hit), target: describeElement(hit) };
}

/** Every iframe in `doc`, its shadow roots and its same-origin frames, with each one's document. */
function* framesIn(doc: Document): Generator<HTMLIFrameElement> {
  const roots: Array<Document | ShadowRoot> = [doc];
  while (roots.length > 0) {
    const root = roots.shift() as Document | ShadowRoot;
    for (const element of root.querySelectorAll('*')) {
      const shadow = shadowRootOf(element);
      if (shadow) roots.push(shadow);
      if (element.localName !== 'iframe' && element.localName !== 'frame') continue;
      yield element as HTMLIFrameElement;
      const inner = frameDocument(element as HTMLIFrameElement);
      if (inner) roots.push(inner);
    }
  }
}

const withoutHash = (url: string) => url.split('#')[0] ?? url;
const near = (a: number, b: number) => Math.abs(a - b) <= 2;

/**
 * Where a child frame's viewport starts in `doc`'s viewport, found as the
 * page reader matched it (by frame ID in Firefox, else by address and size),
 * after scrolling it into view. `inner` is the point to act on inside the
 * frame: something on top of the frame there is reported as covering it.
 */
export function frameBox(
  doc: Document,
  match: FrameMatch,
  inner: ViewportPoint,
  frameIdOf?: (frame: Element) => number | undefined,
): FrameBox {
  const all = [...framesIn(doc)];
  const byId =
    match.frameId === undefined
      ? undefined
      : all.find((frame) => frameIdOf?.(frame) === match.frameId);
  const sameSize = (frame: HTMLIFrameElement) =>
    near(frame.clientWidth, match.width) && near(frame.clientHeight, match.height);
  const byUrl = all.filter((frame) => withoutHash(frame.src) === withoutHash(match.url));
  const frame = byId ?? byUrl.find(sameSize) ?? byUrl[0] ?? all.filter(sameSize)[0];
  if (!frame) return { found: false };
  frame.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const box = frame.getBoundingClientRect();
  const offset = frameOffset(frame.ownerDocument, doc);
  const x = Math.round(offset.x + box.left + frame.clientLeft);
  const y = Math.round(offset.y + box.top + frame.clientTop);
  // A frame from another site shows as 'frame'; an element there means something covers it.
  const hit = elementAt(doc, { x: x + inner.x, y: y + inner.y });
  return hit && hit !== 'frame'
    ? { found: true, x, y, covered: describeElement(hit) }
    : { found: true, x, y };
}
