/**
 * Runs page actions from the panel: finds which frame an element ID belongs
 * to, runs the action there (or through trusted input), and notices when the
 * action makes the tab load a new page.
 */
import { parseKeyChord } from '@/perception/keys';
import type {
  ActionFacts,
  ActionResult,
  FrameState,
  PageAction,
  Prepared,
} from '@/perception/types';
import { type Called, type PageReader, toReadError } from './read-page';
import type { TrustedInput } from './trusted-input';

export interface ActOutcome extends ActionResult {
  /** The tab loaded a new page because of the action. */
  navigated: boolean;
}

/** How long to show the highlight and the pointer reaching the element before acting, so the user can follow along. */
export const HIGHLIGHT_LEAD_MS = 300;
const LOAD_TIMEOUT_MS = 20_000;
/** An action that gets no answer from the page in this time has failed. */
const ACTION_TIMEOUT_MS = 30_000;
/** After a page load starts, how long the old page may still answer. */
const UNLOAD_GRACE_MS = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const VERBS: Record<PageAction['type'], string> = {
  click: 'click',
  type: 'type',
  select: 'select',
  scroll: 'scroll',
  press_key: 'key',
};

/** Watches a tab for the start of a page load. */
function watchNavigation(tabId: number) {
  let started = false;
  let markLoading = () => {};
  /** Resolves when the tab starts loading a new document. */
  const loading = new Promise<void>((resolve) => {
    markLoading = resolve;
  });
  const listener = (id: number, change: { status?: string; url?: string }) => {
    if (id !== tabId) return;
    if (change.status === 'loading' || change.url !== undefined) started = true;
    if (change.status === 'loading') markLoading();
  };
  browser.tabs.onUpdated.addListener(listener);
  return {
    get started() {
      return started;
    },
    loading,
    stop: () => browser.tabs.onUpdated.removeListener(listener),
  };
}

/** Waits until the tab has finished loading (or a time limit). */
export async function waitForLoad(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const start = Date.now();
  // Let a navigation that is about to start show up as "loading".
  await sleep(100);
  while (Date.now() - start < timeoutMs) {
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (!tab) return;
    if (tab.status === 'complete') {
      // Give scripts a moment to render after the load event.
      await sleep(250);
      return;
    }
    await sleep(100);
  }
}

export class PageActor {
  readonly #reader: PageReader;
  readonly #trusted: () => TrustedInput | null;

  constructor(reader: PageReader, trusted: () => TrustedInput | null = () => null) {
    this.#reader = reader;
    this.#trusted = trusted;
  }

  /**
   * Runs `action`, whose ID is page-wide (from the merged snapshot). With
   * `expect` (the `factsDigest` the safety check used), the page first checks
   * that nothing the decision rested on has changed, and refuses if it has.
   */
  async act(tabId: number, action: PageAction, expect?: string): Promise<ActOutcome> {
    const ref = action.id === undefined ? undefined : this.#reader.resolve(tabId, action.id);
    if (action.id !== undefined && !ref) {
      return {
        ok: false,
        changed: false,
        navigated: false,
        message: `There is no element [${action.id}] in the latest page content. Use an ID from the most recent read.`,
      };
    }
    const frameId = ref?.frameId ?? 0;
    const local: PageAction = ref ? { ...action, id: ref.localId } : action;
    const documentKey = ref?.documentKey ?? null;
    // The page outlines the element and waits a moment before acting, in the same call.
    const lead = ref ? { highlight: VERBS[action.type], leadMs: HIGHLIGHT_LEAD_MS } : {};

    const urlBefore = (await browser.tabs.get(tabId)).url;
    const navigation = watchNavigation(tabId);
    /** Whether the tab started loading a new page (the event can lag the unload a little). */
    const navigated = async () => {
      for (let tries = 0; tries < 5; tries++) {
        if (navigation.started) return true;
        const tab = await browser.tabs.get(tabId).catch(() => undefined);
        if (tab && (tab.status === 'loading' || tab.url !== urlBefore)) return true;
        await sleep(60);
      }
      return false;
    };
    try {
      const trusted = this.#trusted();
      const useTrusted =
        trusted !== null &&
        frameId === 0 &&
        (action.type === 'click' || (action.type === 'press_key' && parseKeyChord(action.key)));
      const running = useTrusted
        ? this.#actTrusted(tabId, documentKey, local, trusted, expect ?? null, lead)
        : this.#exec(tabId, frameId, documentKey, local, expect ?? null, lead);
      // Answered after the race is decided, or failed because the page went away.
      running.catch(() => {});
      // Firefox never answers a call whose page unloads mid-way, so race the
      // call against the tab starting to load a new page.
      const called = await Promise.race([
        running,
        navigation.loading.then(() => sleep(UNLOAD_GRACE_MS)).then(() => 'unloaded' as const),
        sleep(ACTION_TIMEOUT_MS).then(() => 'timeout' as const),
      ]);
      if (called === 'timeout') throw new Error('The page did not answer.');
      if (called === 'unloaded') {
        await waitForLoad(tabId);
        return {
          ok: true,
          changed: true,
          navigated: true,
          message: `Done (${VERBS[action.type]}); the tab loaded a new page.`,
        };
      }
      if (called.stale) {
        return {
          ok: false,
          changed: false,
          navigated: false,
          message:
            'The page changed since it was read (it reloaded or moved on). Read the page again.',
        };
      }
      const result = called.value;
      // The page waited for things to settle before answering, so a form
      // submission or link the action set off has started loading by now.
      const tab = await browser.tabs.get(tabId);
      if (navigation.started || tab.status === 'loading') {
        await waitForLoad(tabId);
        return { ...result, changed: true, navigated: true };
      }
      return { ...result, navigated: false };
    } catch (error) {
      // The page unloaded mid-action: the action worked and a new page loaded.
      if (await navigated()) {
        await waitForLoad(tabId);
        return {
          ok: true,
          changed: true,
          navigated: true,
          message: `Done (${VERBS[action.type]}); the tab loaded a new page.`,
        };
      }
      throw toReadError(error);
    } finally {
      navigation.stop();
    }
  }

  /**
   * What `action` (with a page-wide ID) would do, read from the page: for the
   * safety policy. Null when the element is gone or the page has changed.
   */
  async facts(tabId: number, action: PageAction): Promise<ActionFacts | null> {
    const ref = action.id === undefined ? undefined : this.#reader.resolve(tabId, action.id);
    if (action.id !== undefined && !ref) return null;
    const frameId = ref?.frameId ?? 0;
    const local: PageAction = ref ? { ...action, id: ref.localId } : action;
    try {
      const reply = await this.#reader.callFrame<ActionFacts | null>(
        tabId,
        frameId,
        { op: 'facts', action: local },
        { key: ref?.documentKey ?? null },
      );
      return reply && !reply.stale ? reply.value : null;
    } catch {
      return null;
    }
  }

  /** Runs the action in its frame (highlighting it first, with `lead`). */
  async #exec(
    tabId: number,
    frameId: number,
    documentKey: string | null,
    action: PageAction,
    expect: string | null,
    lead: { highlight?: string; leadMs?: number } = {},
  ): Promise<Called<ActionResult>> {
    const reply = await this.#reader.callFrame<ActionResult>(
      tabId,
      frameId,
      { op: 'act', action, expect, ...lead },
      { key: documentKey },
    );
    if (!reply) throw new Error('The page did not answer.');
    return reply;
  }

  /**
   * Trusted input (Chrome's debugger): one call highlights the element, finds
   * where to click, checks the step still matches what was approved and starts
   * watching; then the real input; then one call to see what changed.
   */
  async #actTrusted(
    tabId: number,
    documentKey: string | null,
    action: PageAction,
    trusted: TrustedInput,
    expect: string | null,
    lead: { highlight?: string; leadMs?: number },
  ): Promise<Called<ActionResult>> {
    const prepared = await this.#reader.callFrame<Prepared>(
      tabId,
      0,
      { op: 'prepare', action, expect, ...lead },
      { key: documentKey },
    );
    if (!prepared) throw new Error('The page did not answer.');
    if (prepared.stale) return { stale: true };
    const ready = prepared.value;
    if (!ready.ready) {
      // Something covers the element: a real click would land on that instead.
      if (ready.reason === 'covered') return this.#exec(tabId, 0, documentKey, action, expect);
      const message =
        ready.reason === 'gone'
          ? `Element [${action.id}] is no longer on the page. Read the page again.`
          : 'The page changed after this step was checked, so it didn’t run. Read the page again before trying it.';
      return { value: { ok: false, changed: false, message } };
    }
    let done: string;
    if (action.type === 'click' && ready.point) {
      await trusted.click(tabId, ready.point.x, ready.point.y);
      done = 'Clicked it (trusted input).';
    } else if (action.type === 'press_key') {
      const chord = parseKeyChord(action.key);
      if (!chord)
        return { value: { ok: false, changed: false, message: `Unknown key "${action.key}".` } };
      await trusted.key(tabId, chord);
      done = `Pressed ${action.key} (trusted input).`;
    } else {
      return this.#exec(tabId, 0, documentKey, action, expect);
    }
    const settled = await this.#reader.callFrame<ActionResult | null>(tabId, 0, { op: 'settle' });
    const after = settled && !settled.stale ? settled.value : null;
    const message = [done, after?.message].filter(Boolean).join(' ');
    return {
      value: {
        ok: true,
        changed: after?.changed ?? true,
        ...(after?.moved ? { moved: true } : {}),
        message,
      },
    };
  }

  /**
   * Keeps the element `action` is about outlined while the user decides on a
   * confirmation. Returns what removes it; nothing happens when the action
   * has no element or the page doesn't answer.
   */
  async hold(
    tabId: number,
    action: PageAction,
    tone: 'routine' | 'danger',
  ): Promise<() => Promise<void>> {
    const none = async () => {};
    const ref = action.id === undefined ? undefined : this.#reader.resolve(tabId, action.id);
    if (!ref) return none;
    const label = `Asking you · ${VERBS[action.type]}`;
    try {
      const held = await this.#reader.callFrame<boolean>(
        tabId,
        ref.frameId,
        { op: 'hold', id: ref.localId, label, tone },
        { key: ref.documentKey },
      );
      if (!held || held.stale || !held.value) return none;
    } catch {
      return none;
    }
    return async () => {
      await this.#reader
        .callFrame(tabId, ref.frameId, { op: 'release' }, { inject: false })
        .catch(() => null);
    };
  }

  /** Shows (or hides) the "Tabnaut is working" frame on the tab's page. */
  async working(tabId: number, state: FrameState): Promise<void> {
    await this.#reader.setFrame(tabId, state);
  }

  /** Opens `url` in the tab and waits for it to load. */
  async navigate(tabId: number, url: string): Promise<void> {
    await browser.tabs.update(tabId, { url });
    await waitForLoad(tabId);
  }

  /** Goes back in the tab's history. Returns false when there is nothing to go back to. */
  async back(tabId: number): Promise<boolean> {
    const before = (await browser.tabs.get(tabId)).url;
    try {
      await browser.tabs.goBack(tabId);
    } catch {
      return false;
    }
    await waitForLoad(tabId);
    const after = (await browser.tabs.get(tabId)).url;
    return after !== before;
  }

  /** Goes forward in the tab's history (to undo a step back that left the task's sites). */
  async forward(tabId: number): Promise<void> {
    await browser.tabs.goForward(tabId).catch(() => undefined);
    await waitForLoad(tabId);
  }
}
