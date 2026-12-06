/**
 * Installs the perception API in the content script's isolated world. The
 * panel injects the script on demand, then calls these functions through
 * `scripting.executeScript`. Pages can't see or call any of it.
 */
import { factsDigest } from '@/safety/digest';
import { bringIntoView, ChangeWatch, performAction, pointFor } from './act';
import { AgentOverlay } from './agent-overlay';
import { collect } from './collect';
import { actionFacts } from './facts';
import { LabelOverlay } from './overlay';
import { readable } from './readable';
import { ElementRegistry } from './registry';
import type { PageAction, PageRequest, PerceptionApi, Prepared, SnapshotReply } from './types';
import { API_VERSION } from './version';
import { toolForms } from './webmcp';

export { API_VERSION };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Actions that press on their element, as a person would click it first: the pointer shows each press. */
const PRESSES = new Set<PageAction['type']>(['click', 'type', 'select']);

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
      return collect(doc, { ...options, registry, documentKey, ignore, getFrameId });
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
      watch = new ChangeWatch(doc, id === undefined ? null : (registry.resolve(id) ?? null));
    },
    async settle() {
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
    if (PRESSES.has(action.type)) bringIntoView(element);
    agentOverlay.highlight(element, label);
    const there = agentOverlay.pointTo(element);
    if (ms > 0) await Promise.all([sleep(ms), there]);
    return true;
  };

  async function prepare(
    action: PageAction,
    expect: string | null,
    label?: string,
    ms?: number,
  ): Promise<Prepared> {
    const led = await lead(action, label, ms);
    let point = null;
    if (action.id !== undefined) {
      point = api.point(action.id);
      if (!point) return { ready: false, reason: 'gone' };
      // Something covers the element: a real click would land on that instead.
      if (point.covered && action.type === 'click') return { ready: false, reason: 'covered' };
    }
    // Checked, then watched from here, in the same turn as the input that follows.
    if (expect !== null && !verify(action, expect)) return { ready: false, reason: 'changed' };
    // Trusted input clicks right after this answers.
    if (led && action.type === 'click') agentOverlay.press();
    if (action.type === 'press_key' && action.id !== undefined) api.focus(action.id);
    api.observe(action.id);
    return { ready: true, point };
  }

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
