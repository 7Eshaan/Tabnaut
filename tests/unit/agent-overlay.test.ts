// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentOverlay,
  type Edge,
  lapFrames,
  lightLength,
  lightPage,
} from '@/perception/agent-overlay';

// jsdom has no canvas: its getContext returns null and logs "Not implemented" each time. The
// overlay reads colours it can't parse through a canvas and takes null as "can't tell", so
// return that without the noise.
HTMLCanvasElement.prototype.getContext = () => null;

const EDGES: Edge[] = ['top', 'right', 'bottom', 'left'];

/** The x or y a light's keyframe moves it to. */
const shift = (frame: Keyframe) => {
  const match = /translate3d\(([-\d.]+)(?:px)?, ([-\d.]+)(?:px)?,/.exec(String(frame.transform));
  if (!match) throw new Error(`No translate in ${String(frame.transform)}`);
  return { x: Number(match[1]), y: Number(match[2]) };
};

describe('the running lights', () => {
  const width = 1000;
  const height = 600;
  const length = 240;
  const lap = 2 * (width + height);

  it('keeps each edge’s keyframes in order, from 0 to 1', () => {
    for (const edge of EDGES) {
      const offsets = lapFrames(edge, width, height, length).map((frame) => Number(frame.offset));
      expect(offsets[0]).toBe(0);
      expect(offsets.at(-1)).toBe(1);
      expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    }
  });

  it('runs clockwise, each light coming in where the one before turns the corner', () => {
    const [, topEnter, topLeave] = lapFrames('top', width, height, length);
    // Along the top, left to right, from just out of sight to just past the corner.
    expect(shift(topEnter as Keyframe).x).toBe(-length);
    expect(shift(topLeave as Keyframe).x).toBe(width);
    // Down the right side, starting as the top light's head reaches the corner.
    const [, rightEnter, rightLeave] = lapFrames('right', width, height, length);
    expect(rightEnter?.offset).toBeCloseTo(width / lap);
    expect(shift(rightEnter as Keyframe).y).toBe(-length);
    expect(shift(rightLeave as Keyframe).y).toBe(height);
    // Along the bottom, right to left.
    const [, bottomEnter, bottomLeave] = lapFrames('bottom', width, height, length);
    expect(bottomEnter?.offset).toBeCloseTo((width + height) / lap);
    expect(shift(bottomEnter as Keyframe).x).toBe(width);
    expect(shift(bottomLeave as Keyframe).x).toBe(-length);
  });

  it('carries the left light’s tail over into the next lap', () => {
    const frames = lapFrames('left', width, height, length);
    // As a lap starts, the light is at the top of the left side, its tail still showing.
    expect(shift(frames[0] as Keyframe).y).toBe(0);
    // Then it leaves at the top, waits below the bottom, and comes up again.
    expect(frames[1]?.offset).toBeCloseTo(length / lap);
    expect(shift(frames[1] as Keyframe).y).toBe(-length);
    expect(shift(frames[2] as Keyframe).y).toBe(height);
    expect(frames[3]?.offset).toBeCloseTo((2 * width + height) / lap);
    expect(shift(frames[4] as Keyframe).y).toBe(0);
  });

  it('sizes the lights for the viewport, never longer than its short side', () => {
    expect(lightLength(1280, 760)).toBe(304);
    expect(lightLength(2560, 1440)).toBe(320);
    expect(lightLength(400, 300)).toBe(140);
    expect(lightLength(200, 100)).toBe(100);
  });
});

describe('the pointer', () => {
  let button: HTMLButtonElement;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<button>Save</button><a href="#more">More</a>';
    button = document.querySelector('button') as HTMLButtonElement;
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 100, y: 50, width: 80, height: 30 }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    document.querySelector('tabnaut-agent')?.remove();
  });

  it('goes to the middle of the element, where the click lands', async () => {
    const overlay = new AgentOverlay(document);
    overlay.setWorking('working');
    await overlay.pointTo(button);
    expect(overlay.pointer).toEqual({ x: 140, y: 65 });
    // A click there shows, and changes nothing about where it is.
    overlay.press();
    expect(overlay.pointer).toEqual({ x: 140, y: 65 });
  });

  it('stays while the task runs, and goes when it ends', async () => {
    const overlay = new AgentOverlay(document);
    overlay.setWorking('working');
    await overlay.pointTo(button);
    vi.advanceTimersByTime(10_000);
    expect(overlay.pointer).not.toBeNull();
    overlay.setWorking('off');
    expect(overlay.pointer).toBeNull();
    expect(document.querySelector('tabnaut-agent')).toBeNull();
  });

  it('is the user’s while paused', async () => {
    const overlay = new AgentOverlay(document);
    overlay.setWorking('working');
    await overlay.pointTo(button);
    overlay.setWorking('paused');
    expect(overlay.pointer).toBeNull();
    await overlay.pointTo(button);
    expect(overlay.pointer).toBeNull();
    overlay.setWorking('off');
  });

  it('goes after a moment without the working frame (in a frame of the page)', async () => {
    const overlay = new AgentOverlay(document);
    overlay.highlight(button, 'click');
    await overlay.pointTo(button);
    expect(overlay.pointer).not.toBeNull();
    vi.advanceTimersByTime(1500);
    expect(overlay.pointer).toBeNull();
    expect(document.querySelector('tabnaut-agent')).toBeNull();
  });

  it('points at the element a confirmation is about, while the task runs', () => {
    const overlay = new AgentOverlay(document);
    overlay.hold(button, 'Asking you · click');
    // No task, no pointer.
    expect(overlay.pointer).toBeNull();
    overlay.release();
    overlay.setWorking('working');
    overlay.hold(button, 'Asking you · click', 'danger');
    expect(overlay.pointer).toEqual({ x: 140, y: 65 });
    overlay.setWorking('off');
    expect(overlay.holding).toBe(false);
    expect(overlay.pointer).toBeNull();
  });
});

describe('lightPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const behind = (background: string) => {
    document.body.innerHTML = `<div style="background-color: ${background}"><p>Text</p></div>`;
    const text = document.querySelector('p') as Element;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => text,
    });
  };

  it('tells a dark page from a light one by the colour behind its edges', () => {
    behind('rgb(15, 17, 21)');
    expect(lightPage(document)).toBe(false);
    behind('rgb(255, 255, 255)');
    expect(lightPage(document)).toBe(true);
    behind('rgba(0, 0, 0, 0.1)');
    // See-through colours don't count; with nothing else painted, the canvas is white.
    expect(lightPage(document)).toBe(true);
  });
});

describe('the working frame', () => {
  it('only changes when the state does, and comes back if the page takes it out', () => {
    document.body.innerHTML = '<p>Page</p>';
    const overlay = new AgentOverlay(document);
    overlay.setWorking('working');
    const host = document.querySelector('tabnaut-agent');
    expect(host).not.toBeNull();
    overlay.setWorking('working');
    expect(document.querySelector('tabnaut-agent')).toBe(host);
    host?.remove();
    overlay.setWorking('working');
    expect(document.querySelector('tabnaut-agent')).not.toBeNull();
    overlay.setWorking('off');
    expect(document.querySelector('tabnaut-agent')).toBeNull();
  });
});
