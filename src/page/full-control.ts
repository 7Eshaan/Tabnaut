/**
 * Full control in Chrome, through `chrome.debugger` (the DevTools protocol),
 * for the tabs of a running task (ADR 0031):
 *
 * - real mouse and keyboard input, indistinguishable from a person's, so it
 *   works on sites that ignore script-made events, and with hover, drag,
 *   double and right clicks;
 * - the browser's own dialogs (`alert`, `confirm`, `prompt`), which block the
 *   page until they're answered;
 * - the tab's network requests, so a step waits for the answers it set off;
 * - screenshots, without asking for access to every site;
 * - which elements have click handlers, for the page reader.
 *
 * Chrome can't grant `debugger` at runtime, so the Chrome build asks for it
 * at install. While attached, Chrome shows its "started debugging this
 * browser" bar, a clear sign the agent is at work. If the user cancels the
 * bar, Tabnaut stops using the debugger in that tab until the task ends, and
 * falls back to script-made events.
 *
 * Firefox has no equivalent for extensions: there, `fullControlApi` is null.
 */
import type { KeyChord } from '@/perception/keys';
import type { Rect } from '@/perception/types';

const PROTOCOL = '1.3';
/** Requests worth waiting for after a step: the answers pages fill themselves in from. */
const WAITED_FOR = new Set(['Document', 'XHR', 'Fetch', 'Script']);
/** Quiet time on the network that counts as idle, and how long to watch at least. */
const NETWORK_QUIET_MS = 300;
const NETWORK_MIN_MS = 200;
/** Requests that start this soon after a step count as the step's. */
const STEP_REQUESTS_MS = 1_500;
/** Steps a drag moves through, so drag libraries see the pointer travel. */
const DRAG_STEPS = 12;
const SCREENSHOT_TIMEOUT_MS = 8_000;

type Debugger = typeof browser.debugger;
type Params = Record<string, unknown>;

export interface Point {
  x: number;
  y: number;
}

export type MouseButton = 'left' | 'right' | 'middle';

/** A dialog the page opened with `alert`, `confirm`, `prompt` or on leaving. */
export interface PageDialog {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  /** For `prompt`: the text the page suggests. */
  defaultPrompt?: string;
  url: string;
}

/** A dialog that closed without Tabnaut answering it: the user did, or Chrome closed it. */
export interface ClosedDialog {
  dialog: PageDialog;
  /** How it was answered: OK (true) or Cancel. */
  accepted: boolean;
}

export interface Screenshot {
  /** Base64 JPEG. */
  data: string;
  mediaType: 'image/jpeg';
  width: number;
  height: number;
  /** Image pixels per CSS pixel of the page. */
  scale: number;
}

/** Waits for the network requests a step set off. */
export interface NetworkWatch {
  /** Resolves when the requests started since the watch began are done (or after `maxMs`). */
  idle(maxMs: number): Promise<void>;
}

export interface FullControl {
  /** False when the user closed Chrome's debugging bar for the tab, or attaching failed. */
  usable(tabId: number): boolean;
  click(
    tabId: number,
    at: Point,
    options?: { button?: MouseButton; count?: number },
  ): Promise<void>;
  hover(tabId: number, at: Point): Promise<void>;
  /** Drags from one point to another, with the browser's own drag and drop when the page starts one. */
  drag(tabId: number, from: Point, to: Point): Promise<void>;
  key(tabId: number, chord: KeyChord): Promise<void>;
  /** Types text into whatever has focus, key by key. */
  type(tabId: number, text: string): Promise<void>;
  network(tabId: number): Promise<NetworkWatch>;
  /** The dialog open in the tab, if any. */
  dialog(tabId: number): PageDialog | null;
  /** Resolves when the tab opens a dialog; `cancel` stops waiting. */
  dialogOpened(tabId: number): { opened: Promise<PageDialog>; cancel(): void };
  answerDialog(tabId: number, accept: boolean, text?: string): Promise<void>;
  /** The last dialog that closed without Tabnaut answering it, once: reading it forgets it. */
  closedByBrowser(tabId: number): ClosedDialog | null;
  /** The visible part of the tab, as a JPEG no larger than `maxEdge` on its long side. */
  screenshot(tabId: number, maxEdge: number): Promise<Screenshot>;
  /**
   * Where the top document has elements with click handlers but nothing else
   * marking them as controls (no role, tabindex or native control), in its
   * viewport's CSS pixels.
   */
  clickableRects(tabId: number): Promise<Rect[]>;
  /** Detaches from the tab, hiding Chrome's debugging bar. */
  release(tabId: number): Promise<void>;
}

/** The debugger API, when this build has the permission (Chrome only). */
export function fullControlApi(): Debugger | null {
  const api = (browser as { debugger?: Debugger }).debugger;
  return typeof api?.attach === 'function' ? api : null;
}

/** US keyboard positions for the characters `type` sends as key presses. */
const PUNCTUATION: Record<string, [code: string, keyCode: number, shift: boolean]> = {
  ' ': ['Space', 32, false],
  '-': ['Minus', 189, false],
  _: ['Minus', 189, true],
  '=': ['Equal', 187, false],
  '+': ['Equal', 187, true],
  '[': ['BracketLeft', 219, false],
  '{': ['BracketLeft', 219, true],
  ']': ['BracketRight', 221, false],
  '}': ['BracketRight', 221, true],
  '\\': ['Backslash', 220, false],
  '|': ['Backslash', 220, true],
  ';': ['Semicolon', 186, false],
  ':': ['Semicolon', 186, true],
  "'": ['Quote', 222, false],
  '"': ['Quote', 222, true],
  ',': ['Comma', 188, false],
  '<': ['Comma', 188, true],
  '.': ['Period', 190, false],
  '>': ['Period', 190, true],
  '/': ['Slash', 191, false],
  '?': ['Slash', 191, true],
  '`': ['Backquote', 192, false],
  '~': ['Backquote', 192, true],
  '!': ['Digit1', 49, true],
  '@': ['Digit2', 50, true],
  '#': ['Digit3', 51, true],
  $: ['Digit4', 52, true],
  '%': ['Digit5', 53, true],
  '^': ['Digit6', 54, true],
  '&': ['Digit7', 55, true],
  '*': ['Digit8', 56, true],
  '(': ['Digit9', 57, true],
  ')': ['Digit0', 48, true],
};

/** The key that types `char` on a US keyboard, or null for characters to insert as text. */
export function keyFor(
  char: string,
): { key: string; code: string; keyCode: number; shift: boolean } | null {
  if (/^[a-z]$/.test(char)) {
    return {
      key: char,
      code: `Key${char.toUpperCase()}`,
      keyCode: char.toUpperCase().charCodeAt(0),
      shift: false,
    };
  }
  if (/^[A-Z]$/.test(char)) {
    return { key: char, code: `Key${char}`, keyCode: char.charCodeAt(0), shift: true };
  }
  if (/^[0-9]$/.test(char)) {
    return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), shift: false };
  }
  const known = PUNCTUATION[char];
  return known ? { key: char, code: known[0], keyCode: known[1], shift: known[2] } : null;
}

/** Text longer than this goes in at once rather than key by key. */
const KEY_BY_KEY_LIMIT = 200;

function modifiers(chord: KeyChord): number {
  return (chord.alt ? 1 : 0) | (chord.ctrl ? 2 : 0) | (chord.meta ? 4 : 0) | (chord.shift ? 8 : 0);
}

/** The most click-handler rects passed to the page reader. */
const MAX_CLICKABLE = 400;
/** Elements that are controls anyway, or whose handlers mean nothing on their own. */
const NATIVE_TAGS =
  /^(a|area|button|input|select|textarea|summary|details|label|option|video|audio|iframe|frame|body|html|canvas)$/i;
/** Attributes that already make an element a control for the page reader. */
const CONTROL_ATTRIBUTES = new Set(['role', 'tabindex', 'onclick', 'contenteditable']);

/** The parts of `DOMSnapshot.captureSnapshot` the click-handler scan reads. */
export interface DomSnapshot {
  strings: string[];
  documents: Array<{
    nodes: {
      nodeName?: number[];
      attributes?: number[][];
      isClickable?: { index: number[] };
    };
    layout: { nodeIndex: number[]; bounds: number[][] };
    scrollOffsetX?: number;
    scrollOffsetY?: number;
  }>;
}

/**
 * Where the top document has elements Chrome says respond to clicks (a click
 * or mouse listener of their own) but that nothing else marks as controls,
 * in its viewport's CSS pixels.
 */
export function clickableIn(snapshot: DomSnapshot): Rect[] {
  const doc = snapshot.documents[0];
  if (!doc) return [];
  const { nodes, layout } = doc;
  const layoutOf = new Map(layout.nodeIndex.map((node, index) => [node, index]));
  const scrollX = doc.scrollOffsetX ?? 0;
  const scrollY = doc.scrollOffsetY ?? 0;
  const out: Rect[] = [];
  for (const node of nodes.isClickable?.index ?? []) {
    if (out.length >= MAX_CLICKABLE) break;
    const name = snapshot.strings[nodes.nodeName?.[node] ?? -1] ?? '';
    if (NATIVE_TAGS.test(name)) continue;
    const attributes = nodes.attributes?.[node] ?? [];
    let control = false;
    for (let at = 0; at < attributes.length; at += 2) {
      const attribute = (snapshot.strings[attributes[at] ?? -1] ?? '').toLowerCase();
      if (CONTROL_ATTRIBUTES.has(attribute)) control = true;
    }
    if (control) continue;
    const box = layout.bounds[layoutOf.get(node) ?? -1];
    if (!box) continue;
    const [x = 0, y = 0, width = 0, height = 0] = box;
    if (width < 4 || height < 4) continue;
    out.push({ x: x - scrollX, y: y - scrollY, width, height });
  }
  return out;
}

/**
 * React keeps its handlers on the root, not on each element, so Chrome
 * doesn't see them there: this reads them from each element's React props,
 * in the page's own world (see `clickableRects`).
 */
const FIND_REACT_CLICKABLE = `(() => {
  const out = [];
  const NATIVE = ${NATIVE_TAGS.toString()};
  const REACT = ['onClick', 'onMouseDown', 'onMouseUp', 'onPointerDown', 'onPointerUp', 'onTouchStart'];
  const started = performance.now();
  const walk = (root) => {
    for (const element of root.querySelectorAll('*')) {
      // A big page gets what fits in a moment: this runs before every page read.
      if (out.length >= ${MAX_CLICKABLE} || performance.now() - started > 60) return;
      if (element.shadowRoot) walk(element.shadowRoot);
      if (NATIVE.test(element.localName) || element.isContentEditable) continue;
      if (element.hasAttribute('role') || element.hasAttribute('tabindex') || element.hasAttribute('onclick')) continue;
      const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'));
      const props = key ? element[key] : null;
      if (!props || typeof props !== 'object' || !REACT.some((name) => typeof props[name] === 'function')) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      out.push([rect.x, rect.y, rect.width, rect.height]);
    }
  };
  // Only pages that use React have the props to look for.
  if (document.querySelector('[data-reactroot], #root, #__next, #app')) walk(document);
  return out;
})()`;

interface TabState {
  attached: Promise<void>;
  dialog: PageDialog | null;
  dialogWaiters: Set<(dialog: PageDialog) => void>;
  /** Whether Tabnaut is answering the open dialog (so its closing isn't Chrome's doing). */
  answering: boolean;
  closedByBrowser: ClosedDialog | null;
  /** Requests in flight: when each started. */
  requests: Map<string, number>;
  /** When a request last started or ended. */
  lastNetwork: number;
  /** The data of a drag the browser handed over (`Input.dragIntercepted`). */
  dragData: unknown;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class DebuggerControl implements FullControl {
  readonly #api: Debugger;
  readonly #tabs = new Map<number, TabState>();
  /** Tabs where the user cancelled Chrome's debugging bar, or attaching failed. */
  readonly #unusable = new Set<number>();

  constructor(api: Debugger) {
    this.#api = api;
    api.onDetach.addListener((source, reason) => {
      if (source.tabId === undefined) return;
      this.#tabs.delete(source.tabId);
      // The user said no to debugging this tab: respect it until the task ends.
      if (reason === 'canceled_by_user') this.#unusable.add(source.tabId);
    });
    api.onEvent.addListener((source, method, params) => {
      const tab = source.tabId === undefined ? undefined : this.#tabs.get(source.tabId);
      if (tab) this.#onEvent(tab, method, (params ?? {}) as Params);
    });
  }

  #onEvent(tab: TabState, method: string, params: Params): void {
    switch (method) {
      case 'Page.javascriptDialogOpening': {
        const dialog: PageDialog = {
          type: params.type as PageDialog['type'],
          message: String(params.message ?? ''),
          url: String(params.url ?? ''),
          ...(typeof params.defaultPrompt === 'string' && params.defaultPrompt
            ? { defaultPrompt: params.defaultPrompt }
            : {}),
        };
        tab.dialog = dialog;
        for (const wake of tab.dialogWaiters) wake(dialog);
        break;
      }
      case 'Page.javascriptDialogClosed':
        if (tab.dialog && !tab.answering) {
          tab.closedByBrowser = { dialog: tab.dialog, accepted: params.result === true };
        }
        tab.dialog = null;
        break;
      case 'Network.requestWillBeSent':
        if (WAITED_FOR.has(String(params.type))) {
          tab.requests.set(String(params.requestId), Date.now());
          tab.lastNetwork = Date.now();
        }
        break;
      case 'Network.loadingFinished':
      case 'Network.loadingFailed':
        if (tab.requests.delete(String(params.requestId))) tab.lastNetwork = Date.now();
        break;
      case 'Input.dragIntercepted':
        tab.dragData = params.data;
        break;
    }
  }

  usable(tabId: number): boolean {
    return !this.#unusable.has(tabId);
  }

  async #attach(tabId: number): Promise<TabState> {
    if (this.#unusable.has(tabId)) throw new Error('Full control is off for this tab.');
    let tab = this.#tabs.get(tabId);
    if (!tab) {
      const state: TabState = {
        attached: Promise.resolve(),
        dialog: null,
        dialogWaiters: new Set(),
        answering: false,
        closedByBrowser: null,
        requests: new Map(),
        lastNetwork: 0,
        dragData: null,
      };
      state.attached = (async () => {
        try {
          await this.#api.attach({ tabId }, PROTOCOL);
        } catch (error) {
          // Already attached (by this panel, after a reload), or not allowed on this page.
          if (!/already attached/i.test(String(error))) {
            this.#tabs.delete(tabId);
            this.#unusable.add(tabId);
            throw error;
          }
        }
        await this.#api.sendCommand({ tabId }, 'Page.enable', {});
        await this.#api.sendCommand({ tabId }, 'Network.enable', {}).catch(() => undefined);
      })();
      this.#tabs.set(tabId, state);
      tab = state;
    }
    await tab.attached;
    return tab;
  }

  async #send<T = unknown>(tabId: number, method: string, params: Params = {}): Promise<T> {
    await this.#attach(tabId);
    return (await this.#api.sendCommand({ tabId }, method, params)) as T;
  }

  async #mouse(tabId: number, type: string, at: Point, extra: Params = {}): Promise<void> {
    await this.#send(tabId, 'Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...extra });
  }

  async click(
    tabId: number,
    at: Point,
    { button = 'left', count = 1 }: { button?: MouseButton; count?: number } = {},
  ): Promise<void> {
    const buttons = { left: 1, right: 2, middle: 4 }[button];
    await this.#mouse(tabId, 'mouseMoved', at);
    for (let click = 1; click <= count; click++) {
      await this.#mouse(tabId, 'mousePressed', at, { button, buttons, clickCount: click });
      await this.#mouse(tabId, 'mouseReleased', at, { button, buttons: 0, clickCount: click });
    }
  }

  async hover(tabId: number, at: Point): Promise<void> {
    await this.#mouse(tabId, 'mouseMoved', at);
  }

  async drag(tabId: number, from: Point, to: Point): Promise<void> {
    const tab = await this.#attach(tabId);
    tab.dragData = null;
    // A drag the page hands to the browser (draggable="true") is handed back
    // to Tabnaut, which then plays the drag events where they'd land.
    const intercepting = await this.#send(tabId, 'Input.setInterceptDrags', { enabled: true })
      .then(() => true)
      .catch(() => false);
    try {
      await this.#mouse(tabId, 'mouseMoved', from);
      await this.#mouse(tabId, 'mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
      for (let step = 1; step <= DRAG_STEPS; step++) {
        const at = {
          x: from.x + ((to.x - from.x) * step) / DRAG_STEPS,
          y: from.y + ((to.y - from.y) * step) / DRAG_STEPS,
        };
        await this.#mouse(tabId, 'mouseMoved', at, { button: 'left', buttons: 1 });
        // Let the page draw between moves, as it would for a hand on a mouse.
        await sleep(16);
        if (tab.dragData) break;
      }
      if (tab.dragData) {
        const data = tab.dragData;
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await this.#send(tabId, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
        }
      }
      await this.#mouse(tabId, 'mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
    } finally {
      tab.dragData = null;
      if (intercepting) {
        await this.#send(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(
          () => undefined,
        );
      }
    }
  }

  async key(tabId: number, chord: KeyChord): Promise<void> {
    const { key } = chord;
    const params = {
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
      modifiers: modifiers(chord),
    };
    await this.#send(tabId, 'Input.dispatchKeyEvent', {
      ...params,
      type: key.text ? 'keyDown' : 'rawKeyDown',
      ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}),
    });
    await this.#send(tabId, 'Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
  }

  async type(tabId: number, text: string): Promise<void> {
    if (text.length > KEY_BY_KEY_LIMIT) {
      await this.#send(tabId, 'Input.insertText', { text });
      return;
    }
    for (const char of text) {
      const key = keyFor(char);
      if (!key) {
        // Accents, other scripts, emoji and line breaks go in as text.
        await this.#send(tabId, 'Input.insertText', { text: char });
        continue;
      }
      const params = {
        key: key.key,
        code: key.code,
        windowsVirtualKeyCode: key.keyCode,
        nativeVirtualKeyCode: key.keyCode,
        modifiers: key.shift ? 8 : 0,
      };
      await this.#send(tabId, 'Input.dispatchKeyEvent', {
        ...params,
        type: 'keyDown',
        text: char,
        unmodifiedText: char,
      });
      await this.#send(tabId, 'Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
    }
  }

  async network(tabId: number): Promise<NetworkWatch> {
    const tab = await this.#attach(tabId);
    const since = Date.now();
    return {
      idle: async (maxMs) => {
        const until = since + maxMs;
        await sleep(Math.max(0, since + NETWORK_MIN_MS - Date.now()));
        while (Date.now() < until) {
          // What the step set off starts soon after it; later requests are the page's own polling.
          const waiting = [...tab.requests.values()].some(
            (started) => started >= since && started - since <= STEP_REQUESTS_MS,
          );
          if (!waiting && Date.now() - tab.lastNetwork >= NETWORK_QUIET_MS) return;
          await sleep(50);
        }
      },
    };
  }

  dialog(tabId: number): PageDialog | null {
    return this.#tabs.get(tabId)?.dialog ?? null;
  }

  dialogOpened(tabId: number): { opened: Promise<PageDialog>; cancel(): void } {
    const tab = this.#tabs.get(tabId);
    let wake: ((dialog: PageDialog) => void) | null = null;
    const opened = new Promise<PageDialog>((resolve) => {
      if (!tab) return;
      if (tab.dialog) {
        resolve(tab.dialog);
        return;
      }
      wake = resolve;
      tab.dialogWaiters.add(resolve);
    });
    return {
      opened,
      cancel: () => {
        if (wake) tab?.dialogWaiters.delete(wake);
      },
    };
  }

  async answerDialog(tabId: number, accept: boolean, text?: string): Promise<void> {
    const tab = this.#tabs.get(tabId);
    if (tab) tab.answering = true;
    try {
      await this.#send(tabId, 'Page.handleJavaScriptDialog', {
        accept,
        ...(text !== undefined ? { promptText: text } : {}),
      });
    } finally {
      if (tab) {
        tab.answering = false;
        tab.dialog = null;
      }
    }
  }

  closedByBrowser(tabId: number): ClosedDialog | null {
    const tab = this.#tabs.get(tabId);
    const closed = tab?.closedByBrowser ?? null;
    if (tab) tab.closedByBrowser = null;
    return closed;
  }

  async screenshot(tabId: number, maxEdge: number): Promise<Screenshot> {
    const capture = (async () => {
      const metrics = await this.#send<{
        cssVisualViewport: { clientWidth: number; clientHeight: number };
      }>(tabId, 'Page.getLayoutMetrics');
      const { data } = await this.#send<{ data: string }>(tabId, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: 85,
      });
      return { data, viewport: metrics.cssVisualViewport };
    })();
    const timeout = sleep(SCREENSHOT_TIMEOUT_MS).then(() => {
      throw new Error(
        'The tab didn’t give a screenshot in time. Bring it to the front and try again.',
      );
    });
    const { data, viewport } = await Promise.race([capture, timeout]);
    return resizeCapture(data, viewport.clientWidth, viewport.clientHeight, maxEdge);
  }

  async clickableRects(tabId: number): Promise<Rect[]> {
    const out: Rect[] = [];
    try {
      // Chrome's own view: one call for the whole top document.
      const snapshot = await this.#send<DomSnapshot>(tabId, 'DOMSnapshot.captureSnapshot', {
        computedStyles: [],
      });
      out.push(...clickableIn(snapshot));
    } catch {
      // Not on this page (a PDF, say): the reader goes by what the markup says.
    }
    try {
      const reply = await this.#send<{ result?: { value?: unknown } }>(tabId, 'Runtime.evaluate', {
        expression: FIND_REACT_CLICKABLE,
        returnByValue: true,
        silent: true,
      });
      const value = reply.result?.value;
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (!Array.isArray(entry) || entry.length !== 4) continue;
          const [x = 0, y = 0, width = 0, height = 0] = entry as number[];
          out.push({ x, y, width, height });
        }
      }
    } catch {
      // The page's own script world isn't reachable; Chrome's view is enough.
    }
    return out.slice(0, MAX_CLICKABLE);
  }

  async release(tabId: number): Promise<void> {
    this.#unusable.delete(tabId);
    if (!this.#tabs.delete(tabId)) return;
    try {
      await this.#api.detach({ tabId });
    } catch {
      // Already detached (tab closed, or the user dismissed the bar).
    }
  }
}

/**
 * Scales a capture (in device pixels) to the page's CSS size, or smaller to
 * fit `maxEdge`, so a point in the image maps to the page by one factor.
 */
export async function resizeCapture(
  base64: string,
  cssWidth: number,
  cssHeight: number,
  maxEdge: number,
): Promise<Screenshot> {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const scale = Math.min(1, maxEdge / Math.max(cssWidth, cssHeight, 1));
  const width = Math.max(1, Math.round(cssWidth * scale));
  const height = Math.max(1, Math.round(cssHeight * scale));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable.');
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let at = 0; at < buffer.length; at += 0x8000) {
    binary += String.fromCharCode(...buffer.subarray(at, at + 0x8000));
  }
  return { data: btoa(binary), mediaType: 'image/jpeg', width, height, scale };
}
