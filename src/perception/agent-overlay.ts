/**
 * What the agent shows on the page while it works:
 *
 * - a white frame around the viewport that slowly breathes, with two soft
 *   lights running round it, so it's always clear Tabnaut is acting;
 * - a pointer, white with a dark outline, that glides to each element before
 *   it's used and shows each click with a ripple;
 * - a short highlight on that element, and a held one on the element a
 *   confirmation is about, until the user decides.
 *
 * White with a dark contour shows on light and dark pages alike. Like the
 * label overlay, it lives in a closed shadow root, ignores the mouse and is
 * styled through the CSSOM; it moves with the Web Animations API, which page
 * CSPs don't block either. Only transforms and opacity animate, so the
 * compositor does the work, and with reduced motion nothing moves.
 */
import { frameOffset, visibleCenter } from './dom';

const WHITE = '255, 255, 255';
const INK = '10, 12, 16';
/** The cool grey that white light casts on a light page. */
const SLATE = '71, 85, 105';
const DANGER = '#b3263e';
/** The highlight labels: near-black glass with white text. */
const GLASS = `rgba(${INK}, 0.86)`;
const FONT = '500 12px/18px system-ui, -apple-system, "Segoe UI", sans-serif';

const HIGHLIGHT_MS = 900;
/** How long the pointer takes to reach its next element. */
export const GLIDE_MS = 240;
/** Without the working frame, the pointer goes this long after its last move. */
const POINTER_LINGER_MS = 1500;
const BREATHE_MS = 2800;
/** One lap of the lights round the frame. */
const LAP_MS = 9000;
/** How far the running lights reach into the page. */
const SHEEN_DEPTH = 26;

/**
 * How the frame and highlights look. White light shows as a glow on a dark
 * page; on a light one, only the shade round it shows, so there the glow is
 * a soft cool grey round white.
 */
interface Palette {
  /** The frame's edge: a white band with a line inside it. */
  ring: string;
  ringPaused: string;
  /** The radiance that breathes inside the edge. */
  glow: string;
  /** A running light: its bright core, the halo round it, and how far into the page it reaches (of the strip). */
  core: string;
  halo: string;
  reach: string;
  /** Round a highlighted element, outside its white border. */
  outline: string;
}

const ON_DARK: Palette = {
  ring: `inset 0 0 0 3px rgba(${WHITE}, 0.95), inset 0 0 0 4px rgba(${INK}, 0.3)`,
  ringPaused: `inset 0 0 0 3px rgba(${WHITE}, 0.5), inset 0 0 0 4px rgba(${INK}, 0.2)`,
  glow: `inset 0 0 16px 3px rgba(${WHITE}, 0.8), inset 0 0 46px 10px rgba(${WHITE}, 0.3)`,
  core: `rgba(${WHITE}, 0.95)`,
  halo: `rgba(${WHITE}, 0.45)`,
  reach: '100%',
  outline: `0 0 0 1px rgba(${INK}, 0.5), 0 0 14px 2px rgba(${WHITE}, 0.5)`,
};

const ON_LIGHT: Palette = {
  ring: `inset 0 0 0 3px rgb(${WHITE}), inset 0 0 0 4px rgba(${SLATE}, 0.3)`,
  ringPaused: `inset 0 0 0 3px rgb(${WHITE}), inset 0 0 0 4px rgba(${SLATE}, 0.18)`,
  glow: `inset 0 0 18px 3px rgba(${SLATE}, 0.2), inset 0 0 54px 10px rgba(${SLATE}, 0.09)`,
  core: `rgba(${SLATE}, 0.32)`,
  halo: `rgba(${SLATE}, 0.12)`,
  reach: '60%',
  outline: `0 0 0 1px rgba(${SLATE}, 0.55), 0 0 14px 3px rgba(${SLATE}, 0.28)`,
};

/** The arrow, in a 24 by 24 box, with its tip at (5, 2.5). */
const ARROW = 'M5 2.5V19.5L9 15.5L12 22.3L14.6 21.2L11.6 14.6H17.2Z';
const POINTER_SIZE = 26;
const TIP_X = (5 * POINTER_SIZE) / 24;
const TIP_Y = (2.5 * POINTER_SIZE) / 24;
/** Where the arrow's tip is in the pointer's box (for tests). */
export const POINTER_TIP = { x: TIP_X, y: TIP_Y };
const SVG = 'http://www.w3.org/2000/svg';

export type WorkingState = 'working' | 'paused' | 'off';
/** A held highlight's colour: white, or red for a step that's hard to undo. */
export type HoldTone = 'routine' | 'danger';
export type Edge = 'top' | 'right' | 'bottom' | 'left';

interface Held {
  outline: HTMLElement;
  stop: () => void;
}

interface Light {
  edge: Edge;
  element: HTMLElement;
  /** Where in the lap it starts, as a fraction: the two lights are half a lap apart. */
  phase: number;
  motion: Animation | null;
}

interface Point {
  x: number;
  y: number;
}

/** Starts an animation, where the browser has the Web Animations API. */
function play(
  element: Element,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  return typeof element.animate === 'function' ? element.animate(frames, options) : null;
}

/** How long each running light is, for a viewport this size. */
export function lightLength(width: number, height: number): number {
  const short = Math.min(width, height);
  return Math.round(Math.min(Math.max(short * 0.4, 140), 320, short));
}

/**
 * Keyframes that run a light `length` long along `edge` for its part of one
 * lap round a `width` by `height` viewport, clockwise from the top left. Off
 * its part, the light waits just past the end of its edge, out of sight.
 */
export function lapFrames(edge: Edge, width: number, height: number, length: number): Keyframe[] {
  const lap = 2 * (width + height);
  const start = { top: 0, right: width, bottom: width + height, left: 2 * width + height }[edge];
  const span = edge === 'top' || edge === 'bottom' ? width : height;
  /** The light's place once its head is `u` along the edge. */
  const at = (u: number) => {
    const shift = Math.round(u * 10) / 10;
    switch (edge) {
      case 'top':
        return `translate3d(${shift - length}px, 0, 0)`;
      case 'right':
        return `translate3d(0, ${shift - length}px, 0)`;
      case 'bottom':
        return `translate3d(${width - shift}px, 0, 0)`;
      case 'left':
        return `translate3d(0, ${height - shift}px, 0)`;
    }
  };
  const enter = start / lap;
  const leave = (start + span + length) / lap;
  if (leave <= 1) {
    return [
      { offset: 0, transform: at(0) },
      { offset: enter, transform: at(0) },
      { offset: leave, transform: at(span + length) },
      { offset: 1, transform: at(span + length) },
    ];
  }
  // The light's tail is still on this edge when the next lap starts.
  const carried = lap - start;
  const gone = leave - 1;
  return [
    { offset: 0, transform: at(carried) },
    { offset: gone, transform: at(span + length) },
    { offset: gone, transform: at(0) },
    { offset: enter, transform: at(0) },
    { offset: 1, transform: at(carried) },
  ];
}

/** A light's glow: brightest at the edge, fading along it and into the page. */
function lightBackground(edge: Edge, palette: Palette): string {
  const across = edge === 'top' || edge === 'bottom';
  const size = across ? `50% ${palette.reach}` : `${palette.reach} 50%`;
  const at = { top: '50% 0%', bottom: '50% 100%', left: '0% 50%', right: '100% 50%' }[edge];
  return `radial-gradient(${size} at ${at}, ${palette.core}, ${palette.halo} 34%, transparent 76%)`;
}

/** The relative luminance of an sRGB colour with channels from 0 to 1. */
function luminance([r, g, b]: number[]): number {
  const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r ?? 0) + 0.7152 * linear(g ?? 0) + 0.0722 * linear(b ?? 0);
}

/** A computed colour as sRGB channels and alpha, from 0 to 1 (null if it can't be read). */
function channels(color: string, doc: Document): number[] | null {
  const rgb = /^rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\)$/.exec(
    color.replace(/\s+/g, ' ').trim(),
  );
  if (rgb) {
    const alpha = rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1);
    return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255, alpha];
  }
  // Another colour space (oklch, lab, color()): a canvas converts it.
  try {
    const context = doc.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r / 255, g / 255, b / 255, a / 255];
  } catch {
    return null;
  }
}

/** How light the page is behind `(x, y)`, or null when an image or gradient is there. */
function luminanceAt(doc: Document, x: number, y: number): number | null {
  const win = doc.defaultView;
  if (!win) return null;
  for (let element = doc.elementFromPoint(x, y); element; element = element.parentElement) {
    const style = win.getComputedStyle(element);
    const color = channels(style.backgroundColor, doc);
    if (color && (color[3] ?? 0) > 0.5) return luminance(color);
    if (style.backgroundImage !== 'none') return null;
  }
  // Nothing painted there: the canvas, which is dark only in a dark colour scheme.
  const scheme = String(win.getComputedStyle(doc.documentElement).colorScheme ?? '');
  const dark =
    scheme.includes('dark') &&
    (!scheme.includes('light') || win.matchMedia?.('(prefers-color-scheme: dark)').matches);
  return dark ? 0 : 1;
}

/** Whether the page is light near its edges, where the frame is, by a few points' backgrounds. */
export function lightPage(doc: Document): boolean {
  const win = doc.defaultView;
  if (!win || typeof doc.elementFromPoint !== 'function') return true;
  const width = win.innerWidth;
  const height = win.innerHeight;
  const points = [
    [width / 2, 8],
    [width / 2, height - 8],
    [8, height / 2],
    [width - 8, height / 2],
    [width / 2, height / 2],
  ] as const;
  let light = 0;
  let dark = 0;
  for (const [x, y] of points) {
    const shade = luminanceAt(doc, x, y);
    if (shade === null) continue;
    if (shade > 0.3) light++;
    else dark++;
  }
  return light >= dark;
}

/** Where the pointer's box goes so its tip is at `point`. */
function pointerTransform({ x, y }: Point): string {
  return `translate3d(${Math.round((x - TIP_X) * 10) / 10}px, ${Math.round((y - TIP_Y) * 10) / 10}px, 0)`;
}

export class AgentOverlay {
  #host: HTMLElement | null = null;
  #frame: HTMLElement | null = null;
  #ring: HTMLElement | null = null;
  #glow: HTMLElement | null = null;
  #sheen: HTMLElement | null = null;
  #dot: HTMLElement | null = null;
  #status: HTMLElement | null = null;
  #layer: HTMLElement | null = null;
  #pointer: HTMLElement | null = null;
  #arrow: HTMLElement | null = null;
  #lights: Light[] = [];
  /** The frame's breathing, while it runs. */
  #motion: Animation[] = [];
  #state: WorkingState = 'off';
  #palette: Palette = ON_LIGHT;
  #held: Held | null = null;
  /** Highlights still showing, cleared when an element is held so only that one is outlined. */
  #flashes = new Set<HTMLElement>();
  /** Where the pointer's tip is, or null while it's hidden. */
  #pointerAt: Point | null = null;
  #glide: Animation | null = null;
  /** The pointer fading out after a while without the frame. */
  #fading: Animation | null = null;
  #linger: ReturnType<typeof setTimeout> | undefined;
  #resizing = false;
  readonly #onResize = () => {
    if (this.#resizing) return;
    this.#resizing = true;
    requestAnimationFrame(() => {
      this.#resizing = false;
      this.#lap();
    });
  };

  private readonly doc: Document;

  constructor(doc: Document) {
    this.doc = doc;
  }

  get host(): Element | null {
    return this.#host;
  }

  /** Whether an element is held (for tests). */
  get holding(): boolean {
    return this.#held !== null;
  }

  /** Where the pointer's tip is, or null while it's hidden (for tests). */
  get pointer(): Point | null {
    return this.#pointerAt;
  }

  /** With reduced motion asked for, nothing moves. */
  get #calm(): boolean {
    return this.doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  }

  #mount(): void {
    if (this.#host?.isConnected) return;
    if (this.#host) {
      // The page took it out: start again, with nothing left moving on the old one.
      this.#still();
      this.#hidePointer();
    }
    const doc = this.doc;
    const make = (style: Partial<CSSStyleDeclaration>, parent?: Node) => {
      const element = doc.createElement('div');
      Object.assign(element.style, style);
      parent?.appendChild(element);
      return element;
    };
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
    const cover = { position: 'fixed', inset: '0' };

    const frame = make({ ...cover, display: 'none' }, root);
    const glow = make({ ...cover, willChange: 'opacity' }, frame);
    const ring = make({ ...cover }, frame);
    const sheen = make({ ...cover, display: 'none' }, frame);
    const strips: Record<Edge, Partial<CSSStyleDeclaration>> = {
      top: { left: '0', top: '0', width: '100%', height: `${SHEEN_DEPTH}px` },
      right: { right: '0', top: '0', width: `${SHEEN_DEPTH}px`, height: '100%' },
      bottom: { left: '0', bottom: '0', width: '100%', height: `${SHEEN_DEPTH}px` },
      left: { left: '0', top: '0', width: `${SHEEN_DEPTH}px`, height: '100%' },
    };
    this.#lights = [];
    for (const [edge, place] of Object.entries(strips) as Array<[Edge, typeof strips.top]>) {
      const strip = make({ position: 'fixed', overflow: 'hidden', ...place }, sheen);
      for (const phase of [0, 0.5]) {
        const element = make(
          {
            position: 'absolute',
            left: '0',
            top: '0',
            transform: 'translate3d(-9999px, -9999px, 0)',
            willChange: 'transform',
          },
          strip,
        );
        this.#lights.push({ edge, element, phase, motion: null });
      }
    }

    const pill = make(
      {
        position: 'fixed',
        right: '14px',
        bottom: '14px',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '5px 12px 5px 10px',
        borderRadius: '999px',
        background: `rgba(${WHITE}, 0.94)`,
        color: `rgb(${INK})`,
        font: FONT,
        letterSpacing: '0.01em',
        boxShadow: `0 0 0 1px rgba(${INK}, 0.14), 0 6px 22px rgba(${INK}, 0.28)`,
        backdropFilter: 'blur(10px) saturate(140%)',
      },
      frame,
    );
    const dot = make({ width: '8px', height: '8px', borderRadius: '50%', flex: 'none' }, pill);
    const status = doc.createElement('span');
    pill.append(status);

    // Highlights and click ripples, under the pointer.
    const layer = make({}, root);

    const pointer = make(
      {
        position: 'fixed',
        left: '0',
        top: '0',
        width: `${POINTER_SIZE}px`,
        height: `${POINTER_SIZE}px`,
        display: 'none',
        willChange: 'transform',
      },
      root,
    );
    const arrow = make(
      {
        width: '100%',
        height: '100%',
        transformOrigin: `${TIP_X}px ${TIP_Y}px`,
        filter: `drop-shadow(0 1px 1.5px rgba(${INK}, 0.45))`,
      },
      pointer,
    );
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(POINTER_SIZE));
    svg.setAttribute('height', String(POINTER_SIZE));
    const path = doc.createElementNS(SVG, 'path');
    path.setAttribute('d', ARROW);
    path.setAttribute('fill', '#fff');
    path.setAttribute('stroke', '#0a0c10');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    arrow.append(svg);

    doc.documentElement.append(host);
    this.#host = host;
    this.#frame = frame;
    this.#ring = ring;
    this.#glow = glow;
    this.#sheen = sheen;
    this.#dot = dot;
    this.#status = status;
    this.#layer = layer;
    this.#pointer = pointer;
    this.#arrow = arrow;
  }

  setWorking(state: WorkingState): void {
    const was = this.#state;
    // Every call into the page repeats the state; only a change (or a lost frame) does anything.
    if (state === was && state !== 'off' && this.#host?.isConnected) return;
    this.#state = state;
    if (state === 'off') {
      this.release();
      this.#still();
      if (this.#frame) this.#frame.style.display = 'none';
      this.#hidePointer();
      this.#tidy();
      return;
    }
    this.#mount();
    const working = state === 'working';
    this.#paint(lightPage(this.doc) ? ON_LIGHT : ON_DARK);
    const frame = this.#frame;
    if (frame) {
      frame.style.display = 'block';
      if ((was === 'off' || !frame.isConnected) && !this.#calm) {
        play(frame, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
      }
    }
    if (this.#ring) {
      this.#ring.style.boxShadow = working ? this.#palette.ring : this.#palette.ringPaused;
    }
    if (this.#glow) this.#glow.style.opacity = working ? '1' : '0';
    if (this.#status) {
      this.#status.textContent = working
        ? 'Tabnaut is working'
        : 'Tabnaut is paused · you have control';
    }
    if (this.#dot) {
      Object.assign(this.#dot.style, {
        background: working ? `rgb(${INK})` : 'transparent',
        boxShadow: working
          ? `0 0 0 3px rgba(${INK}, 0.12)`
          : `inset 0 0 0 1.5px rgba(${INK}, 0.55)`,
      });
    }
    if (working) {
      this.#move();
    } else {
      // The user has control: nothing moves, and the pointer is theirs.
      this.#still();
      this.#hidePointer();
    }
  }

  /** Styles the frame for a light or a dark page. */
  #paint(palette: Palette): void {
    this.#palette = palette;
    if (this.#glow) this.#glow.style.boxShadow = palette.glow;
    for (const light of this.#lights) {
      light.element.style.background = lightBackground(light.edge, palette);
    }
  }

  /** Starts the frame breathing and the lights running, unless they already are. */
  #move(): void {
    if (this.#motion.length || this.#calm) return;
    const breathe: KeyframeAnimationOptions = {
      duration: BREATHE_MS,
      iterations: Number.POSITIVE_INFINITY,
      easing: 'ease-in-out',
    };
    for (const [element, low] of [
      [this.#glow, 0.45],
      [this.#dot, 0.55],
    ] as const) {
      const motion =
        element && play(element, [{ opacity: low }, { opacity: 1 }, { opacity: low }], breathe);
      if (motion) this.#motion.push(motion);
    }
    if (!this.#motion.length || !this.#sheen) return;
    this.#sheen.style.display = 'block';
    this.#lap();
    this.doc.defaultView?.addEventListener('resize', this.#onResize, { passive: true });
  }

  /** Sets the lights' paths for the viewport's size now, starting them the first time. */
  #lap(): void {
    const win = this.doc.defaultView;
    if (!win || !this.#motion.length) return;
    const width = win.innerWidth;
    const height = win.innerHeight;
    const length = lightLength(width, height);
    for (const light of this.#lights) {
      const across = light.edge === 'top' || light.edge === 'bottom';
      Object.assign(light.element.style, {
        width: `${across ? length : SHEEN_DEPTH}px`,
        height: `${across ? SHEEN_DEPTH : length}px`,
      });
      const frames = lapFrames(light.edge, width, height, length);
      const effect = light.motion?.effect as KeyframeEffect | null | undefined;
      if (effect && typeof effect.setKeyframes === 'function') {
        effect.setKeyframes(frames);
      } else {
        light.motion?.cancel();
        light.motion = play(light.element, frames, {
          duration: LAP_MS,
          iterations: Number.POSITIVE_INFINITY,
          delay: -light.phase * LAP_MS,
        });
      }
    }
  }

  /** Stops the frame's motion. */
  #still(): void {
    for (const motion of this.#motion) motion.cancel();
    this.#motion = [];
    for (const light of this.#lights) {
      light.motion?.cancel();
      light.motion = null;
    }
    if (this.#sheen) this.#sheen.style.display = 'none';
    this.doc.defaultView?.removeEventListener('resize', this.#onResize);
  }

  /**
   * Glides the pointer to the middle of `element` (it fades in there if it
   * wasn't showing); resolves once it's there.
   */
  pointTo(element: Element): Promise<void> {
    // Paused, the user has control of the page.
    if (this.#state === 'paused') return Promise.resolve();
    this.#mount();
    const pointer = this.#pointer;
    if (!pointer) return Promise.resolve();
    const target = this.#centre(element);
    const shown = this.#pointerAt !== null;
    const from =
      this.#glide?.playState === 'running'
        ? getComputedStyle(pointer).transform
        : pointerTransform(this.#pointerAt ?? { x: target.x + 18, y: target.y + 24 });
    this.#glide?.cancel();
    this.#glide = null;
    this.#fading?.cancel();
    this.#fading = null;
    const to = pointerTransform(target);
    pointer.style.transform = to;
    pointer.style.display = 'block';
    this.#pointerAt = target;
    this.#lingerAfter();
    if (this.#calm) return Promise.resolve();
    const frames: Keyframe[] = shown
      ? [{ transform: from }, { transform: to }]
      : [
          { transform: from, opacity: 0 },
          { transform: to, opacity: 1 },
        ];
    const glide = play(pointer, frames, {
      duration: GLIDE_MS,
      easing: 'cubic-bezier(0.3, 0, 0.2, 1)',
    });
    if (!glide) return Promise.resolve();
    this.#glide = glide;
    // A hidden tab may hold animations back: the step never waits more than a moment for one.
    return Promise.race([
      glide.finished.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => setTimeout(resolve, GLIDE_MS + 150)),
    ]);
  }

  /** Shows a click where the pointer is: it dips, and a ring spreads from its tip. */
  press(): void {
    const at = this.#pointerAt;
    const layer = this.#layer;
    if (!at || !layer || this.#calm) return;
    if (this.#arrow) {
      play(
        this.#arrow,
        [{ transform: 'scale(1)' }, { transform: 'scale(0.84)' }, { transform: 'scale(1)' }],
        {
          duration: 220,
          easing: 'ease-out',
        },
      );
    }
    const size = 30;
    const ripple = this.doc.createElement('div');
    Object.assign(ripple.style, {
      position: 'fixed',
      left: `${at.x - size / 2}px`,
      top: `${at.y - size / 2}px`,
      width: `${size}px`,
      height: `${size}px`,
      borderRadius: '50%',
      border: `2px solid rgb(${WHITE})`,
      boxSizing: 'border-box',
      boxShadow: `0 0 0 1px rgba(${INK}, 0.4), inset 0 0 0 1px rgba(${INK}, 0.25), 0 0 12px rgba(${WHITE}, 0.6)`,
      opacity: '0',
    });
    const spread = play(
      ripple,
      [
        { transform: 'scale(0.3)', opacity: 0.95 },
        { transform: 'scale(1.3)', opacity: 0 },
      ],
      { duration: 480, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' },
    );
    if (!spread) return;
    layer.append(ripple);
    const done = () => {
      ripple.remove();
      this.#tidy();
    };
    spread.finished.then(done, done);
  }

  /** Without the working frame (a frame of the page, or a test), the pointer goes after a while. */
  #lingerAfter(): void {
    clearTimeout(this.#linger);
    if (this.#state !== 'off') return;
    this.#linger = setTimeout(() => {
      const pointer = this.#pointer;
      const fade =
        pointer &&
        !this.#calm &&
        play(pointer, [{ opacity: 1 }, { opacity: 0 }], { duration: 200 });
      const gone = () => {
        if (this.#state !== 'off') return;
        this.#hidePointer();
        this.#tidy();
      };
      if (!fade) return gone();
      // A move in the meantime cancels the fade, and the pointer stays.
      this.#fading = fade;
      fade.finished.then(gone, () => {});
    }, POINTER_LINGER_MS);
  }

  #hidePointer(): void {
    clearTimeout(this.#linger);
    this.#glide?.cancel();
    this.#glide = null;
    this.#fading?.cancel();
    this.#fading = null;
    if (this.#pointer) this.#pointer.style.display = 'none';
    this.#pointerAt = null;
  }

  /** The middle of `element`, in this document's viewport. */
  #centre(element: Element): Point {
    const centre = visibleCenter(element);
    const offset = frameOffset(element.ownerDocument, this.doc);
    const win = this.doc.defaultView;
    const clamp = (value: number, size: number | undefined) =>
      size ? Math.min(Math.max(value, 0), size - 1) : value;
    return {
      x: clamp(centre.x + offset.x, win?.innerWidth),
      y: clamp(centre.y + offset.y, win?.innerHeight),
    };
  }

  /** Outlines `element` for a moment, just before it's used. */
  highlight(element: Element, label: string): void {
    const outline = this.#outline(element, label, 'routine');
    if (!outline) return;
    this.#flashes.add(outline);
    play(outline, [{ opacity: 0 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    setTimeout(() => {
      if (!this.#flashes.delete(outline)) return;
      const gone = () => {
        outline.remove();
        this.#tidy();
      };
      const fade = play(outline, [{ opacity: 1 }, { opacity: 0 }], { duration: 160 });
      if (fade) fade.finished.then(gone, gone);
      else gone();
    }, HIGHLIGHT_MS);
  }

  /**
   * Keeps `element` outlined (following it as the page scrolls) until
   * `release`, so the user can see which element a confirmation is about.
   * While the task runs, the pointer goes to it as well.
   */
  hold(element: Element, label: string, tone: HoldTone = 'routine'): void {
    this.release();
    // The previous step's highlight may still be fading: only the element asked about is outlined.
    for (const flash of this.#flashes) flash.remove();
    this.#flashes.clear();
    const outline = this.#outline(element, label, tone);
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
    if (this.#state === 'working') void this.pointTo(element);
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

  #outline(element: Element, label: string, tone: HoldTone): HTMLElement | null {
    this.#mount();
    const layer = this.#layer;
    if (!layer) return null;
    const danger = tone === 'danger';
    // Without the frame (a frame of the page), see what the page is like now.
    if (this.#state === 'off') this.#palette = lightPage(this.doc) ? ON_LIGHT : ON_DARK;
    const outline = this.doc.createElement('div');
    Object.assign(outline.style, {
      position: 'fixed',
      borderRadius: '6px',
      boxSizing: 'border-box',
      ...(danger
        ? {
            border: `2px solid ${DANGER}`,
            // The colour at 12% opacity.
            background: `${DANGER}1f`,
            boxShadow: `0 0 0 1px rgba(${WHITE}, 0.75)`,
          }
        : {
            border: `2px solid rgb(${WHITE})`,
            background: `rgba(${WHITE}, 0.08)`,
            boxShadow: this.#palette.outline,
          }),
    });
    const tag = this.doc.createElement('span');
    tag.textContent = label;
    Object.assign(tag.style, {
      position: 'absolute',
      left: '-2px',
      background: danger ? DANGER : GLASS,
      color: '#fff',
      font: '500 11px/16px system-ui, -apple-system, "Segoe UI", sans-serif',
      padding: '1px 7px',
      borderRadius: '5px',
      whiteSpace: 'nowrap',
      boxShadow: `inset 0 0 0 1px rgba(${WHITE}, 0.16), 0 2px 8px rgba(${INK}, 0.25)`,
    });
    outline.append(tag);
    layer.append(outline);
    this.#place(outline, element);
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
    if (!tag) return;
    tag.style.top = box.y + offset.y > 22 ? '-22px' : 'calc(100% + 4px)';
    // Near the right edge, the label lines up with the outline's right side, so it stays in view.
    const width = this.doc.defaultView?.innerWidth ?? 0;
    const past = width > 0 && box.x + offset.x - 3 + tag.offsetWidth > width;
    Object.assign(
      tag.style,
      past ? { left: 'auto', right: '-2px' } : { left: '-2px', right: 'auto' },
    );
  }

  #tidy(): void {
    if (this.#state === 'off' && !this.#layer?.childElementCount && !this.#pointerAt) {
      this.#unmount();
    }
  }

  #unmount(): void {
    this.#still();
    this.#hidePointer();
    this.#host?.remove();
    this.#host = null;
    this.#frame = null;
    this.#ring = null;
    this.#glow = null;
    this.#sheen = null;
    this.#dot = null;
    this.#status = null;
    this.#layer = null;
    this.#pointer = null;
    this.#arrow = null;
    this.#lights = [];
  }
}
