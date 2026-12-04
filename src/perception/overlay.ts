/**
 * Debug overlay: numbered boxes over the elements in the last snapshot, so a
 * person can see exactly what the model sees. It lives in a closed shadow
 * root, ignores the mouse, and is styled through the CSSOM so strict page
 * CSPs don't block it.
 */
import { frameOffset } from './dom';
import type { ElementRegistry } from './registry';

const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131'];

export class LabelOverlay {
  #host: HTMLElement | null = null;
  #layer: HTMLElement | null = null;
  #labels: Array<[number, number]> = [];
  #frame = 0;
  #timer = 0;
  readonly #schedule = () => {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      this.#draw();
    });
  };

  private readonly doc: Document;
  private readonly registry: ElementRegistry;

  constructor(doc: Document, registry: ElementRegistry) {
    this.doc = doc;
    this.registry = registry;
  }

  /** The overlay's host element, so the snapshot can skip it. */
  get host(): Element | null {
    return this.#host;
  }

  /** Shows labels for `[localId, label]` pairs; returns how many are on screen. */
  show(labels: Array<[number, number]>): number {
    this.#labels = labels;
    if (!this.#host) this.#mount();
    return this.#draw();
  }

  hide(): void {
    this.#host?.remove();
    this.#host = null;
    this.#layer = null;
    this.#labels = [];
    removeEventListener('scroll', this.#schedule, true);
    removeEventListener('resize', this.#schedule);
    clearInterval(this.#timer);
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
  }

  #mount(): void {
    const host = this.doc.createElement('tabnaut-labels');
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      pointerEvents: 'none',
      zIndex: '2147483647',
      contain: 'strict',
    });
    const root = host.attachShadow({ mode: 'closed' });
    const layer = this.doc.createElement('div');
    root.append(layer);
    this.doc.documentElement.append(host);
    this.#host = host;
    this.#layer = layer;
    addEventListener('scroll', this.#schedule, { capture: true, passive: true });
    addEventListener('resize', this.#schedule, { passive: true });
    // Pages also move things without scrolling (animations, lazy content).
    this.#timer = window.setInterval(this.#schedule, 400);
  }

  #draw(): number {
    const layer = this.#layer;
    if (!layer) return 0;
    const boxes: HTMLElement[] = [];
    const width = innerWidth;
    const height = innerHeight;
    for (const [localId, label] of this.#labels) {
      const element = this.registry.resolve(localId);
      if (!element) continue;
      const box = element.getBoundingClientRect();
      const offset = frameOffset(element.ownerDocument, this.doc);
      const x = box.x + offset.x;
      const y = box.y + offset.y;
      if (box.width === 0 || box.height === 0) continue;
      if (x > width || y > height || x + box.width < 0 || y + box.height < 0) continue;
      boxes.push(this.#box(label, x, y, box.width, box.height));
    }
    layer.replaceChildren(...boxes);
    return boxes.length;
  }

  #box(label: number, x: number, y: number, width: number, height: number): HTMLElement {
    const color = COLORS[label % COLORS.length] as string;
    const box = this.doc.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      left: `${x}px`,
      top: `${y}px`,
      width: `${width}px`,
      height: `${height}px`,
      outline: `2px solid ${color}`,
      outlineOffset: '-1px',
      boxSizing: 'border-box',
    });
    const tag = this.doc.createElement('span');
    tag.textContent = String(label);
    Object.assign(tag.style, {
      position: 'absolute',
      left: '-1px',
      top: y > 16 ? '-16px' : '0',
      background: color,
      color: '#fff',
      font: '600 11px/16px system-ui, sans-serif',
      padding: '0 4px',
      borderRadius: '3px',
      whiteSpace: 'nowrap',
    });
    box.append(tag);
    return box;
  }
}
