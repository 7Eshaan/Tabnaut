/**
 * Runs page actions from the panel: finds which frame an element ID belongs
 * to, runs the action there (or through trusted input), and notices when the
 * action makes the tab load a new page.
 */
import { parseKeyChord } from '@/perception/keys';
import type { ActionFacts, ActionResult, PageAction, TargetPoint } from '@/perception/types';
import { type PageReader, toReadError } from './read-page';
import type { TrustedInput } from './trusted-input';

export interface ActOutcome extends ActionResult {
  /** The tab loaded a new page because of the action. */
  navigated: boolean;
}

/** How long to show the highlight before acting, so the user can follow along. */
export const HIGHLIGHT_LEAD_MS = 250;
const LOAD_TIMEOUT_MS = 20_000;
/** An action that gets no answer from the page in this time has failed. */
const ACTION_TIMEOUT_MS = 30_000;
/** After a page load starts, how long the old page may still answer. */
const UNLOAD_GRACE_MS = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Called<T> = { stale: true } | { stale?: false; value: T };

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

    await this.#reader.inject(tabId, [frameId]);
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
      if (ref) {
        await this.highlight(tabId, frameId, documentKey, ref.localId, VERBS[action.type]);
        await sleep(HIGHLIGHT_LEAD_MS);
      }
      const trusted = this.#trusted();
      const useTrusted =
        trusted !== null &&
        frameId === 0 &&
        (action.type === 'click' || (action.type === 'press_key' && parseKeyChord(action.key)));
      const running = useTrusted
        ? this.#actTrusted(tabId, documentKey, local, trusted, expect ?? null)
        : this.#exec(tabId, frameId, documentKey, local, expect ?? null);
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
      // A form submission or link may start loading just after the action.
      await sleep(80);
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
      await this.#reader.inject(tabId, [frameId]);
      const [first] = await browser.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: (key: string | null, act: PageAction) => {
          const api = globalThis.__tabnaut;
          if (!api || (key !== null && api.documentKey !== key)) return null;
          return api.facts(act);
        },
        args: [ref?.documentKey ?? null, local],
      });
      return (first?.result as ActionFacts | null | undefined) ?? null;
    } catch {
      return null;
    }
  }

  async #exec(
    tabId: number,
    frameId: number,
    documentKey: string | null,
    action: PageAction,
    expect: string | null,
  ): Promise<Called<ActionResult>> {
    const [first] = await browser.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: async (key: string | null, act: PageAction, digest: string | null) => {
        const api = globalThis.__tabnaut;
        if (!api || (key !== null && api.documentKey !== key)) return { stale: true as const };
        return { stale: false as const, value: await api.act(act, digest) };
      },
      args: [documentKey, action, expect],
    });
    const result = first?.result as Called<ActionResult> | undefined;
    if (!result) throw new Error('The page did not answer.');
    return result;
  }

  async #actTrusted(
    tabId: number,
    documentKey: string | null,
    action: PageAction,
    trusted: TrustedInput,
    expect: string | null,
  ): Promise<Called<ActionResult>> {
    let point: TargetPoint | null = null;
    if (action.id !== undefined) {
      const [first] = await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: (key: string | null, id: number) => {
          const api = globalThis.__tabnaut;
          if (!api || (key !== null && api.documentKey !== key)) return { stale: true as const };
          return { stale: false as const, value: api.point(id) };
        },
        args: [documentKey, action.id],
      });
      const called = first?.result as Called<TargetPoint | null> | undefined;
      if (!called || called.stale) return { stale: true };
      point = called.value;
      if (!point) {
        return {
          value: {
            ok: false,
            changed: false,
            message: `Element [${action.id}] is no longer on the page. Read the page again.`,
          },
        };
      }
      // Something covers the element: a real click would land on that instead.
      if (point.covered && action.type === 'click') {
        return this.#exec(tabId, 0, documentKey, action, expect);
      }
    }

    // Check the step still matches what was approved, then start watching, in one call.
    const [observed] = await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (act: PageAction, digest: string | null) => {
        const api = globalThis.__tabnaut;
        if (!api) return false;
        if (digest !== null && !api.verify(act, digest)) return 'changed' as const;
        api.observe(act.id);
        return true;
      },
      args: [action, expect],
    });
    if (observed?.result === 'changed') {
      return {
        value: {
          ok: false,
          changed: false,
          message:
            'The page changed after this step was checked, so it didn’t run. Read the page again before trying it.',
        },
      };
    }
    let done: string;
    if (action.type === 'click' && point) {
      await trusted.click(tabId, point.x, point.y);
      done = 'Clicked it (trusted input).';
    } else if (action.type === 'press_key') {
      const chord = parseKeyChord(action.key);
      if (!chord)
        return { value: { ok: false, changed: false, message: `Unknown key "${action.key}".` } };
      if (action.id !== undefined) {
        await browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: (id: number) => globalThis.__tabnaut?.focus(id),
          args: [action.id],
        });
      }
      await trusted.key(tabId, chord);
      done = `Pressed ${action.key} (trusted input).`;
    } else {
      return this.#exec(tabId, 0, documentKey, action, expect);
    }
    const [settled] = await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: () => globalThis.__tabnaut?.settle() ?? null,
    });
    const after = settled?.result as ActionResult | null | undefined;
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

  async highlight(
    tabId: number,
    frameId: number,
    documentKey: string | null,
    localId: number,
    label: string,
  ): Promise<void> {
    try {
      await browser.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: (key: string | null, id: number, text: string) => {
          const api = globalThis.__tabnaut;
          if (api && (key === null || api.documentKey === key)) api.highlight(id, text);
        },
        args: [documentKey, localId, label],
      });
    } catch {
      // Highlighting is a courtesy; never fail an action over it.
    }
  }

  /** Shows (or hides) the "Tabnaut is working" frame on the tab's page. */
  async working(tabId: number, state: 'working' | 'paused' | 'off'): Promise<void> {
    try {
      if (state !== 'off') await this.#reader.inject(tabId, [0]);
      await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: (value: 'working' | 'paused' | 'off') => globalThis.__tabnaut?.working(value),
        args: [state],
      });
    } catch {
      // No access, or the page is gone.
    }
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
}
