/**
 * Installs the perception API in the content script's isolated world. The
 * panel injects the script on demand, then calls these functions through
 * `scripting.executeScript`. Pages can't see or call any of it.
 */
import { factsDigest } from '@/safety/digest';
import {
  type Armed,
  arm,
  bringIntoView,
  ChangeWatch,
  finish,
  locate,
  performAction,
  pointFor,
} from './act';
import { AgentOverlay } from './agent-overlay';
import { collect } from './collect';
import { actionFacts } from './facts';
import { frameBox, hitAt } from './gestures';
import { LabelOverlay } from './overlay';
import { readable } from './readable';
import { ElementRegistry } from './registry';
import type { PageAction, PageRequest, PerceptionApi, Prepared, SnapshotReply } from './types';
import { API_VERSION } from './version';
import { toolForms } from './webmcp';

export { API_VERSION };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Actions that press on their element, as a person would click it first: the pointer shows each press. */
const PRESSES = new Set<PageAction['type']>(['click', 'type', 'select', 'upload']);
/** Actions the pointer goes to (and that bring their element into view first). */
const POINTS = new Set<PageAction['type']>(['click', 'type', 'select', 'upload', 'hover', 'drag']);

/** The answer when the page changed between the safety check and the action. */
const CHANGED = {
  ok: false,
  changed: false,
  message:
    'The page changed after this step was checked, so it didn’t run. Read the page again before trying it.',
};

function randomKey(): string {
  // crypto.randomUUID needs a secure context; plain-http pages don't have one.
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface FrameIdApi {
  runtime?: { getFrameId?: (target: Element) => number };
}

/** Firefox can map an <iframe> to its extension frame ID; Chrome can't. */
function frameIdLookup(): ((frame: Element) => number | undefined) | undefined {
  const api = (globalThis as { browser?: FrameIdApi }).browser;
  const getFrameId = api?.runtime?.getFrameId;
  if (typeof getFrameId !== 'function') return undefined;
  return (frame) => {
    try {
      return getFrameId(frame);
    } catch {
      return undefined;
    }
  };
}

export function createPerceptionApi(doc: Document = document): PerceptionApi {
  const registry = new ElementRegistry();
  const overlay = new LabelOverlay(doc, registry);
  const agentOverlay = new AgentOverlay(doc);
  const documentKey = randomKey();
  const getFrameId = frameIdLookup();
  let watch: ChangeWatch | null = null;
  /** Real input `prepare` got the page ready for, which `settle` reports on. */
  let armed: Armed | null = null;

  /** Whether what `action` would do still matches the facts its check was based on. */
  const verify = (action: PageAction, expect: string) => {
    const now = actionFacts({ doc, registry }, action);
    return now !== null && factsDigest(now) === expect;
  };

  const api: PerceptionApi = {
    version: API_VERSION,
    documentKey,
    snapshot(options = {}) {
      // A same-origin child frame is read by its parent, so it reports nothing itself.
      const win = doc.defaultView;
      if (win && win !== win.top) {
        try {
          if (win.frameElement) return null;
        } catch {
          // Cross-origin parent: this frame reports for itself.
        }
      }
      registry.prune();
      const ignore = new Set<Element>();
      if (overlay.host) ignore.add(overlay.host);
      if (agentOverlay.host) ignore.add(agentOverlay.host);
      // The debugger's click handlers are measured in the top document.
      const top = win === win?.top;
      const { clickable, ...rest } = options;
      return collect(doc, {
        ...rest,
        ...(top && clickable ? { clickable } : {}),
        registry,
        documentKey,
        ignore,
        getFrameId,
      });
    },
    readable: () => readable(doc),
    showLabels: (labels) => overlay.show(labels),
    hideLabels: () => overlay.hide(),
    act: (action, expect) => runAction(action, expect, false),
    verify,
    facts: (action) => actionFacts({ doc, registry }, action),
    point: (id) => pointFor({ doc, registry }, id),
    focus(id) {
      const element = registry.resolve(id) as HTMLElement | undefined;
      if (!element) return false;
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
      element.focus?.({ preventScroll: true });
      return true;
    },
    observe(id) {
      watch?.finish();
      armed?.watch.finish();
      armed = null;
      watch = new ChangeWatch(doc, id === undefined ? null : (registry.resolve(id) ?? null));
    },
    async settle() {
      if (armed) {
        const current = armed;
        armed = null;
        return finish(current);
      }
      const current = watch;
      watch = null;
      if (!current) return { ok: true, message: '', changed: false };
      await current.settle();
      const { changed, effects, moved } = current.finish();
      const message = effects.length
        ? effects.join(' ')
        : changed
          ? ''
          : 'Nothing visible changed.';
      return { ok: true, message, changed, ...(moved ? { moved } : {}) };
    },
    highlight(id, label) {
      const element = registry.resolve(id);
      if (element) agentOverlay.highlight(element, label);
    },
    hold(id, label, tone) {
      const element = registry.resolve(id);
      if (!element) return false;
      element.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      agentOverlay.hold(element, label, tone);
      return true;
    },
    release: () => agentOverlay.release(),
    working: (state) => agentOverlay.setWorking(state),
    toolForms: () => toolForms(doc, registry),
    run: (request) => run(request),
  };

  /** Checked and run in one go, with nothing in between that the page could use. */
  function runAction(action: PageAction, expect: string | null | undefined, led: boolean) {
    // Script events instead of the real input `prepare` got ready for.
    armed?.watch.finish();
    armed = null;
    if (typeof expect === 'string' && !verify(action, expect)) return Promise.resolve(CHANGED);
    if (led && PRESSES.has(action.type)) agentOverlay.press();
    return performAction({ doc, registry }, action);
  }

  /**
   * Brings the element the step is about into view, outlines it and moves the
   * pointer to it, then gives the user a moment to see it. True when it did.
   */
  const lead = async (action: PageAction, label?: string, ms = 0): Promise<boolean> => {
    if (action.id === undefined || !label) return false;
    const element = registry.resolve(action.id);
    if (!element) return false;
    if (POINTS.has(action.type)) bringIntoView(element);
    agentOverlay.highlight(element, label);
    const there = agentOverlay.pointTo(element);
    if (ms > 0) await Promise.all([sleep(ms), there]);
    return true;
  };

  /**
   * For real input: outlines the element and moves the pointer to it, finds
   * where the input goes, checks the step still matches what was approved,
   * gets the page ready (focus, caret) and starts watching, all in one turn,
   * so the page can't change anything in between. `settle` reports after.
   */
  async function prepare(
    action: PageAction,
    expect: string | null,
    label?: string,
    ms?: number,
  ): Promise<Prepared> {
    const led = await lead(action, label, ms);
    const element = action.id === undefined ? null : (registry.resolve(action.id) ?? null);
    if (action.id !== undefined && !element) return { ready: false, reason: 'gone' };
    const located = locate({ doc, registry }, element, action);
    if (!located.ready) return located;
    if (expect !== null && !verify(action, expect)) return { ready: false, reason: 'changed' };
    const ready = arm({ doc, registry }, element, action);
    if (typeof ready === 'string') return { ready: false, reason: 'failed', message: ready };
    watch?.finish();
    watch = null;
    armed?.watch.finish();
    armed = ready;
    // The real input comes right after this answers.
    if (led && PRESSES.has(action.type)) agentOverlay.press();
    return located;
  }

  /**
   * Hides (or shows again) Tabnaut's marks on the page, so a screenshot shows
   * the page alone. Answers once the page has drawn without them, with the
   * viewport's size.
   */
  const conceal = (hidden: boolean): Promise<{ width: number; height: number }> => {
    for (const host of [overlay.host, agentOverlay.host]) {
      (host as HTMLElement | null)?.style.setProperty('visibility', hidden ? 'hidden' : 'visible');
    }
    const win = doc.defaultView;
    const size = { width: win?.innerWidth ?? 0, height: win?.innerHeight ?? 0 };
    return new Promise((resolve) => {
      let done = false;
      const answer = () => {
        if (done) return;
        done = true;
        resolve(size);
      };
      // Two frames: the change is drawn. Hidden tabs don't draw, hence the timer.
      win?.requestAnimationFrame(() => win.requestAnimationFrame(answer));
      setTimeout(answer, 120);
    });
  };

  function run(request: PageRequest): unknown {
    switch (request.op) {
      case 'snapshot': {
        const reply: SnapshotReply = { snapshot: api.snapshot(request.options) };
        const win = doc.defaultView;
        if (request.toolForms && win && win === win.top) reply.toolForms = api.toolForms();
        return reply;
      }
      case 'readable':
        return api.readable();
      case 'toolForms':
        return { documentKey, forms: api.toolForms() };
      case 'facts':
        return api.facts(request.action);
      case 'act':
        return lead(request.action, request.highlight, request.leadMs).then((led) =>
          runAction(request.action, request.expect, led),
        );
      case 'prepare':
        return prepare(request.action, request.expect, request.highlight, request.leadMs);
      case 'settle':
        return api.settle();
      case 'elementAt':
        return { ...hitAt(doc, request.point, (element) => registry.idFor(element)), documentKey };
      case 'frameBox':
        return frameBox(doc, request.match, request.inner, getFrameId);
      case 'conceal':
        return conceal(request.hidden);
      case 'working':
        api.working(request.state);
        return true;
      case 'hold':
        return api.hold(request.id, request.label, request.tone);
      case 'release':
        api.release();
        return true;
    }
  }

  return api;
}

/** Installs the API once per document; returns true if it was already there. */
export function installPerceptionApi(): boolean {
  if (globalThis.__tabnaut?.version === API_VERSION) return true;
  globalThis.__tabnaut?.hideLabels();
  globalThis.__tabnaut?.working?.('off');
  globalThis.__tabnaut?.release?.();
  globalThis.__tabnaut = createPerceptionApi();
  return false;
}
