/**
 * Trusted input for Chrome through `chrome.debugger` (the DevTools protocol's
 * Input domain). Events sent this way are indistinguishable from a real mouse
 * and keyboard, so they work on sites that ignore script-made events.
 *
 * Chrome can't grant `debugger` at runtime (it isn't allowed in
 * `optional_permissions`), and asking for it at install adds a strong
 * warning. So store builds leave it out; it's available in builds made with
 * TABNAUT_TRUSTED_INPUT=1 and in e2e builds, and the user turns it on in
 * Settings. While attached, Chrome shows its "started debugging this
 * browser" bar, which is also a clear sign the agent is acting.
 */
import type { KeyChord } from '@/perception/keys';

const PROTOCOL = '1.3';

type Debugger = typeof browser.debugger;

export interface TrustedInput {
  click(tabId: number, x: number, y: number): Promise<void>;
  key(tabId: number, chord: KeyChord): Promise<void>;
  /** Detaches from the tab, hiding Chrome's debugging bar. */
  release(tabId: number): Promise<void>;
}

/** The debugger API, when this build has the permission. */
export function debuggerApi(): Debugger | null {
  const api = (browser as { debugger?: Debugger }).debugger;
  return typeof api?.attach === 'function' ? api : null;
}

function modifiers(chord: KeyChord): number {
  return (chord.alt ? 1 : 0) | (chord.ctrl ? 2 : 0) | (chord.meta ? 4 : 0) | (chord.shift ? 8 : 0);
}

export class DebuggerInput implements TrustedInput {
  readonly #api: Debugger;
  readonly #attached = new Set<number>();

  constructor(api: Debugger) {
    this.#api = api;
    api.onDetach.addListener((source) => {
      if (source.tabId !== undefined) this.#attached.delete(source.tabId);
    });
  }

  async #attach(tabId: number): Promise<void> {
    if (this.#attached.has(tabId)) return;
    await this.#api.attach({ tabId }, PROTOCOL);
    this.#attached.add(tabId);
  }

  async #send(tabId: number, method: string, params: Record<string, unknown>): Promise<void> {
    await this.#attach(tabId);
    await this.#api.sendCommand({ tabId }, method, params);
  }

  async click(tabId: number, x: number, y: number): Promise<void> {
    const base = { x, y, button: 'left', clickCount: 1 };
    await this.#send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.#send(tabId, 'Input.dispatchMouseEvent', {
      ...base,
      type: 'mousePressed',
      buttons: 1,
    });
    await this.#send(tabId, 'Input.dispatchMouseEvent', {
      ...base,
      type: 'mouseReleased',
      buttons: 0,
    });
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

  async release(tabId: number): Promise<void> {
    if (!this.#attached.delete(tabId)) return;
    try {
      await this.#api.detach({ tabId });
    } catch {
      // Already detached (tab closed, or the user dismissed the bar).
    }
  }
}
