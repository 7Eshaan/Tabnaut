/**
 * Page actions, run in the content script's isolated world. Each action finds
 * its element by temporary ID, acts the way a person would (scroll into view,
 * pointer events, typing through the editor), then waits for the page to
 * settle and reports what visibly changed. That report is how the agent
 * checks that an action worked.
 *
 * Events dispatched from a content script are untrusted (`isTrusted` is
 * false). Most sites accept them. In Chrome, full control sends real input
 * through the debugger instead (see `src/page/full-control.ts`), with
 * `prepare`, `observe` and `settle` from here.
 */
import { findModal, isSensitive } from './collect';
import { deepActiveElement, frameOffset, shadowRootOf, squash, truncate } from './dom';
import { dispatchClick, dispatchHover, dragByEvents, elementAt, setFiles } from './gestures';
import { chordLabel, type KeyChord, parseKeyChord } from './keys';
import type { ElementRegistry } from './registry';
import {
  BUTTON_INPUTS,
  bringIntoView,
  bringNear,
  deepElementFromPoint,
  describeElement,
  isDisabled,
  reaches,
  sleep,
  targetPoint,
} from './targets';
import type { ActionResult, KeyEffect, PageAction, TargetPoint, ViewportPoint } from './types';

export { bringIntoView, describeElement };

/** Quiet time (no DOM changes) that counts as settled, and the longest wait. */
const QUIET_MS = 150;
const MIN_WAIT_MS = 120;
const MAX_WAIT_MS = 1500;
/** How long to wait for a loading indicator the step brought up to go away. */
const BUSY_WAIT_MS = 6000;

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'email',
  'url',
  'tel',
  'number',
  'password',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
]);

type Editable = HTMLInputElement | HTMLTextAreaElement;

const fail = (message: string): ActionResult => ({ ok: false, message, changed: false });

/** Element state that events can change without touching attributes. */
function stateOf(element: Element | null): string {
  if (!element) return '';
  const input = element as HTMLInputElement & HTMLSelectElement;
  return [
    input.checked,
    input.value,
    input.selectedIndex,
    (element as HTMLDetailsElement).open,
    element.getAttribute('aria-expanded'),
    element.getAttribute('aria-pressed'),
    element.getAttribute('aria-checked'),
    element.getAttribute('aria-selected'),
  ].join('|');
}

function stateWords(element: Element): string[] {
  const words: string[] = [];
  const input = element as HTMLInputElement;
  if (input.localName === 'input' && (input.type === 'checkbox' || input.type === 'radio')) {
    words.push(input.checked ? 'checked' : 'unchecked');
  }
  const expanded = element.getAttribute('aria-expanded');
  if (expanded) words.push(expanded === 'true' ? 'expanded' : 'collapsed');
  const pressed = element.getAttribute('aria-pressed');
  if (pressed) words.push(pressed === 'true' ? 'pressed' : 'not pressed');
  const checked = element.getAttribute('aria-checked');
  if (checked) words.push(checked === 'true' ? 'checked' : 'unchecked');
  if (element.localName === 'details') {
    words.push((element as HTMLDetailsElement).open ? 'open' : 'closed');
  }
  return words;
}

/**
 * Loading indicators showing on the page: regions marked `aria-busy`, and
 * progress bars with no value (spinners).
 */
export function busyIndicators(doc: Document): Element[] {
  const found = doc.querySelectorAll(
    '[aria-busy="true"], [role="progressbar"]:not([aria-valuenow])',
  );
  return [...found].filter(
    (element) => element.checkVisibility?.({ visibilityProperty: true }) ?? true,
  );
}

const isOurs = (node: Node) => (node as Element).localName?.startsWith('tabnaut-') ?? false;

/** Watches the page across an action and summarises what changed. */
export class ChangeWatch {
  readonly #doc: Document;
  readonly #target: Element | null;
  readonly #observer: MutationObserver;
  readonly #url: string;
  readonly #state: string;
  readonly #focus: Element | null;
  readonly #modal: Element | null;
  readonly #scroll: string;
  #mutations = 0;
  #added = 0;
  #removed = 0;
  #last = 0;
  /** Loading indicators already showing before the step (some pages always show one). */
  readonly #busyBefore: Set<Element>;

  constructor(doc: Document, target: Element | null) {
    this.#doc = doc;
    this.#target = target;
    this.#busyBefore = new Set(busyIndicators(doc));
    this.#url = doc.location.href;
    this.#state = stateOf(target);
    this.#focus = deepActiveElement(doc);
    this.#modal = findModal(doc);
    this.#scroll = this.#scrollKey();
    this.#observer = new MutationObserver((records) => {
      for (const record of records) {
        // Ignore our own overlays.
        if (isOurs(record.target)) continue;
        const nodes = [...record.addedNodes, ...record.removedNodes];
        if (nodes.length > 0 && nodes.every(isOurs)) continue;
        this.#mutations++;
        this.#added += record.addedNodes.length;
        this.#removed += record.removedNodes.length;
      }
      this.#last = performance.now();
    });
    const options = { subtree: true, childList: true, attributes: true, characterData: true };
    this.#observer.observe(doc.documentElement, options);
    // Changes inside shadow roots and same-origin frames aren't seen from the document.
    const roots = new Set<Node>();
    for (let node: Node | null = target; node; ) {
      const root = node.getRootNode();
      if (root !== doc && !roots.has(root)) {
        roots.add(root);
        this.#observer.observe(root, options);
      }
      node = (root as ShadowRoot).host ?? (root as Document).defaultView?.frameElement ?? null;
      if (root === doc) break;
    }
  }

  #scrollKey(): string {
    const win = this.#doc.defaultView;
    return win ? `${Math.round(win.scrollX)},${Math.round(win.scrollY)}` : '';
  }

  /**
   * Waits until the DOM has been quiet for a moment (or a time limit), and
   * then while a loading indicator the step brought up is still showing
   * (`aria-busy`, a spinner), up to a longer limit.
   */
  async settle(): Promise<void> {
    const start = performance.now();
    this.#last = Math.max(this.#last, start);
    await sleep(MIN_WAIT_MS);
    while (performance.now() - start < MAX_WAIT_MS) {
      if (performance.now() - this.#last >= QUIET_MS) break;
      await sleep(50);
    }
    const loading = () =>
      busyIndicators(this.#doc).some((element) => !this.#busyBefore.has(element));
    if (!loading()) return;
    while (performance.now() - start < BUSY_WAIT_MS && loading()) await sleep(100);
    // Then let what it loaded finish drawing.
    const done = performance.now();
    while (performance.now() - done < MAX_WAIT_MS) {
      if (performance.now() - this.#last >= QUIET_MS) break;
      await sleep(50);
    }
  }

  /**
   * Stops watching and describes the changes. `moved` means what the agent
   * saw before is gone: another address, a dialog opened or closed, or
   * content removed, so IDs it chose earlier may now point somewhere else.
   */
  finish(): { changed: boolean; effects: string[]; moved: boolean } {
    this.#observer.takeRecords();
    this.#observer.disconnect();
    const effects: string[] = [];
    const url = this.#doc.location.href;
    if (url !== this.#url) effects.push(`The address changed to ${url}.`);
    const modal = findModal(this.#doc);
    if (modal && modal !== this.#modal) effects.push(`A dialog opened: ${describeElement(modal)}.`);
    if (!modal && this.#modal) effects.push('The dialog closed.');
    const target = this.#target;
    const stateChanged = target !== null && stateOf(target) !== this.#state;
    if (target && !target.isConnected) {
      effects.push('The element is no longer on the page.');
    } else if (target && stateChanged) {
      const words = stateWords(target);
      if (words.length) effects.push(`It is now ${words.join(', ')}.`);
    }
    // Focus moving to the target itself is our own doing (see focusFor), not an effect.
    const focus = deepActiveElement(this.#doc);
    const focusChanged = focus !== this.#focus && focus !== target;
    if (this.#mutations > 0 && effects.length === 0) {
      effects.push(
        this.#added + this.#removed > 0
          ? `The page updated (${this.#added} added, ${this.#removed} removed).`
          : 'The page updated.',
      );
    }
    const scrolled = this.#scrollKey() !== this.#scroll;
    const changed =
      effects.length > 0 || stateChanged || focusChanged || scrolled || this.#mutations > 0;
    const moved =
      url !== this.#url ||
      modal !== this.#modal ||
      (target !== null && !target.isConnected) ||
      this.#removed > 0;
    return { changed, effects, moved };
  }
}

/** The text field an action should type into: the element, its label's control, or one inside it. */
export function editableIn(element: Element): Editable | HTMLElement | null {
  const editable = (candidate: Element | null | undefined) => {
    if (!candidate) return null;
    if (candidate.localName === 'textarea') return candidate as HTMLTextAreaElement;
    if (candidate.localName === 'input') {
      const input = candidate as HTMLInputElement;
      return TEXT_INPUT_TYPES.has(input.type) ? input : null;
    }
    if ((candidate as HTMLElement).isContentEditable) return candidate as HTMLElement;
    return null;
  };
  const direct = editable(element);
  if (direct) return direct;
  if (element.localName === 'label') return editable((element as HTMLLabelElement).control);
  const selector = 'input, textarea, [contenteditable=""], [contenteditable="true"]';
  const root = shadowRootOf(element);
  return editable(root?.querySelector(selector) ?? element.querySelector(selector));
}

/** Sets a form control's value through the native setter, so frameworks notice the change. */
function setNativeValue(element: Editable | HTMLSelectElement, value: string): void {
  let proto: object | null = Object.getPrototypeOf(element);
  while (proto) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(element, value);
      return;
    }
    proto = Object.getPrototypeOf(proto);
  }
  element.value = value;
}

function fire(element: Element, type: 'input' | 'change', data?: string): void {
  const event =
    type === 'input'
      ? new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertText',
          data: data ?? null,
        })
      : new Event('change', { bubbles: true });
  element.dispatchEvent(event);
}

function insertText(doc: Document, text: string): boolean {
  try {
    return text === ''
      ? doc.execCommand('delete', false)
      : doc.execCommand('insertText', false, text);
  } catch {
    return false;
  }
}

/** The field `type` goes to: the element's text field, or the focused one; or why it can't. */
export function fieldToType(
  doc: Document,
  element: Element | null,
): Editable | HTMLElement | string {
  const target = element ?? deepActiveElement(doc);
  if (!target || target === doc.body) {
    return 'Nothing has focus to type into. Give the ID of the field to type into.';
  }
  const field = editableIn(target);
  if (!field) {
    return `${describeElement(target)} isn't a text field. Use click for buttons and checkboxes, select for dropdowns.`;
  }
  if (isSensitive(field)) {
    return 'Tabnaut never types into password, payment or one-time-code fields. Ask the user to fill this one in.';
  }
  if (isDisabled(field) || (field as HTMLInputElement).readOnly) {
    return `${describeElement(field)} can't be edited right now.`;
  }
  return field;
}

/**
 * Focuses the field, then selects its text (so typing replaces it) or puts
 * the caret at the end. Returns the value a text input should have after
 * `text` is typed, or null for a rich-text editor.
 */
export function readyToType(
  field: Editable | HTMLElement,
  text: string,
  clear: boolean,
): string | null {
  const doc = field.ownerDocument;
  field.focus({ preventScroll: true });
  if (field.localName === 'input' || field.localName === 'textarea') {
    const input = field as Editable;
    const expected = clear ? text : input.value + text;
    try {
      if (clear) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    } catch {
      // Some input types (email, number) have no selection API.
    }
    return expected;
  }
  const selection = doc.getSelection();
  if (selection) {
    const range = doc.createRange();
    range.selectNodeContents(field);
    if (!clear) range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return null;
}

/** What typing did, read from the field afterwards. */
export function typedResult(
  field: Editable | HTMLElement,
  expected: string | null,
  text: string,
): ActionResult {
  if (expected === null) {
    return (field.textContent ?? '').includes(text)
      ? { ok: true, message: `Typed into ${describeElement(field)}.`, changed: true }
      : fail(`${describeElement(field)} didn't take "${truncate(text, 60)}".`);
  }
  const input = field as Editable;
  if (input.value === expected) {
    return { ok: true, message: `Typed into ${describeElement(input)}.`, changed: true };
  }
  if (input.value === '' && expected !== '') {
    return fail(`${describeElement(input)} didn't accept "${truncate(text, 60)}".`);
  }
  // Masks and formatters (phone numbers, dates) rewrite what was typed.
  return {
    ok: true,
    message: `Typed into ${describeElement(input)}; it now shows "${truncate(input.value, 80)}".`,
    changed: true,
  };
}

function typeInto(field: Editable | HTMLElement, text: string, clear: boolean): ActionResult {
  const doc = field.ownerDocument;
  const before = field.textContent ?? '';
  const expected = readyToType(field, text, clear);
  // Editing commands make real, trusted input events and keep undo working.
  insertText(doc, text);
  if (expected !== null) {
    const input = field as Editable;
    if (input.value !== expected) {
      setNativeValue(input, expected);
      fire(input, 'input', text);
    }
    fire(input, 'change');
  } else if (!(field.textContent ?? '').includes(text)) {
    field.textContent = clear ? text : before + text;
    fire(field, 'input', text);
  }
  return typedResult(field, expected, text);
}

const normalise = (value: string) => squash(value).toLowerCase();

function selectOption(element: Element, wanted: string): ActionResult {
  const select = (
    element.localName === 'select'
      ? element
      : element.localName === 'label'
        ? (element as HTMLLabelElement).control
        : element.querySelector('select')
  ) as HTMLSelectElement | null;
  if (select?.localName !== 'select') {
    return fail(
      `${describeElement(element)} isn't a native dropdown. Click it to open it, then click the option.`,
    );
  }
  if (select.disabled) return fail(`${describeElement(select)} is disabled.`);
  const options = [...select.options];
  const target = normalise(wanted);
  const match =
    options.find((option) => normalise(option.label) === target) ??
    options.find((option) => option.value === wanted) ??
    options.find((option) => normalise(option.label).startsWith(target)) ??
    options.find((option) => normalise(option.label).includes(target));
  if (!match) {
    const labels = options.slice(0, 12).map((option) => `"${squash(option.label)}"`);
    return fail(
      `No option "${wanted}" in ${describeElement(select)}. Options: ${labels.join(', ')}.`,
    );
  }
  if (match.disabled) return fail(`The option "${squash(match.label)}" is disabled.`);
  select.focus({ preventScroll: true });
  if (select.multiple) match.selected = true;
  else setNativeValue(select, match.value);
  fire(select, 'input');
  fire(select, 'change');
  return { ok: true, message: `Selected "${squash(match.label)}".`, changed: true };
}

function scrollableAncestor(element: Element | null): Element | null {
  for (let node = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (
      /(auto|scroll|overlay)/.test(style.overflowY) &&
      node.scrollHeight > node.clientHeight + 1
    ) {
      return node;
    }
  }
  return null;
}

function scroll(
  doc: Document,
  element: Element | null,
  direction: 'up' | 'down' | 'top' | 'bottom' | undefined,
): ActionResult {
  const win = doc.defaultView ?? window;
  if (element && !direction) {
    element.scrollIntoView({ block: 'center', behavior: 'instant' });
    return { ok: true, message: `Scrolled ${describeElement(element)} into view.`, changed: true };
  }
  const container = (element && scrollableAncestor(element)) ?? doc.scrollingElement;
  if (!container) return fail('This page has nothing to scroll.');
  const isPage = container === doc.scrollingElement;
  const view = isPage ? win.innerHeight : container.clientHeight;
  const before = container.scrollTop;
  const max = container.scrollHeight - view;
  const step = Math.round(view * 0.8);
  const next =
    direction === 'top'
      ? 0
      : direction === 'bottom'
        ? max
        : direction === 'up'
          ? before - step
          : before + step;
  container.scrollTo({ top: Math.max(0, Math.min(max, next)), behavior: 'instant' });
  const now = container.scrollTop;
  const where = isPage ? 'the page' : describeElement(container);
  if (Math.abs(now - before) < 1) {
    const edge = (direction ?? 'down') === 'up' || direction === 'top' ? 'top' : 'bottom';
    return { ok: true, message: `Already at the ${edge} of ${where}.`, changed: false };
  }
  const percent = max > 0 ? Math.round((now / max) * 100) : 100;
  return {
    ok: true,
    message: `Scrolled ${where} ${direction ?? 'down'}; now ${percent}% of the way down.`,
    changed: true,
  };
}

function tabbables(doc: Document): HTMLElement[] {
  const all = doc.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]',
  );
  return [...all].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !(element as HTMLButtonElement).disabled &&
      !(element as HTMLInputElement & { type: string }).type?.includes('hidden') &&
      element.getClientRects().length > 0,
  );
}

/**
 * What pressing `chord` on `target` does besides firing key events: the
 * default actions `pressKey` performs. The safety facts use this same function,
 * so the policy judges exactly what the key press will do.
 */
export function keyEffect(target: Element, chord: KeyChord): KeyEffect | null {
  const { key } = chord;
  const tag = target.localName;
  const type = tag === 'input' ? (target as HTMLInputElement).type : '';
  const editable = editableIn(target) === target;
  const modified = chord.ctrl || chord.meta || chord.alt;
  const buttonLike = tag === 'button' || target.getAttribute('role') === 'button';
  if (key.key === 'Enter') {
    if (tag === 'textarea' || (editable && tag !== 'input')) return modified ? null : 'newline';
    if (tag === 'input') {
      if (BUTTON_INPUTS.test(type)) return 'click';
      // Implicit submission, as when a person presses Enter in a form field.
      return (target as HTMLInputElement).form ? 'submit' : null;
    }
    return tag === 'a' || buttonLike ? 'click' : null;
  }
  if (key.key === ' ' && !editable) {
    if (buttonLike || tag === 'summary') return 'click';
    if (tag === 'input' && (BUTTON_INPUTS.test(type) || /^(checkbox|radio)$/.test(type))) {
      return 'click';
    }
    return null;
  }
  if ((chord.ctrl || chord.meta) && key.key.toLowerCase() === 'v' && editable) return 'paste';
  if (key.text && editable && !modified) return 'text';
  return null;
}

/** Key events, plus the default actions browsers only perform for real key presses. */
function pressKey(doc: Document, target: Element, chord: KeyChord): ActionResult {
  const { key } = chord;
  const effect = keyEffect(target, chord);
  if ((effect === 'text' || effect === 'paste') && isSensitive(target)) {
    return fail(
      'Tabnaut never types into password, payment or one-time-code fields. Ask the user to fill this one in.',
    );
  }
  const init = {
    key: key.key,
    code: key.code,
    keyCode: key.keyCode,
    which: key.keyCode,
    ctrlKey: chord.ctrl,
    shiftKey: chord.shift,
    altKey: chord.alt,
    metaKey: chord.meta,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
  if (proceed && key.text) target.dispatchEvent(new KeyboardEvent('keypress', init));
  const label = chordLabel(chord);

  if (proceed) {
    const field = target as HTMLElement;
    const editable = editableIn(target) === target;
    const tag = target.localName;
    // Text goes wherever focus is, so only type when the target really has it.
    const focused = deepActiveElement(doc) === target;
    if ((chord.ctrl || chord.meta) && key.key.toLowerCase() === 'a' && editable) {
      if (tag === 'input' || tag === 'textarea') (target as Editable).select();
      else doc.execCommand('selectAll');
    } else if (effect === 'click') {
      field.click();
    } else if (effect === 'submit') {
      (target as HTMLInputElement).form?.requestSubmit();
    } else if (effect === 'newline') {
      if (focused) insertText(doc, '\n');
    } else if (effect === 'paste') {
      // Only real (trusted) key presses paste; an untrusted one does nothing.
    } else if (key.key === 'Tab') {
      const list = tabbables(doc);
      const index = list.indexOf(target as HTMLElement);
      const next = list[(index + (chord.shift ? -1 : 1) + list.length) % list.length];
      next?.focus();
    } else if (key.key === 'Escape') {
      const dialog = target.closest('dialog[open]') as HTMLDialogElement | null;
      if (dialog?.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    } else if ((key.key === 'Backspace' || key.key === 'Delete') && editable) {
      doc.execCommand(key.key === 'Backspace' ? 'delete' : 'forwardDelete');
    } else if (effect === 'text' && key.text && focused) {
      insertText(doc, key.text);
    }
  }
  target.dispatchEvent(new KeyboardEvent('keyup', init));
  return { ok: true, message: `Pressed ${label} on ${describeElement(target)}.`, changed: false };
}

export interface ActorDeps {
  doc: Document;
  registry: ElementRegistry;
}

/** Text inputs real key presses type into as they are; others (dates, numbers) get their value set. */
const KEYED_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel']);

/** What a click did, in words: "Clicked", "Double-clicked", "Right-clicked". */
function clickVerb(action: Extract<PageAction, { type: 'click' }>): string {
  if (action.button === 'right') return 'Right-clicked';
  if (action.button === 'middle') return 'Middle-clicked';
  return action.double ? 'Double-clicked' : 'Clicked';
}

/** A point of the top document (`root`) in the viewport of the document `element` is in. */
function localPoint(element: Element, root: Document, at: ViewportPoint): ViewportPoint {
  const offset = frameOffset(element.ownerDocument, root);
  return { x: at.x - offset.x, y: at.y - offset.y };
}

/** A point of `element`'s own document in the viewport of `root`. */
function rootPoint(element: Element, root: Document, at: TargetPoint): TargetPoint {
  const offset = frameOffset(element.ownerDocument, root);
  return { ...at, x: at.x + offset.x, y: at.y + offset.y };
}

/** The element `to` names, for a drag. */
function dropTarget(registry: ElementRegistry, action: PageAction): Element | null | undefined {
  if (action.type !== 'drag' || action.to === undefined) return undefined;
  return registry.resolve(action.to) ?? null;
}

const inViewport = (element: Element, at: ViewportPoint) => {
  const win = element.ownerDocument.defaultView ?? window;
  return at.x >= 0 && at.y >= 0 && at.x < win.innerWidth && at.y < win.innerHeight;
};

/**
 * Where a drag starts and ends, both in view at once, in `root`'s viewport;
 * null when they can't both be in view (the drag then goes by script events,
 * which don't need them on screen).
 */
function dragPoints(
  root: Document,
  source: Element,
  target: Element | null,
  toPoint: ViewportPoint | undefined,
): { from: TargetPoint; to: TargetPoint } | null {
  if (target) {
    // The target first, then the source as near it as it can be.
    bringIntoView(target);
    bringNear(source);
  } else {
    bringIntoView(source);
  }
  const from = targetPointHere(source);
  const end = target ? targetPointHere(target) : null;
  if (!inViewport(source, from) || (target && end && !inViewport(target, end))) return null;
  const to = end ? rootPoint(target as Element, root, end) : toPoint ? { ...toPoint } : null;
  if (!to) return null;
  return { from: rootPoint(source, root, from), to };
}

/** The point on an element where input lands, without scrolling, and what covers it there. */
function targetPointHere(element: Element): TargetPoint {
  const rect = element.getBoundingClientRect();
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  const point: TargetPoint = { x, y };
  const hit = deepElementFromPoint(element.ownerDocument, x, y);
  if (!reaches(element, hit) && hit) point.covered = describeElement(hit);
  return point;
}

/** Carries out `action` on `element` (or the focused element) with script events, without watching for changes. */
async function actOn(
  { doc, registry }: ActorDeps,
  element: Element | null,
  action: PageAction,
): Promise<ActionResult> {
  switch (action.type) {
    case 'click': {
      if (!element) return fail('No element to click.');
      if (isDisabled(element)) return fail(`${describeElement(element)} is disabled.`);
      const button = action.button ?? 'left';
      const count = action.double && button === 'left' ? 2 : 1;
      if (action.at) {
        dispatchClick(element, localPoint(element, doc, action.at), { button, count });
        return {
          ok: true,
          message: `${clickVerb(action)} ${describeElement(element)} at (${action.at.x}, ${action.at.y}).`,
          changed: false,
        };
      }
      const point = targetPoint(element);
      dispatchClick(element, point, { button, count });
      const clicked: ActionResult = {
        ok: true,
        message: `${clickVerb(action)} ${describeElement(element)}.`,
        changed: false,
      };
      if (point.covered) {
        clicked.message += ` Note: ${point.covered} was on top of it; if nothing happened, close that first.`;
      }
      return clicked;
    }
    case 'type': {
      const field = fieldToType(doc, element);
      if (typeof field === 'string') return fail(field);
      targetPoint(field);
      return typeInto(field, action.text, action.clear ?? true);
    }
    case 'select':
      if (!element) return fail('No element to choose from.');
      targetPoint(element);
      return selectOption(element, action.option);
    case 'scroll':
      return scroll(doc, element, action.direction);
    case 'press_key': {
      const chord = parseKeyChord(action.key);
      if (!chord) {
        return fail(`Unknown key "${action.key}". Use names like Enter, Tab, Escape, ArrowDown.`);
      }
      const target = element ?? deepActiveElement(doc) ?? doc.body;
      if (element) (element as HTMLElement).focus?.({ preventScroll: true });
      return pressKey(doc, target, chord);
    }
    case 'hover': {
      if (!element) return fail('No element to hover over.');
      dispatchHover(element, targetPoint(element));
      return { ok: true, message: `Hovered over ${describeElement(element)}.`, changed: false };
    }
    case 'drag': {
      if (!element) return fail('No element to drag.');
      const target = dropTarget(registry, action);
      if (target === null) {
        return fail(`Element [${action.to}] is no longer on the page. Read the page again.`);
      }
      if (!target && !action.toPoint) return fail('Say where to drop it.');
      const points = dragPoints(doc, element, target ?? null, action.toPoint);
      const from = localPoint(element, doc, points?.from ?? targetPoint(element));
      let to: ViewportPoint;
      if (points) to = localPoint(element, doc, points.to);
      else if (target) to = localPoint(element, doc, rootPoint(target, doc, targetPoint(target)));
      else to = localPoint(element, doc, action.toPoint as ViewportPoint);
      return dragByEvents(element, from, to);
    }
    case 'upload': {
      if (!element) return fail('No element to upload to.');
      if (!action.files?.length) return fail('No file was chosen.');
      bringIntoView(element);
      return setFiles(element, action.files);
    }
    default:
      return fail('Unknown action.');
  }
}

/** The element whose state shows what an action did, for `ChangeWatch`. */
function watchTargetFor(
  doc: Document,
  element: Element | null,
  action: PageAction,
): Element | null {
  if (action.type === 'type') {
    const field = fieldToType(doc, element);
    return typeof field === 'string' ? element : field;
  }
  if (action.type === 'press_key' && !element) return deepActiveElement(doc);
  return element;
}

/** Adds what the page did (from a finished `ChangeWatch`) to a result. */
function withEffects(
  result: ActionResult,
  type: PageAction['type'],
  { changed, effects, moved }: ReturnType<ChangeWatch['finish']>,
): ActionResult {
  result.changed = result.changed || changed;
  if (moved) result.moved = true;
  if (effects.length) result.message += ` ${effects.join(' ')}`;
  else if (!result.changed && (type === 'click' || type === 'press_key' || type === 'hover')) {
    result.message += ' Nothing visible changed.';
  }
  return result;
}

/** Runs one action with script events and reports the outcome. */
export async function performAction(deps: ActorDeps, action: PageAction): Promise<ActionResult> {
  const { doc, registry } = deps;
  const element = action.id === undefined ? null : (registry.resolve(action.id) ?? null);
  if (action.id !== undefined && !element) {
    return fail(
      `Element [${action.id}] is no longer on the page. Read the page again for current IDs.`,
    );
  }
  const watch = new ChangeWatch(doc, watchTargetFor(doc, element, action));
  let result: ActionResult;
  try {
    result = await actOn(deps, element, action);
  } catch (error) {
    result = fail(`The action failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Every way out stops the watcher, failures included.
  if (!result.ok) {
    watch.finish();
    return result;
  }
  await watch.settle();
  return withEffects(result, action.type, watch.finish());
}

/** Where real input goes for a step, in the top document's viewport; or why it can't. */
export type Located =
  | { ready: true; point: TargetPoint | null; to?: TargetPoint }
  | { ready: false; reason: 'covered' | 'synthetic' | 'failed'; message?: string };

/**
 * Brings the element into view and finds where real input for `action`
 * goes. Steps real input can't do (choosing in a dropdown, scrolling,
 * files), and elements something else covers, go by script events instead.
 */
export function locate(
  { doc, registry }: ActorDeps,
  element: Element | null,
  action: PageAction,
): Located {
  switch (action.type) {
    case 'click':
    case 'hover': {
      if (!element) return { ready: false, reason: 'failed', message: 'No element to act on.' };
      if (action.type === 'click' && isDisabled(element)) {
        return {
          ready: false,
          reason: 'failed',
          message: `${describeElement(element)} is disabled.`,
        };
      }
      // A point from a screenshot is where the model chose to click.
      if (action.type === 'click' && action.at) return { ready: true, point: { ...action.at } };
      const point = rootPoint(element, doc, targetPoint(element));
      return point.covered ? { ready: false, reason: 'covered' } : { ready: true, point };
    }
    case 'drag': {
      if (!element) return { ready: false, reason: 'failed', message: 'No element to drag.' };
      const target = dropTarget(registry, action);
      if (target === null) {
        return {
          ready: false,
          reason: 'failed',
          message: `Element [${action.to}] is no longer on the page. Read the page again.`,
        };
      }
      const points = dragPoints(doc, element, target ?? null, action.toPoint);
      if (!points) return { ready: false, reason: 'synthetic' };
      if (points.from.covered) return { ready: false, reason: 'covered' };
      return { ready: true, point: points.from, to: points.to };
    }
    case 'type': {
      const field = fieldToType(doc, element);
      if (typeof field === 'string') return { ready: false, reason: 'failed', message: field };
      const keyed =
        field.localName === 'textarea' ||
        (field.localName === 'input'
          ? KEYED_INPUT_TYPES.has((field as HTMLInputElement).type)
          : true);
      // Dates, numbers and emptying a field go by setting the value.
      if (!keyed || action.text === '') return { ready: false, reason: 'synthetic' };
      bringIntoView(field);
      return { ready: true, point: null };
    }
    case 'press_key': {
      const chord = parseKeyChord(action.key);
      if (!chord) return { ready: false, reason: 'synthetic' };
      if (element) bringIntoView(element);
      return { ready: true, point: null };
    }
    default:
      return { ready: false, reason: 'synthetic' };
  }
}

/** Input from outside the page that `arm` got ready for: `finish` reports on it. */
export interface Armed {
  watch: ChangeWatch;
  type: PageAction['type'];
  /** What the step did, in words, for the start of the report. */
  done: string;
  /** For typing: the field and what it should hold afterwards. */
  typed?: { field: Editable | HTMLElement; expected: string | null; text: string };
}

/**
 * Gets the page ready for real input (focus, the caret, the selection) and
 * starts watching for changes; or says why the step can't run. Called after
 * the step is checked again, in the same turn as the input that follows.
 */
export function arm(
  { doc, registry }: ActorDeps,
  element: Element | null,
  action: PageAction,
): Armed | string {
  const watching = (done: string, target = element) => ({
    watch: new ChangeWatch(doc, target),
    type: action.type,
    done,
  });
  switch (action.type) {
    case 'click': {
      if (!element) return 'No element to click.';
      const where = action.at ? ` at (${action.at.x}, ${action.at.y})` : '';
      return watching(`${clickVerb(action)} ${describeElement(element)}${where}.`);
    }
    case 'hover':
      return element
        ? watching(`Hovered over ${describeElement(element)}.`)
        : 'No element to hover over.';
    case 'drag': {
      if (!element) return 'No element to drag.';
      const target = dropTarget(registry, action);
      const at = action.toPoint;
      const over = target ?? (at ? elementAt(doc, at) : null);
      const where = over && over !== 'frame' ? ` to ${describeElement(over)}` : '';
      return watching(`Dragged ${describeElement(element)}${where}.`);
    }
    case 'type': {
      const field = fieldToType(doc, element);
      if (typeof field === 'string') return field;
      const expected = readyToType(field, action.text, action.clear ?? true);
      return { ...watching('', field), typed: { field, expected, text: action.text } };
    }
    case 'press_key': {
      const chord = parseKeyChord(action.key);
      if (!chord) return `Unknown key "${action.key}".`;
      if (element) (element as HTMLElement).focus?.({ preventScroll: true });
      const target = element ?? deepActiveElement(doc) ?? doc.body;
      const effect = keyEffect(target, chord);
      if ((effect === 'text' || effect === 'paste') && isSensitive(target)) {
        return 'Tabnaut never types into password, payment or one-time-code fields. Ask the user to fill this one in.';
      }
      return watching(`Pressed ${chordLabel(chord)} on ${describeElement(target)}.`, target);
    }
    default:
      return 'Real input can’t do this step.';
  }
}

/** Waits for the page to settle after real input and reports what the step did. */
export async function finish(armed: Armed): Promise<ActionResult> {
  await armed.watch.settle();
  const result: ActionResult = armed.typed
    ? typedResult(armed.typed.field, armed.typed.expected, armed.typed.text)
    : { ok: true, message: armed.done, changed: false };
  return withEffects(result, armed.type, armed.watch.finish());
}

/** The click point for real input, in the coordinates of `doc`'s viewport. */
export function pointFor({ doc, registry }: ActorDeps, id: number): TargetPoint | null {
  const element = registry.resolve(id);
  if (!element) return null;
  return rootPoint(element, doc, targetPoint(element));
}
