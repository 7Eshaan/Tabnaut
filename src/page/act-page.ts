/**
 * Runs page actions from the panel: finds which frame an element ID belongs
 * to, runs the action there, and notices when the action makes the tab load
 * a new page.
 *
 * With full control (Chrome's debugger, ADR 0031), clicks, hovering,
 * dragging, typing and key presses are real input; the step then waits for
 * the network requests it set off, and a dialog the page opens (`confirm`,
 * `alert`) is reported rather than freezing the task. Without it (Firefox, or
 * full control off), every action is made of script events in the page.
 */
import { truncate } from '@/perception/dom';
import { parseKeyChord } from '@/perception/keys';
import type {
  ActionFacts,
  ActionResult,
  FrameBox,
  FrameState,
  PageAction,
  PointHit,
  Prepared,
  TargetPoint,
  ViewportPoint,
} from '@/perception/types';
import {
  type ClosedDialog,
  type FullControl,
  type NetworkWatch,
  type PageDialog,
  resizeCapture,
  type Screenshot,
} from './full-control';
import { type Called, type PageReader, toReadError } from './read-page';

export interface ActOutcome extends ActionResult {
  /** The tab loaded a new page because of the action. */
  navigated: boolean;
  /** Dialogs the page opened that closed before Tabnaut answered them. */
  closedDialogs?: PageDialog[];
}

/** How long to show the highlight and the pointer reaching the element before acting, so the user can follow along. */
export const HIGHLIGHT_LEAD_MS = 300;
const LOAD_TIMEOUT_MS = 20_000;
/** An action that gets no answer from the page in this time has failed. */
const ACTION_TIMEOUT_MS = 30_000;
/** After a page load starts, how long the old page may still answer. */
const UNLOAD_GRACE_MS = 300;
/** The longest a step waits for the network requests it set off. */
const NETWORK_WAIT_MS = 8_000;
/** After a dialog is answered, how long to wait for the step that opened it to finish. */
const AFTER_DIALOG_MS = 10_000;
/** How long a dialog may take to close by itself (another client of the debugger answering it). */
const DIALOG_CLOSE_MS = 250;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const VERBS: Record<PageAction['type'], string> = {
  click: 'click',
  type: 'type',
  select: 'select',
  scroll: 'scroll',
  press_key: 'key',
  hover: 'hover',
  drag: 'drag',
  upload: 'upload',
};

/** Steps real input can do (the page says when one can't, and it falls back to script events). */
const REAL_INPUT = new Set<PageAction['type']>(['click', 'hover', 'drag', 'type', 'press_key']);
/** Keys go to the focused frame, and script can't move focus into a frame from another site. */
const KEYS = new Set<PageAction['type']>(['type', 'press_key']);

const CHANGED_MESSAGE =
  'The page changed after this step was checked, so it didn’t run. Read the page again before trying it.';

/** What the model is told about a dialog the page opened. */
export function dialogText(dialog: PageDialog): string {
  return `${dialogSays(dialog)} The page is frozen until it's answered: use answer_dialog (accept true for OK, false for Cancel).`;
}

/** For the model: a dialog that closed before Tabnaut answered it. */
export function closedDialogText({ dialog, accepted }: ClosedDialog): string {
  const button = accepted ? 'OK' : 'Cancel';
  return `${dialogSays(dialog)} It was closed with ${button} before Tabnaut answered it: the user answered it, or Chrome closed it. Take that as the answer: don't open it again unless the user asks.`;
}

function dialogSays(dialog: PageDialog): string {
  const kind = {
    alert: 'a message with an OK button',
    confirm: 'a question with OK and Cancel',
    prompt: 'a question that asks for text, with OK and Cancel',
    beforeunload: 'a “leave this page?” check',
  }[dialog.type];
  const said = dialog.message ? `: "${truncate(dialog.message, 300)}"` : '';
  const suggested = dialog.defaultPrompt
    ? ` It suggests "${truncate(dialog.defaultPrompt, 100)}".`
    : '';
  return `The page opened a dialog, ${kind}${said}.${suggested}`;
}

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

const shift = (point: TargetPoint, by: ViewportPoint): TargetPoint => ({
  ...point,
  x: point.x + by.x,
  y: point.y + by.y,
});

/** An element found at a point of a screenshot, with its page-wide ID. */
export type PointTarget =
  | { found: true; id: number; target: string }
  | Extract<PointHit, { found: false }>;

export class PageActor {
  readonly #reader: PageReader;
  readonly #control: () => FullControl | null;
  /** Per tab: the step that opened a dialog, which finishes once the dialog is answered. */
  readonly #afterDialog = new Map<number, Promise<Called<ActionResult>>>();

  constructor(reader: PageReader, control: () => FullControl | null = () => null) {
    this.#reader = reader;
    this.#control = control;
  }

  /** Full control for the tab, if it's on and the user hasn't cancelled Chrome's debugging bar there. */
  #usable(tabId: number): FullControl | null {
    const control = this.#control();
    return control?.usable(tabId) ? control : null;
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
    const local = this.#local(tabId, action, ref?.localId);
    if (!local) {
      return {
        ok: false,
        changed: false,
        navigated: false,
        message: `There is no element [${action.type === 'drag' ? action.to : ''}] to drop onto in the same part of the page. Use an ID from the most recent read.`,
      };
    }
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
    // Attaching can fail (DevTools is open on the tab, say): then the step goes by script events.
    let control = this.#usable(tabId);
    const network = control ? await control.network(tabId).catch(() => null) : null;
    if (!network) control = null;
    let dialog = control?.dialogOpened(tabId);
    /** Dialogs that closed before Tabnaut answered them, for the model. */
    const closed: ClosedDialog[] = [];
    // One the user answered after the last step, if the model didn't ask about it since.
    const earlier = control?.closedByBrowser(tabId);
    if (earlier) {
      closed.push(earlier);
      this.#afterDialog.delete(tabId);
    }
    const noting = (outcome: ActOutcome): ActOutcome =>
      closed.length
        ? {
            ...outcome,
            message: `${closed.map(closedDialogText).join(' ')} ${outcome.message}`,
            closedDialogs: closed.map((gone) => gone.dialog),
          }
        : outcome;
    try {
      const real =
        control &&
        network &&
        REAL_INPUT.has(action.type) &&
        !(frameId !== 0 && KEYS.has(action.type));
      const running =
        real && control && network
          ? this.#actReal(
              tabId,
              frameId,
              documentKey,
              local,
              control,
              network,
              expect ?? null,
              lead,
            )
          : this.#exec(tabId, frameId, documentKey, local, expect ?? null, lead);
      // Answered after the race is decided, or failed because the page went away.
      running.catch(() => {});
      const timeout = sleep(ACTION_TIMEOUT_MS).then(() => 'timeout' as const);
      for (;;) {
        // Firefox never answers a call whose page unloads mid-way, so race the
        // call against the tab starting to load a new page.
        const called = await Promise.race([
          running,
          navigation.loading.then(() => sleep(UNLOAD_GRACE_MS)).then(() => 'unloaded' as const),
          timeout,
          ...(dialog ? [dialog.opened.then((opened) => ({ dialog: opened }))] : []),
        ]);
        if (called === 'timeout') throw new Error('The page did not answer.');
        if (called === 'unloaded') {
          await waitForLoad(tabId);
          return noting({
            ok: true,
            changed: true,
            navigated: true,
            message: `Done (${VERBS[action.type]}); the tab loaded a new page.`,
          });
        }
        if ('dialog' in called) {
          // Something else may answer it at once (another debugger client): then the step goes on.
          await sleep(DIALOG_CLOSE_MS);
          const gone = control?.closedByBrowser(tabId);
          if (gone && control && gone.dialog === called.dialog) {
            closed.push(gone);
            dialog?.cancel();
            dialog = control.dialogOpened(tabId);
            continue;
          }
          // The page is frozen until the dialog is answered; the step finishes after that.
          this.#afterDialog.set(tabId, running);
          return noting({
            ok: true,
            changed: true,
            moved: true,
            navigated: false,
            message: dialogText(called.dialog),
          });
        }
        if (called.stale) {
          return noting({
            ok: false,
            changed: false,
            navigated: false,
            message:
              'The page changed since it was read (it reloaded or moved on). Read the page again.',
          });
        }
        const result = called.value;
        // The page waited for things to settle before answering, so a form
        // submission or link the action set off has started loading by now.
        const tab = await browser.tabs.get(tabId);
        if (navigation.started || tab.status === 'loading') {
          await waitForLoad(tabId);
          return noting({ ...result, changed: true, navigated: true });
        }
        return noting({ ...result, navigated: false });
      }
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
      dialog?.cancel();
      navigation.stop();
    }
  }

  /**
   * The action with the IDs its frame knows: the element's own, and for a
   * drag, the drop target's (which must be in the same frame). Null when the
   * drop target isn't.
   */
  #local(tabId: number, action: PageAction, localId: number | undefined): PageAction | null {
    if (localId === undefined) return action;
    if (action.type === 'drag' && action.to !== undefined) {
      const source = action.id === undefined ? undefined : this.#reader.resolve(tabId, action.id);
      const target = this.#reader.resolve(tabId, action.to);
      if (
        !source ||
        !target ||
        target.frameId !== source.frameId ||
        target.documentKey !== source.documentKey
      ) {
        return null;
      }
      return { ...action, id: localId, to: target.localId };
    }
    return { ...action, id: localId } as PageAction;
  }

  /**
   * What `action` (with a page-wide ID) would do, read from the page: for the
   * safety policy. Null when the element is gone or the page has changed.
   */
  async facts(tabId: number, action: PageAction): Promise<ActionFacts | null> {
    const ref = action.id === undefined ? undefined : this.#reader.resolve(tabId, action.id);
    if (action.id !== undefined && !ref) return null;
    const frameId = ref?.frameId ?? 0;
    const local = this.#local(tabId, action, ref?.localId);
    if (!local) return null;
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

  /** Runs the action in its frame with script events (highlighting it first, with `lead`). */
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
   * Real input: one call highlights the element, finds where the input goes,
   * checks the step still matches what was approved, gets the page ready and
   * starts watching; then the input, from outside the page; then a wait for
   * the requests it set off, and one call to see what changed.
   */
  async #actReal(
    tabId: number,
    frameId: number,
    documentKey: string | null,
    action: PageAction,
    control: FullControl,
    network: NetworkWatch,
    expect: string | null,
    lead: { highlight?: string; leadMs?: number },
  ): Promise<Called<ActionResult>> {
    const prepared = await this.#reader.callFrame<Prepared>(
      tabId,
      frameId,
      { op: 'prepare', action, expect, ...lead },
      { key: documentKey },
    );
    if (!prepared) throw new Error('The page did not answer.');
    if (prepared.stale) return { stale: true };
    const ready = prepared.value;
    if (!ready.ready) {
      // Something covers the element (real input would land on that), or
      // real input can't do this step: script events can.
      if (ready.reason === 'covered' || ready.reason === 'synthetic') {
        return this.#exec(tabId, frameId, documentKey, action, expect);
      }
      const message =
        ready.reason === 'gone'
          ? `Element [${action.id}] is no longer on the page. Read the page again.`
          : ready.reason === 'changed'
            ? CHANGED_MESSAGE
            : (ready.message ?? 'The step couldn’t run.');
      return { value: { ok: false, changed: false, message } };
    }
    let { point, to } = ready;
    if (frameId !== 0 && point) {
      // Where the frame sits in the page: real input is aimed at the whole tab.
      const offset = await this.#frameOffset(tabId, frameId, point);
      if (!offset) return this.#exec(tabId, frameId, documentKey, action, expect);
      point = shift(point, offset);
      if (to) to = shift(to, offset);
    }
    switch (action.type) {
      case 'click':
        if (!point) return this.#exec(tabId, frameId, documentKey, action, expect);
        await control.click(tabId, point, {
          button: action.button ?? 'left',
          count: action.double && (action.button ?? 'left') === 'left' ? 2 : 1,
        });
        break;
      case 'hover':
        if (!point) return this.#exec(tabId, frameId, documentKey, action, expect);
        await control.hover(tabId, point);
        break;
      case 'drag':
        if (!point || !to) return this.#exec(tabId, frameId, documentKey, action, expect);
        await control.drag(tabId, point, to);
        break;
      case 'type':
        await control.type(tabId, action.text);
        break;
      case 'press_key': {
        const chord = parseKeyChord(action.key);
        if (!chord) return this.#exec(tabId, frameId, documentKey, action, expect);
        await control.key(tabId, chord);
        break;
      }
      default:
        return this.#exec(tabId, frameId, documentKey, action, expect);
    }
    await network.idle(NETWORK_WAIT_MS);
    const settled = await this.#reader.callFrame<ActionResult>(
      tabId,
      frameId,
      { op: 'settle' },
      { inject: false },
    );
    if (settled && !settled.stale) return { value: settled.value };
    return { value: { ok: true, changed: true, message: `Done (${VERBS[action.type]}).` } };
  }

  /**
   * Where a frame's viewport starts in the tab's, found frame by frame up to
   * the top (each brought into view in its parent). Null when a frame on the
   * way can't be found, or something covers it at `inner`.
   */
  async #frameOffset(
    tabId: number,
    frameId: number,
    inner: ViewportPoint,
  ): Promise<ViewportPoint | null> {
    const placements = this.#reader.placementsOf(tabId);
    const offset = { x: 0, y: 0 };
    let point = { x: inner.x, y: inner.y };
    let current = frameId;
    for (let depth = 0; current !== 0 && depth < 10; depth++) {
      const placement = placements[current];
      if (!placement) return null;
      const box = await this.#reader
        .callFrame<FrameBox>(
          tabId,
          placement.parent,
          { op: 'frameBox', match: placement.match, inner: point },
          { inject: false },
        )
        .catch(() => null);
      if (!box || box.stale || !box.value.found || box.value.covered) return null;
      point = { x: point.x + box.value.x, y: point.y + box.value.y };
      offset.x += box.value.x;
      offset.y += box.value.y;
      current = placement.parent;
    }
    return current === 0 ? offset : null;
  }

  /** The dialog the page in the tab has open, if full control is on and one is. */
  dialog(tabId: number): PageDialog | null {
    return this.#control()?.dialog(tabId) ?? null;
  }

  /** Answers the page's open dialog, then reports how the step that opened it ended. */
  async answerDialog(tabId: number, accept: boolean, text?: string): Promise<ActOutcome> {
    const control = this.#control();
    const open = control?.dialog(tabId);
    if (!control || !open) {
      return {
        ok: false,
        changed: false,
        navigated: false,
        message: 'There is no dialog open on the page.',
      };
    }
    const button = accept ? 'OK' : 'Cancel';
    const typed = accept && open.type === 'prompt' && text !== undefined ? ` with "${text}"` : '';
    return this.#afterDialogClosed(
      tabId,
      control,
      `Pressed ${button}${typed} on the page’s dialog.`,
      () => control.answerDialog(tabId, accept, open.type === 'prompt' ? text : undefined),
    );
  }

  /**
   * When the dialog a step opened closed before Tabnaut answered it (the user
   * answered it, or Chrome closed it), how the step ended; null if none did.
   */
  async dialogClosed(tabId: number): Promise<ActOutcome | null> {
    const control = this.#control();
    const gone = control?.closedByBrowser(tabId);
    if (!control || !gone) return null;
    const outcome = await this.#afterDialogClosed(
      tabId,
      control,
      closedDialogText(gone),
      async () => {},
    );
    return { ...outcome, closedDialogs: [gone.dialog] };
  }

  /** Closes the dialog with `close`, then reports how the step that opened it ended. */
  async #afterDialogClosed(
    tabId: number,
    control: FullControl,
    said: string,
    close: () => Promise<void>,
  ): Promise<ActOutcome> {
    const navigation = watchNavigation(tabId);
    try {
      await close();
      const again = control.dialogOpened(tabId);
      const pending = this.#afterDialog.get(tabId);
      this.#afterDialog.delete(tabId);
      const outcome = pending
        ? await Promise.race([
            pending.catch(() => null),
            navigation.loading.then(() => 'unloaded' as const),
            again.opened.then((dialog) => ({ dialog })),
            sleep(AFTER_DIALOG_MS).then(() => null),
          ])
        : null;
      again.cancel();
      if (outcome && typeof outcome === 'object' && 'dialog' in outcome) {
        if (pending) this.#afterDialog.set(tabId, pending);
        return {
          ok: true,
          changed: true,
          moved: true,
          navigated: false,
          message: `${said} ${dialogText(outcome.dialog)}`,
        };
      }
      const tab = await browser.tabs.get(tabId).catch(() => undefined);
      if (outcome === 'unloaded' || navigation.started || tab?.status === 'loading') {
        await waitForLoad(tabId);
        return {
          ok: true,
          changed: true,
          navigated: true,
          message: `${said} The tab loaded a new page.`,
        };
      }
      const step = outcome && !outcome.stale ? outcome.value : null;
      return {
        ok: true,
        changed: true,
        moved: true,
        navigated: false,
        message: step?.message ? `${said} ${step.message}` : said,
      };
    } finally {
      navigation.stop();
    }
  }

  /**
   * What is at a point of the tab's viewport (from a screenshot), with a
   * page-wide ID, so a click there is checked like any other.
   */
  async elementAt(tabId: number, point: ViewportPoint): Promise<PointTarget> {
    const reply = await this.#reader.callFrame<PointHit & { documentKey: string }>(tabId, 0, {
      op: 'elementAt',
      point,
    });
    if (!reply || reply.stale) return { found: false, reason: 'nothing' };
    const hit = reply.value;
    if (!hit.found) return { found: false, reason: hit.reason };
    const id = this.#reader.pageIdFor(tabId, {
      frameId: 0,
      documentKey: hit.documentKey,
      localId: hit.id,
    });
    return { found: true, id, target: hit.target };
  }

  /**
   * The visible part of the tab, without Tabnaut's marks on it. Through the
   * debugger with full control; otherwise the browser's capture of the
   * visible tab, which must be the active one in its window and needs access
   * to every site in Firefox.
   */
  async screenshot(tabId: number, maxEdge: number): Promise<Screenshot> {
    const control = this.#usable(tabId);
    const size = await this.#conceal(tabId, true);
    try {
      if (control) {
        try {
          return await control.screenshot(tabId, maxEdge);
        } catch (error) {
          // Attaching failed (DevTools may be open on the tab): capture it the other way.
          if (control.usable(tabId)) throw error;
        }
      }
      const tab = await browser.tabs.get(tabId);
      if (!tab.active) {
        throw new Error('Screenshots need the tab in front. Switch to it, then try again.');
      }
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, {
        format: 'jpeg',
        quality: 85,
      });
      const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const width = size?.width || tab.width || 1280;
      const height = size?.height || tab.height || 800;
      return await resizeCapture(base64, width, height, maxEdge);
    } finally {
      await this.#conceal(tabId, false);
    }
  }

  /** Hides (or shows) Tabnaut's marks on the page; answers with the viewport's size. */
  async #conceal(
    tabId: number,
    hidden: boolean,
  ): Promise<{ width: number; height: number } | null> {
    const reply = await this.#reader
      .callFrame<{ width: number; height: number }>(
        tabId,
        0,
        { op: 'conceal', hidden },
        { inject: false },
      )
      .catch(() => null);
    return reply && !reply.stale ? reply.value : null;
  }

  /** Where the top document has click handlers (for the page reader), with full control. */
  async clickable(tabId: number) {
    const control = this.#usable(tabId);
    return control ? control.clickableRects(tabId) : [];
  }

  /** Stops using full control in the tab (at the end of a task). */
  async release(tabId: number): Promise<void> {
    this.#afterDialog.delete(tabId);
    await this.#control()?.release(tabId);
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
