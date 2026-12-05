/**
 * What the agent shows on the page while it works: a frame around the
 * viewport (so it's always clear Tabnaut is acting), and a short highlight on
 * each element just before it's used. Like the label overlay, it lives in a
 * closed shadow root, ignores the mouse and is styled through the CSSOM.
 */
import { frameOffset } from './dom';

const ACCENT = '#1f5fbf';
const PAUSED = '#868e96';
const HIGHLIGHT_MS = 900;

export type WorkingState = 'working' | 'paused' | 'off';

export class AgentOverlay {
  #host: HTMLElement | null = null;
  #frame: HTMLElement | null = null;
  #pill: HTMLElement | null = null;
  #layer: HTMLElement | null = null;
  #state: WorkingState = 'off';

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

  highlight(element: Element, label: string): void {
    this.#mount();
    const layer = this.#layer;
    if (!layer) return;
    const box = element.getBoundingClientRect();
    const offset = frameOffset(element.ownerDocument, this.doc);
    const outline = this.doc.createElement('div');
    Object.assign(outline.style, {
      position: 'fixed',
      left: `${box.x + offset.x - 3}px`,
      top: `${box.y + offset.y - 3}px`,
      width: `${box.width + 6}px`,
      height: `${box.height + 6}px`,
      border: `2px solid ${ACCENT}`,
      borderRadius: '4px',
      background: 'rgba(31, 95, 191, 0.12)',
      boxSizing: 'border-box',
    });
    const tag = this.doc.createElement('span');
    tag.textContent = label;
    Object.assign(tag.style, {
      position: 'absolute',
      left: '-2px',
      top: box.y + offset.y > 20 ? '-20px' : '100%',
      background: ACCENT,
      color: '#fff',
      font: '500 11px/16px system-ui, sans-serif',
      padding: '1px 6px',
      borderRadius: '3px',
      whiteSpace: 'nowrap',
    });
    outline.append(tag);
    layer.append(outline);
    setTimeout(() => {
      outline.remove();
      if (this.#state === 'off' && !layer.childElementCount) this.#unmount();
    }, HIGHLIGHT_MS);
  }

  #unmount(): void {
    this.#host?.remove();
    this.#host = null;
    this.#frame = null;
    this.#pill = null;
    this.#layer = null;
  }
}
