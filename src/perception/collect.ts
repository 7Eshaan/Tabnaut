/**
 * Walks the rendered page and collects what an agent needs: controls with
 * their names and states, headings, text, and the structure around them.
 * Runs in the content script.
 */
import { accessibleName, MAX_NAME, nameHint } from './accname';
import {
  composedChildren,
  deepActiveElement,
  frameDocument,
  frameOffset,
  isElement,
  isText,
  squash,
  truncate,
} from './dom';
import { type BackdropCache, invisibleTextReason } from './hidden';
import type { ElementRegistry } from './registry';
import { classify, isControlLike, isFormField, NOTABLE_INPUT_TYPES } from './roles';
import type {
  ControlNode,
  FrameSnapshot,
  GroupNode,
  Rect,
  SnapNode,
  SnapshotOptions,
  Viewport,
} from './types';

/**
 * After this many controls, headings and text blocks, only on-screen ones
 * are collected, so huge pages stay fast but what the user sees is never lost.
 */
export const DEFAULT_MAX_NODES = 4000;
/** Hard stop: elements examined in one snapshot. */
export const MAX_VISITS = 60_000;
const MAX_TEXT = 400;
const MAX_VALUE = 100;
const MAX_OPTIONS = 8;

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'head',
  'meta',
  'link',
  'title',
  'base',
  'option',
  'optgroup',
  'datalist',
]);

/** Marks a block boundary while collecting, so text on either side isn't merged. */
const BREAK = Symbol('break');
type Pending = SnapNode | typeof BREAK;

interface Walk {
  rootDoc: Document;
  registry: ElementRegistry;
  viewport: { width: number; height: number };
  focused: Element | null;
  count: number;
  max: number;
  visits: number;
  truncated: boolean;
  /** Elements to leave out, such as our own label overlay. */
  ignore: ReadonlySet<Element>;
  /** Elements that name a control through aria-labelledby; their text would repeat the name. */
  labels: ReadonlySet<Element>;
  getFrameId?: (frame: Element) => number | undefined;
  /** Background colours behind elements, for spotting text that matches its background. */
  backdrops: BackdropCache;
  /** Where the debugger found click handlers (see `SnapshotOptions.clickable`), by corner. */
  handlers: ReadonlyMap<string, Rect[]>;
}

const cornerKey = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`;

/** Click-handler rects by their rounded top-left corner, for `hasHandler`. */
function handlerMap(rects: readonly Rect[]): Map<string, Rect[]> {
  const map = new Map<string, Rect[]>();
  for (const rect of rects) {
    const key = cornerKey(rect.x, rect.y);
    const list = map.get(key) ?? [];
    list.push(rect);
    map.set(key, list);
  }
  return map;
}

/** Whether the debugger found a click handler on a box this one (within a pixel, for rounding). */
function hasHandler(rect: Rect, handlers: ReadonlyMap<string, Rect[]>): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1.5;
  for (const dx of [-1, 0, 1]) {
    for (const dy of [-1, 0, 1]) {
      const list = handlers.get(cornerKey(rect.x + dx, rect.y + dy));
      if (
        list?.some(
          (other) =>
            near(other.x, rect.x) &&
            near(other.y, rect.y) &&
            near(other.width, rect.width) &&
            near(other.height, rect.height),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Cursors that say an element can be clicked or dragged. */
const ACTIVE_CURSORS = new Set(['pointer', 'grab', 'move']);

export interface CollectOptions extends SnapshotOptions {
  registry: ElementRegistry;
  documentKey: string;
  ignore?: ReadonlySet<Element>;
  getFrameId?: (frame: Element) => number | undefined;
}

/** Snapshot of `doc` (normally the frame's own document). */
export function collect(doc: Document, options: CollectOptions): FrameSnapshot {
  const started = performance.now();
  const win = doc.defaultView;
  const walk: Walk = {
    rootDoc: doc,
    registry: options.registry,
    viewport: { width: win?.innerWidth ?? 0, height: win?.innerHeight ?? 0 },
    focused: deepActiveElement(doc),
    count: 0,
    max: options.maxNodes ?? DEFAULT_MAX_NODES,
    visits: 0,
    truncated: false,
    ignore: options.ignore ?? new Set(),
    labels: labelTargets(doc),
    getFrameId: options.getFrameId,
    backdrops: new Map(),
    handlers: handlerMap(options.clickable ?? []),
  };

  const modal = findModal(doc);
  const pending: Pending[] = [];
  const root = modal ?? doc.body ?? doc.documentElement;
  if (root) visit(root, walk, pending, { inControl: false, parentPointer: false });

  const snapshot: FrameSnapshot = {
    documentKey: options.documentKey,
    url: doc.URL,
    title: squash(doc.title),
    viewport: viewportOf(doc),
    nodes: settle(pending),
    truncated: walk.truncated,
    elapsedMs: Math.round(performance.now() - started),
  };
  if (modal) snapshot.modal = accessibleName(modal, 'dialog') || 'dialog';
  return snapshot;
}

function labelTargets(doc: Document): Set<Element> {
  const targets = new Set<Element>();
  for (const element of doc.querySelectorAll('[aria-labelledby]')) {
    if (!isControlLike(element)) continue;
    for (const id of element.getAttribute('aria-labelledby')?.split(/\s+/) ?? []) {
      const target = id ? doc.getElementById(id) : null;
      if (target && !target.contains(element)) targets.add(target);
    }
  }
  return targets;
}

function viewportOf(doc: Document): Viewport {
  const win = doc.defaultView;
  const root = doc.documentElement;
  return {
    width: win?.innerWidth ?? 0,
    height: win?.innerHeight ?? 0,
    scrollX: Math.round(win?.scrollX ?? 0),
    scrollY: Math.round(win?.scrollY ?? 0),
    scrollWidth: Math.max(root?.scrollWidth ?? 0, doc.body?.scrollWidth ?? 0),
    scrollHeight: Math.max(root?.scrollHeight ?? 0, doc.body?.scrollHeight ?? 0),
  };
}

/**
 * The open modal dialog, if any. Everything behind a modal is inert, so the
 * agent should only see the dialog.
 */
export function findModal(doc: Document): Element | null {
  try {
    const native = doc.querySelector('dialog:modal');
    if (native) return native;
  } catch {
    // :modal is unsupported; fall through.
  }
  const candidates = doc.querySelectorAll(
    '[aria-modal="true"]:is([role="dialog"], [role="alertdialog"], dialog)',
  );
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i] as Element;
    const visible = candidate.checkVisibility?.({ visibilityProperty: true }) ?? true;
    const rect = candidate.getBoundingClientRect();
    if (visible && rect.width > 0 && rect.height > 0) return candidate;
  }
  return null;
}

interface VisitState {
  /** Inside a control: only nested controls are collected, not text. */
  inControl: boolean;
  /** The parent's cursor is a pointer (so a child's pointer is inherited, not a hint). */
  parentPointer: boolean;
}

function full(walk: Walk): boolean {
  if (walk.visits >= MAX_VISITS) {
    walk.truncated = true;
    return true;
  }
  return false;
}

/** Whether to collect something at `rect`: always under the limit, on screen only past it. */
function wanted(rect: Rect, walk: Walk): boolean {
  if (walk.count < walk.max) return true;
  walk.truncated = true;
  return inViewport(rect, walk);
}

function visit(node: Node, walk: Walk, out: Pending[], state: VisitState): void {
  if (full(walk)) return;

  if (isText(node)) {
    if (!state.inControl) visitText(node, walk, out);
    return;
  }
  if (!isElement(node)) return;

  const element = node;
  walk.visits++;
  const tag = element.localName;
  if (SKIP_TAGS.has(tag) || walk.ignore.has(element)) return;
  if (element.getAttribute('aria-hidden') === 'true' || element.hasAttribute('inert')) return;

  const view = element.ownerDocument.defaultView;
  const style = view?.getComputedStyle(element);
  if (!style || style.display === 'none' || style.contentVisibility === 'hidden') return;

  const transparent = style.opacity === '0';
  if (transparent && !isFormField(element)) return;

  const rect = rectOf(element, walk);
  if (isOffPage(rect, element, walk)) return;

  // A pointer (or grab) cursor is inherited, so only where it starts is a hint.
  const pointer = ACTIVE_CURSORS.has(style.cursor);
  const ownHint =
    element.getAttribute('draggable') === 'true' ||
    (walk.handlers.size > 0 &&
      element.ownerDocument === walk.rootDoc &&
      hasHandler(rect, walk.handlers));
  const kind = classify(element, (pointer && !state.parentPointer) || ownHint);
  const selfVisible = style.visibility === 'visible';
  const childState: VisitState = { inControl: state.inControl, parentPointer: pointer };

  if (kind.type === 'frame') {
    if (selfVisible) visitFrame(element as HTMLIFrameElement, rect, walk, out, state);
    return;
  }

  if (kind.type === 'control' && selfVisible) {
    const usable =
      (rect.width > 0 && rect.height > 0) || (isFormField(element) && hasVisibleLabel(element));
    // A pointer cursor alone is a weak signal: ignore it inside other controls,
    // and on wrappers around real controls (the inner control is what to click).
    const weak = kind.role === 'clickable' && (state.inControl || containsControl(element));
    if (usable && !weak) {
      if (!wanted(rect, walk)) return;
      out.push(control(element, kind.role, rect, walk));
      if (tag !== 'select') {
        const nested: Pending[] = [];
        visitChildren(element, walk, nested, { inControl: true, parentPointer: pointer });
        const children = settle(nested);
        if (children.length > 0) (out.at(-1) as ControlNode).children = children;
      }
      return;
    }
    if (!usable && kind.role !== 'clickable') {
      // A collapsed control (zero size): its text isn't visible, but it may hold controls that are.
      visitChildren(element, walk, out, { inControl: true, parentPointer: pointer });
      return;
    }
  }

  if (transparent) return;

  if (state.inControl || repeatsAName(element, walk)) {
    // Only controls from here down: the text is already a control's name.
    visitChildren(element, walk, out, { ...childState, inControl: true });
    return;
  }

  if (kind.type === 'heading' && selfVisible && !containsControl(element)) {
    const text = wanted(rect, walk) ? accessibleName(element, 'heading') : '';
    if (text) {
      walk.count++;
      out.push({
        kind: 'heading',
        level: kind.level,
        text,
        inViewport: inViewport(rect, walk),
        y: Math.round(rect.y),
      });
    }
    return;
  }

  if (tag === 'details' && !(element as HTMLDetailsElement).open) {
    const summary = element.querySelector(':scope > summary');
    if (summary) visit(summary, walk, out, childState);
    return;
  }

  if (kind.type === 'group') {
    const children: Pending[] = [];
    visitChildren(element, walk, children, childState);
    const settled = settle(children);
    if (settled.length > 0) {
      const group: GroupNode = { kind: 'group', role: kind.role, children: settled };
      const name = groupName(element, kind.role);
      if (name) group.name = name;
      if (kind.role === 'dialog' || kind.role === 'alertdialog') {
        if (element.matches(':modal') || element.getAttribute('aria-modal') === 'true') {
          group.states = ['modal'];
        }
      }
      out.push(group);
    }
    return;
  }

  const block = !style.display.startsWith('inline') && style.display !== 'contents';
  if (block) out.push(BREAK);
  visitChildren(element, walk, out, childState);
  if (block) out.push(BREAK);
}

function visitChildren(element: Element, walk: Walk, out: Pending[], state: VisitState): void {
  for (const child of composedChildren(element)) {
    if (full(walk)) return;
    visit(child, walk, out, state);
  }
}

function visitText(node: Text, walk: Walk, out: Pending[]): void {
  const text = squash(node.data);
  if (!text) return;
  const parent = node.parentElement;
  const style = parent?.ownerDocument.defaultView?.getComputedStyle(parent);
  if (style && style.visibility !== 'visible') return;
  // Present but unreadable (tiny, transparent, or the background's colour): a
  // common way to hide instructions meant for AI agents.
  if (parent && style && invisibleTextReason(parent, style, walk.backdrops)) return;

  const range = node.ownerDocument.createRange();
  range.selectNodeContents(node);
  const box = range.getBoundingClientRect();
  const offset = frameOffset(node.ownerDocument, walk.rootDoc);
  const rect = { x: box.x + offset.x, y: box.y + offset.y, width: box.width, height: box.height };
  if (rect.width === 0 && rect.height === 0) return;
  if (!wanted(rect, walk)) return;

  walk.count++;
  out.push({
    kind: 'text',
    text: truncate(text, MAX_TEXT),
    inViewport: inViewport(rect, walk),
    y: Math.round(rect.y),
  });
}

function visitFrame(
  frame: HTMLIFrameElement,
  rect: Rect,
  walk: Walk,
  out: Pending[],
  state: VisitState,
): void {
  if (rect.width < 2 || rect.height < 2) return;
  const content = contentBox(frame, rect);
  const name = squash(frame.getAttribute('title') ?? frame.getAttribute('aria-label') ?? '');
  const inner = frameDocument(frame);

  if (inner?.documentElement) {
    // Same origin: read it inline, with the same registry.
    const children: Pending[] = [];
    const body = inner.body ?? inner.documentElement;
    visit(body, walk, children, { inControl: state.inControl, parentPointer: false });
    const settled = settle(children);
    if (settled.length === 0) return;
    out.push({ kind: 'frame', url: inner.URL, rect: content, children: settled, ...named(name) });
    return;
  }

  const node: SnapNode = { kind: 'frame', url: frame.src, rect: content, ...named(name) };
  const frameId = walk.getFrameId?.(frame);
  if (frameId !== undefined && frameId >= 0) node.frameId = frameId;
  out.push(node);
}

const named = (name: string) => (name ? { name } : {});

function contentBox(frame: Element, rect: Rect): Rect {
  return {
    x: rect.x + frame.clientLeft,
    y: rect.y + frame.clientTop,
    width: frame.clientWidth || rect.width,
    height: frame.clientHeight || rect.height,
  };
}

function control(element: Element, role: string, rect: Rect, walk: Walk): ControlNode {
  walk.count++;
  const node: ControlNode = {
    kind: 'control',
    id: walk.registry.idFor(element),
    role,
    name: accessibleName(element, role) || hintName(element),
    rect: roundRect(rect),
    inViewport: inViewport(rect, walk),
  };
  const states = statesOf(element, role, walk);
  if (states.length > 0) node.states = states;
  const value = currentValue(element, role);
  if (value) node.value = value;
  if (role === 'link') {
    const href = shortHref(element, walk.rootDoc);
    if (href) node.href = href;
  }
  if (element.localName === 'select') {
    const options = Array.from((element as HTMLSelectElement).options);
    node.options = options.slice(0, MAX_OPTIONS).map((option) => truncate(squash(option.text), 40));
    if (options.length > MAX_OPTIONS) node.moreOptions = options.length - MAX_OPTIONS;
  }
  return node;
}

function hintName(element: Element): string {
  const hint = nameHint(element);
  return hint ? `(${truncate(hint, MAX_NAME - 2)})` : '';
}

const CHECKABLE = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);

function statesOf(element: Element, role: string, walk: Walk): string[] {
  const states: string[] = [];
  const aria = (name: string) => element.getAttribute(`aria-${name}`);
  const field = element as HTMLInputElement;

  if (element.localName === 'input' && NOTABLE_INPUT_TYPES.has(field.type)) {
    states.push(`type=${field.type}`);
  }
  if (CHECKABLE.has(role)) {
    const native = element.localName === 'input';
    const checked = native ? field.checked : aria('checked') === 'true';
    const mixed = native ? field.indeterminate : aria('checked') === 'mixed';
    states.push(mixed ? 'mixed' : checked ? 'checked' : 'unchecked');
  }
  if (aria('selected') === 'true') states.push('selected');
  if (aria('pressed') === 'true') states.push('pressed');
  if (element.localName === 'summary') {
    states.push(element.parentElement?.hasAttribute('open') ? 'expanded' : 'collapsed');
  } else if (aria('expanded') === 'true') {
    states.push('expanded');
  } else if (aria('expanded') === 'false') {
    states.push('collapsed');
  }
  const popup = aria('haspopup');
  if (popup && popup !== 'false') states.push('has popup');
  if (safeMatches(element, ':disabled') || aria('disabled') === 'true') states.push('disabled');
  if (field.readOnly === true || aria('readonly') === 'true') states.push('readonly');
  if (field.required === true || aria('required') === 'true') states.push('required');
  if (aria('invalid') === 'true' || safeMatches(element, ':user-invalid')) states.push('invalid');
  if (element === walk.focused) states.push('focused');
  return states;
}

function safeMatches(element: Element, selector: string): boolean {
  try {
    return element.matches(selector);
  } catch {
    return false;
  }
}

/** Autofill hints for payment data; values of these fields are never read. */
const PAYMENT_AUTOCOMPLETE = /\bcc-(number|csc|exp|exp-month|exp-year)\b/;
/** Labels of card fields, for forms without autofill hints. */
const PAYMENT_LABEL =
  /\b(card ?number|(credit|debit) card|card no|cvc2?|cvv2?|csc|card (security|verification) (code|number))\b/i;
/** Labels of one-time-code fields. */
const CODE_LABEL =
  /\b(one[- ]?time (pass)?code|one[- ]?time password|otp|totp|verification code|2fa|two[- ]factor( code)?|auth(entication|enticator)? code|security code|passcode|sms code)\b/i;
/** The same in `name` and `id` attributes, where words run together with - or _. */
const PAYMENT_ATTRIBUTE =
  /(^|[^a-z])(cc-?num(ber)?|card-?num(ber)?|cardnumber|cvc|cvv|csc)([^a-z]|$)/i;
const CODE_ATTRIBUTE = /(^|[^a-z])(otp|totp|mfa|2fa|one-?time-?code)([^a-z]|$)/i;

/** Input types a card number or code could be typed into. */
const TEXT_LIKE = new Set(['', 'text', 'tel', 'number', 'search']);

/** The kind of secret a field holds, if any: Tabnaut never reads or types these. */
export function secretKind(element: Element): 'password' | 'payment' | 'one-time-code' | null {
  if (element.localName !== 'input') return null;
  const input = element as HTMLInputElement;
  if (input.type === 'password') return 'password';
  const autocomplete = input.getAttribute('autocomplete') ?? '';
  if (PAYMENT_AUTOCOMPLETE.test(autocomplete)) return 'payment';
  if (/\bone-time-code\b/.test(autocomplete)) return 'one-time-code';
  // Many forms skip autofill hints, so read the label and the field's name too.
  if (!TEXT_LIKE.has(input.type)) return null;
  const label = accessibleName(input, 'textbox');
  const attributes = `${input.name} ${input.id}`.replace(/_/g, '-');
  if (PAYMENT_LABEL.test(label) || PAYMENT_ATTRIBUTE.test(attributes)) return 'payment';
  if (CODE_LABEL.test(label) || CODE_ATTRIBUTE.test(attributes)) return 'one-time-code';
  return null;
}

export function isSensitive(element: Element): boolean {
  return secretKind(element) !== null;
}

function currentValue(element: Element, role: string): string {
  const tag = element.localName;
  if (role === 'button' || role === 'link' || CHECKABLE.has(role)) return '';
  if (isSensitive(element)) {
    // Never send secrets to the model; just say whether the field is filled.
    return (element as HTMLInputElement).value ? '(filled, hidden)' : '';
  }
  if (tag === 'input' || tag === 'textarea') {
    return truncate(squash((element as HTMLInputElement).value), MAX_VALUE);
  }
  if (tag === 'select') {
    const selected = Array.from((element as HTMLSelectElement).selectedOptions, (option) =>
      squash(option.text),
    );
    return truncate(selected.join(', '), MAX_VALUE);
  }
  if (role === 'slider' || role === 'spinbutton') {
    return element.getAttribute('aria-valuetext') ?? element.getAttribute('aria-valuenow') ?? '';
  }
  if ((element as HTMLElement).isContentEditable) {
    return truncate(squash(element.textContent ?? ''), MAX_VALUE);
  }
  return '';
}

function shortHref(element: Element, rootDoc: Document): string {
  const raw = element.getAttribute('href');
  if (!raw || raw === '#' || raw.startsWith('javascript:')) return '';
  let url: URL;
  try {
    url = new URL(raw, element.ownerDocument.baseURI);
  } catch {
    return '';
  }
  const here = new URL(rootDoc.URL);
  const short =
    url.origin === here.origin
      ? `${url.pathname}${url.search}${url.hash}`
      : `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  return truncate(short, 60);
}

function groupName(element: Element, role: string): string {
  const labelled =
    element.hasAttribute('aria-label') ||
    element.hasAttribute('aria-labelledby') ||
    ['group', 'table'].includes(role);
  return labelled ? accessibleName(element, role) : '';
}

function hasVisibleLabel(element: Element): boolean {
  const labels = (element as HTMLInputElement).labels;
  if (!labels) return false;
  return Array.from(labels).some((label) => {
    const box = label.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  });
}

/**
 * Labels, legends and captions whose text is already the name of the
 * control, group or table they belong to.
 */
function repeatsAName(element: Element, walk: Walk): boolean {
  switch (element.localName) {
    case 'label':
      return (element as HTMLLabelElement).control !== null;
    case 'legend':
      return element.parentElement?.localName === 'fieldset';
    case 'caption':
      return true;
    default:
      return walk.labels.has(element);
  }
}

const CONTROL_SELECTOR =
  'a[href], button, input:not([type="hidden"]), select, textarea, [role="link"], [role="button"]';

function containsControl(element: Element): boolean {
  return element.querySelector(CONTROL_SELECTOR) !== null;
}

function rectOf(element: Element, walk: Walk): Rect {
  const box = element.getBoundingClientRect();
  const offset = frameOffset(element.ownerDocument, walk.rootDoc);
  return { x: box.x + offset.x, y: box.y + offset.y, width: box.width, height: box.height };
}

/** Pushed entirely off the page, the usual trick for skip links and hidden menus. */
function isOffPage(rect: Rect, element: Element, walk: Walk): boolean {
  if (rect.width === 0 && rect.height === 0) return false;
  const win = element.ownerDocument.defaultView;
  const scrollX = element.ownerDocument === walk.rootDoc ? (win?.scrollX ?? 0) : 0;
  const scrollY = element.ownerDocument === walk.rootDoc ? (win?.scrollY ?? 0) : 0;
  return rect.x + rect.width + scrollX <= 0 || rect.y + rect.height + scrollY <= 0;
}

function inViewport(rect: Rect, walk: Walk): boolean {
  return (
    rect.x < walk.viewport.width &&
    rect.x + rect.width > 0 &&
    rect.y < walk.viewport.height &&
    rect.y + rect.height > 0
  );
}

function roundRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/** Merges neighbouring text (not across block boundaries) and drops markers. */
function settle(pending: Pending[]): SnapNode[] {
  const out: SnapNode[] = [];
  let joinable = false;
  for (const item of pending) {
    if (item === BREAK) {
      joinable = false;
      continue;
    }
    const last = out.at(-1);
    if (item.kind === 'text' && joinable && last?.kind === 'text') {
      last.text = truncate(`${last.text} ${item.text}`, MAX_TEXT);
      last.inViewport ||= item.inViewport;
    } else {
      out.push(item);
    }
    joinable = item.kind === 'text';
  }
  return out;
}
