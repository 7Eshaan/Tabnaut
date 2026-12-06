/**
 * What the agent shows on the page while it works: a frame around the
 * viewport (so it's always clear Tabnaut is acting), a short highlight on
 * each element just before it's used, and a held one on the element a
 * confirmation is about, until the user decides. Like the label overlay, it
 * lives in a closed shadow root, ignores the mouse and is styled through the
 * CSSOM.
 */
import { frameOffset } from './dom';

const ACCENT = '#1f5fbf';
const DANGER = '#b3263e';
const PAUSED = '#868e96';
const HIGHLIGHT_MS = 900;

export type WorkingState = 'working' | 'paused' | 'off';
/** A held highlight's colour: the accent, or red for a step that's hard to undo. */
export type HoldTone = 'routine' | 'danger';

interface Held {
  outline: HTMLElement;
  stop: () => void;
}

export class AgentOverlay {
  #host: HTMLElement | null = null;
  #frame: HTMLElement | null = null;
  #pill: HTMLElement | null = null;
  #layer: HTMLElement | null = null;
  #state: WorkingState = 'off';
  #held: Held | null = null;
  /** Highlights still showing, cleared when an element is held so only that one is outlined. */
  #flashes = new Set<HTMLElement>();

  private readonly doc: Document;

  constructor(doc: Document) {
    this.doc = doc;
  }

  get host(): Element | null {
    return this.#host;
  }

  #mount(): void {
    if (this.#host?.isConnected) return;
    const doc = this.doc;
    const host = doc.createElement('tabnaut-agent');
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483647',
      contain: 'strict',
    });
    const root = host.attachShadow({ mode: 'closed' });
    const frame = doc.createElement('div');
    Object.assign(frame.style, { position: 'fixed', inset: '0', display: 'none' });
    const pill = doc.createElement('div');
    Object.assign(pill.style, {
      position: 'fixed',
      right: '12px',
      bottom: '12px',
      padding: '4px 10px',
      borderRadius: '999px',
      color: '#fff',
      font: '500 12px/18px system-ui, sans-serif',
      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.25)',
    });
    frame.append(pill);
    const layer = doc.createElement('div');
    root.append(frame, layer);
    doc.documentElement.append(host);
    this.#host = host;
    this.#frame = frame;
    this.#pill = pill;
    this.#layer = layer;
  }

  setWorking(state: WorkingState): void {
    this.#state = state;
    if (state === 'off') {
      this.release();
      if (this.#frame) this.#frame.style.display = 'none';
      if (!this.#layer?.childElementCount) this.#unmount();
      return;
    }
    this.#mount();
    const color = state === 'working' ? ACCENT : PAUSED;
    if (this.#frame) {
      Object.assign(this.#frame.style, {
        display: 'block',
        boxShadow: `inset 0 0 0 3px ${color}`,
      });
    }
    if (this.#pill) {
      this.#pill.style.background = color;
      this.#pill.textContent =
        state === 'working' ? 'Tabnaut is working' : 'Tabnaut is paused · you have control';
    }
  }

  /** Outlines `element` for a moment, just before it's used. */
  highlight(element: Element, label: string): void {
    const outline = this.#outline(element, label, ACCENT);
    if (!outline) return;
    this.#flashes.add(outline);
    setTimeout(() => {
      this.#flashes.delete(outline);
      outline.remove();
      this.#tidy();
    }, HIGHLIGHT_MS);
  }

  /**
   * Keeps `element` outlined (following it as the page scrolls) until
   * `release`, so the user can see which element a confirmation is about.
   */
  hold(element: Element, label: string, tone: HoldTone = 'routine'): void {
    this.release();
    // The previous step's highlight may still be fading: only the element asked about is outlined.
    for (const flash of this.#flashes) flash.remove();
    this.#flashes.clear();
    const color = tone === 'danger' ? DANGER : ACCENT;
    const outline = this.#outline(element, label, color);
    if (!outline) return;
    const follow = () => this.#place(outline, element);
    const windows = new Set([this.doc.defaultView, element.ownerDocument.defaultView]);
    for (const win of windows) {
      win?.addEventListener('scroll', follow, { capture: true, passive: true });
      win?.addEventListener('resize', follow, { passive: true });
    }
    this.#held = {
      outline,
      stop: () => {
        for (const win of windows) {
          win?.removeEventListener('scroll', follow, { capture: true });
          win?.removeEventListener('resize', follow);
        }
      },
    };
  }

  /** Removes the held outline, if there is one. */
  release(): void {
    const held = this.#held;
    if (!held) return;
    this.#held = null;
    held.stop();
    held.outline.remove();
    this.#tidy();
  }

  /** Whether an element is held (for tests). */
  get holding(): boolean {
    return this.#held !== null;
  }

  #outline(element: Element, label: string, color: string): HTMLElement | null {
    this.#mount();
    const layer = this.#layer;
    if (!layer) return null;
    const outline = this.doc.createElement('div');
    Object.assign(outline.style, {
      position: 'fixed',
      border: `2px solid ${color}`,
      borderRadius: '4px',
      // The colour at 12% opacity.
      background: `${color}1f`,
      boxSizing: 'border-box',
    });
    const tag = this.doc.createElement('span');
    tag.textContent = label;
    Object.assign(tag.style, {
      position: 'absolute',
      left: '-2px',
      background: color,
      color: '#fff',
      font: '500 11px/16px system-ui, sans-serif',
      padding: '1px 6px',
      borderRadius: '3px',
      whiteSpace: 'nowrap',
    });
    outline.append(tag);
    this.#place(outline, element);
    layer.append(outline);
    return outline;
  }

  /** Puts `outline` around where `element` is now, with its label above it (or below, at the top). */
  #place(outline: HTMLElement, element: Element): void {
    const box = element.getBoundingClientRect();
    const offset = frameOffset(element.ownerDocument, this.doc);
    Object.assign(outline.style, {
      left: `${box.x + offset.x - 3}px`,
      top: `${box.y + offset.y - 3}px`,
      width: `${box.width + 6}px`,
      height: `${box.height + 6}px`,
    });
    const tag = outline.firstElementChild as HTMLElement | null;
    if (tag) tag.style.top = box.y + offset.y > 20 ? '-20px' : '100%';
  }

  #tidy(): void {
    if (this.#state === 'off' && !this.#layer?.childElementCount) this.#unmount();
  }

  #unmount(): void {
    this.#host?.remove();
    this.#host = null;
    this.#frame = null;
    this.#pill = null;
    this.#layer = null;
  }
}
