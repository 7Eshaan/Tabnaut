/**
 * Page actions, run in the content script's isolated world. Each action finds
 * its element by temporary ID, acts the way a person would (scroll into view,
 * pointer events, typing through the editor), then waits for the page to
 * settle and reports what visibly changed. That report is how the agent
 * checks that an action worked.
 *
 * Events dispatched from a content script are untrusted (`isTrusted` is
 * false). Most sites accept them; for those that don't, the panel can use
 * Chrome's trusted input instead (see `src/page/trusted-input.ts`), with
 * `point`, `observe` and `settle` from here.
 */
import { findModal, isSensitive } from './collect';
import { deepActiveElement, frameOffset, shadowRootOf, squash, truncate } from './dom';
import { chordLabel, type KeyChord, parseKeyChord } from './keys';
import type { ElementRegistry } from './registry';
import type { ActionResult, KeyEffect, PageAction, TargetPoint } from './types';

/** Quiet time (no DOM changes) that counts as settled, and the longest wait. */
const QUIET_MS = 150;
const MIN_WAIT_MS = 120;
const MAX_WAIT_MS = 1500;

/** Inputs that are buttons: Enter and Space press them. */
const BUTTON_INPUTS = /^(submit|image|button|reset)$/;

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

/** A short description of an element for messages: `button "Save"`. */
export function describe(element: Element): string {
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
function composedContains(outer: Element, inner: Node | null): boolean {
  let node: Node | null = inner;
  while (node) {
    if (node === outer) return true;
    node = node.parentNode ?? (node as ShadowRoot).host ?? null;
  }
  return false;
}

function deepElementFromPoint(doc: Document, x: number, y: number): Element | null {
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

/** Scrolls the element into view if needed and returns a point on it, in its own frame. */
function targetPoint(element: Element): TargetPoint {
  const win = element.ownerDocument.defaultView ?? window;
  if (!inView(element.getBoundingClientRect(), win)) {
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  }
  // Inline elements that wrap lines have several boxes; use the first visible one.
  const boxes = [...element.getClientRects()].filter((box) => box.width > 0 && box.height > 0);
  const box =
    boxes.find((candidate) => candidate.bottom > 0 && candidate.top < win.innerHeight) ??
    boxes[0] ??
    element.getBoundingClientRect();
  const x = Math.min(Math.max(box.left + box.width / 2, 0), win.innerWidth - 1);
  const y = Math.min(Math.max(box.top + box.height / 2, 0), win.innerHeight - 1);
  const point: TargetPoint = { x: Math.round(x), y: Math.round(y) };

  const hit = deepElementFromPoint(element.ownerDocument, x, y);
  const label = hit?.closest('label') as HTMLLabelElement | null;
  const reaches =
    !hit ||
    composedContains(element, hit) ||
    composedContains(hit, element) ||
    (label !== null && label.control === element);
  if (!reaches && hit) point.covered = describe(hit);
  return point;
}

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

  constructor(doc: Document, target: Element | null) {
    this.#doc = doc;
    this.#target = target;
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

  /** Waits until the DOM has been quiet for a moment (or a time limit). */
  async settle(): Promise<void> {
    const start = performance.now();
    this.#last = Math.max(this.#last, start);
    await sleep(MIN_WAIT_MS);
    while (performance.now() - start < MAX_WAIT_MS) {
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
    if (modal && modal !== this.#modal) effects.push(`A dialog opened: ${describe(modal)}.`);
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Pointer and mouse events for one left click at (x, y), in the element's frame. */
function dispatchClick(element: Element, x: number, y: number): void {
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
    detail: 1,
  };
  const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  element.dispatchEvent(new PointerEvent('pointerover', pointer));
  element.dispatchEvent(new MouseEvent('mouseover', base));
  element.dispatchEvent(new PointerEvent('pointermove', pointer));
  element.dispatchEvent(new MouseEvent('mousemove', base));
  const down = element.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
  const mouseDown =
    down && element.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
  // A real mousedown focuses the element; an untrusted one doesn't.
  if (mouseDown) focusFor(element);
  element.dispatchEvent(new PointerEvent('pointerup', pointer));
  element.dispatchEvent(new MouseEvent('mouseup', base));
  element.dispatchEvent(new MouseEvent('click', base));
}

function focusFor(element: Element): void {
  const focusable = (element as HTMLElement).closest?.(
    'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]',
  ) as HTMLElement | null;
  focusable?.focus({ preventScroll: true });
}

function isDisabled(element: Element): boolean {
  return (
    (element as HTMLButtonElement).disabled === true ||
    element.closest('fieldset:disabled') !== null ||
    element.getAttribute('aria-disabled') === 'true'
  );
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

function typeInto(field: Editable | HTMLElement, text: string, clear: boolean): ActionResult {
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
    // Editing commands make real, trusted input events and keep undo working.
    insertText(doc, text);
    if (input.value !== expected) {
      setNativeValue(input, expected);
      fire(input, 'input', text);
    }
    fire(input, 'change');
    if (input.value === expected) {
      return { ok: true, message: `Typed into ${describe(input)}.`, changed: true };
    }
    if (input.value === '' && expected !== '') {
      return fail(`${describe(input)} didn't accept "${truncate(text, 60)}".`);
    }
    // Masks and formatters (phone numbers, dates) rewrite what was typed.
    return {
      ok: true,
      message: `Typed into ${describe(input)}; it now shows "${truncate(input.value, 80)}".`,
      changed: true,
    };
  }

  // contenteditable
  const selection = doc.getSelection();
  if (selection) {
    const range = doc.createRange();
    range.selectNodeContents(field);
    if (!clear) range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  const before = field.textContent ?? '';
  insertText(doc, text);
  const after = field.textContent ?? '';
  if (!after.includes(text)) {
    field.textContent = clear ? text : before + text;
    fire(field, 'input', text);
  }
  return { ok: true, message: `Typed into ${describe(field)}.`, changed: true };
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
      `${describe(element)} isn't a native dropdown. Click it to open it, then click the option.`,
    );
  }
  if (select.disabled) return fail(`${describe(select)} is disabled.`);
  const options = [...select.options];
  const target = normalise(wanted);
  const match =
    options.find((option) => normalise(option.label) === target) ??
    options.find((option) => option.value === wanted) ??
    options.find((option) => normalise(option.label).startsWith(target)) ??
    options.find((option) => normalise(option.label).includes(target));
  if (!match) {
    const labels = options.slice(0, 12).map((option) => `"${squash(option.label)}"`);
    return fail(`No option "${wanted}" in ${describe(select)}. Options: ${labels.join(', ')}.`);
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
    return { ok: true, message: `Scrolled ${describe(element)} into view.`, changed: true };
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
  const where = isPage ? 'the page' : describe(container);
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
  return { ok: true, message: `Pressed ${label} on ${describe(target)}.`, changed: false };
}

export interface ActorDeps {
  doc: Document;
  registry: ElementRegistry;
}

/** Carries out `action` on `element` (or the focused element), without watching for changes. */
function actOn(doc: Document, element: Element | null, action: PageAction): ActionResult {
  switch (action.type) {
    case 'click': {
      if (!element) return fail('No element to click.');
      if (isDisabled(element)) return fail(`${describe(element)} is disabled.`);
      const point = targetPoint(element);
      dispatchClick(element, point.x, point.y);
      const clicked: ActionResult = {
        ok: true,
        message: `Clicked ${describe(element)}.`,
        changed: false,
      };
      if (point.covered) {
        clicked.message += ` Note: ${point.covered} was on top of it; if nothing happened, close that first.`;
      }
      return clicked;
    }
    case 'type': {
      if (!element) return fail('No element to type into.');
      const field = editableIn(element);
      if (!field) {
        return fail(
          `${describe(element)} isn't a text field. Use click for buttons and checkboxes, select for dropdowns.`,
        );
      }
      if (isSensitive(field)) {
        return fail(
          'Tabnaut never types into password, payment or one-time-code fields. Ask the user to fill this one in.',
        );
      }
      if (isDisabled(field) || (field as HTMLInputElement).readOnly) {
        return fail(`${describe(field)} can't be edited right now.`);
      }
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
    default:
      return fail('Unknown action.');
  }
}

/** Runs one action and reports the outcome. */
export async function performAction(
  { doc, registry }: ActorDeps,
  action: PageAction,
): Promise<ActionResult> {
  const element = action.id === undefined ? null : (registry.resolve(action.id) ?? null);
  if (action.id !== undefined && !element) {
    return fail(
      `Element [${action.id}] is no longer on the page. Read the page again for current IDs.`,
    );
  }

  let watchTarget = element;
  if (action.type === 'type' && element) watchTarget = editableIn(element) ?? element;
  if (action.type === 'press_key' && !element) watchTarget = deepActiveElement(doc);
  const watch = new ChangeWatch(doc, watchTarget);

  let result: ActionResult;
  try {
    result = actOn(doc, element, action);
  } catch (error) {
    result = fail(`The action failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Every way out stops the watcher, failures included.
  if (!result.ok) {
    watch.finish();
    return result;
  }
  await watch.settle();
  const { changed, effects, moved } = watch.finish();
  result.changed = result.changed || changed;
  if (moved) result.moved = true;
  if (effects.length) result.message += ` ${effects.join(' ')}`;
  else if (!result.changed && (action.type === 'click' || action.type === 'press_key')) {
    result.message += ' Nothing visible changed.';
  }
  return result;
}

/** The click point for trusted input, in the coordinates of `doc`'s viewport. */
export function pointFor({ doc, registry }: ActorDeps, id: number): TargetPoint | null {
  const element = registry.resolve(id);
  if (!element) return null;
  const point = targetPoint(element);
  const offset = frameOffset(element.ownerDocument, doc);
  return { ...point, x: point.x + offset.x, y: point.y + offset.y };
}
