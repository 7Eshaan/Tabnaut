/**
 * Reads pages for the panel: asks every frame for its snapshot (injecting the
 * perception script only where it isn't there yet), and merges them. Keeps one
 * ID map per tab so element IDs stay stable between snapshots. Every call into
 * a page goes through `call`, one `scripting.executeScript` each.
 */
import { type FormattedSnapshot, formatSnapshot } from '@/perception/format';
import {
  type ElementRef,
  type FramePlacement,
  type FrameResult,
  IdCounter,
  IdMap,
  mergeFrames,
  type PageSnapshot,
} from '@/perception/merge';
import { truncateToTokens } from '@/perception/tokens';
import type {
  ControlNode,
  FrameState,
  PageRequest,
  ReadableText,
  SnapNode,
  SnapshotOptions,
  SnapshotReply,
} from '@/perception/types';
import { API_VERSION } from '@/perception/version';
import type { ToolForm } from '@/perception/webmcp';

const SCRIPT = '/perception.js';

export const DEFAULT_TEXT_BUDGET = 4000;

export type ReadErrorCode = 'no-access' | 'restricted' | 'error-page' | 'unknown';

export class PageReadError extends Error {
  readonly code: ReadErrorCode;
  constructor(code: ReadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PageReadError';
    this.code = code;
  }
}

/** Turns the browsers' injection errors into something a person can act on. */
export function toReadError(error: unknown): PageReadError {
  if (error instanceof PageReadError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/permission|Cannot access contents|Missing host/i.test(message)) {
    return new PageReadError('no-access', 'Tabnaut doesn’t have access to this site.', {
      cause: error,
    });
  }
  if (/error page/i.test(message)) {
    return new PageReadError('error-page', 'The tab is showing an error page.', { cause: error });
  }
  if (
    /chrome:|extensions gallery|about:|moz-extension|chrome-extension|cannot be scripted/i.test(
      message,
    )
  ) {
    return new PageReadError('restricted', 'The browser doesn’t let extensions read this page.', {
      cause: error,
    });
  }
  return new PageReadError('unknown', `Couldn’t read the page: ${message}`, { cause: error });
}

export interface PageRead {
  page: PageSnapshot;
  formatted: FormattedSnapshot;
  /** The top document's key, and the forms it declares as WebMCP tools. */
  top: { documentKey: string; toolForms: ToolForm[] };
}

/** A page call's answer: the script isn't there, the document changed, or a value. */
type PageReply = { missing: true } | { stale: true } | { value: unknown };

/** One frame's answer to `PageReader.call`. */
export type Called<T> = { stale: true } | { stale?: false; value: T };

/**
 * Runs in the page (isolated world): one request, through the perception API.
 * Must not use anything from outside. With `frame`, also keeps the "working"
 * frame shown on the top document, so a new page gets it without another call.
 */
function pageCall(
  version: number,
  frame: FrameState | null,
  key: string | null,
  request: PageRequest,
): PageReply | Promise<PageReply> {
  const api = globalThis.__tabnaut;
  if (!api || api.version !== version || typeof api.run !== 'function') return { missing: true };
  if (frame && window === window.top) api.working(frame);
  if (key !== null && api.documentKey !== key) return { stale: true };
  return Promise.resolve(api.run(request)).then((value) => ({ value }));
}

const isMissing = (reply: unknown): boolean =>
  typeof reply !== 'object' || reply === null || 'missing' in reply;

export interface ReadText {
  readable: ReadableText;
  text: string;
  tokens: number;
  cut: boolean;
}

/** Labels the frames left unread because their site is outside the task's sites. */
function markOutside(nodes: SnapNode[], keep: (url: string) => boolean): void {
  for (const node of nodes) {
    if (node.kind === 'frame') {
      if (node.children) markOutside(node.children, keep);
      else if (!keep(node.url)) node.outside = true;
    } else if (node.kind === 'group' || (node.kind === 'control' && node.children)) {
      markOutside(node.children ?? [], keep);
    }
  }
}

/** Every control in a page, including those in frames and nested controls. */
export function* controlsOf(nodes: readonly SnapNode[]): Generator<ControlNode> {
  for (const node of nodes) {
    if (node.kind === 'control') {
      yield node;
      if (node.children) yield* controlsOf(node.children);
    } else if ((node.kind === 'group' || node.kind === 'frame') && node.children) {
      yield* controlsOf(node.children);
    }
  }
}

export class PageReader {
  #ids = new Map<number, IdMap>();
  #counter = new IdCounter();
  /** The "working" frame each tab's page should show, and what it was last told. */
  #frame = new Map<number, FrameState>();
  #frameShown = new Map<number, FrameState>();
  /** Where each tab's separately read frames sit, from its latest snapshot. */
  #placements = new Map<number, Record<number, FramePlacement>>();

  #idsFor(tabId: number): IdMap {
    let ids = this.#ids.get(tabId);
    if (!ids) {
      ids = new IdMap(this.#counter);
      this.#ids.set(tabId, ids);
    }
    return ids;
  }

  /** Starts numbering afresh, for a new task: small IDs, unique across all its tabs. */
  reset(): void {
    this.#ids.clear();
    this.#counter = new IdCounter();
  }

  /** The tab whose snapshot an ID came from, if any. */
  ownerOf(id: number): number | undefined {
    for (const [tabId, ids] of this.#ids) if (ids.resolve(id)) return tabId;
    return undefined;
  }

  /** Where a page-wide element ID points, if it came from a snapshot of this tab. */
  resolve(tabId: number, id: number): ElementRef | undefined {
    return this.#ids.get(tabId)?.resolve(id);
  }

  /** The page-wide ID for an element a frame named itself (e.g. a field of a tool form). */
  pageIdFor(tabId: number, ref: ElementRef): number {
    return this.#idsFor(tabId).idFor(ref);
  }

  /** Where a tab's frames sit, by frame ID, as its latest snapshot placed them. */
  placementsOf(tabId: number): Record<number, FramePlacement> {
    return this.#placements.get(tabId) ?? {};
  }

  /** Drops state for a closed tab. */
  forget(tabId: number): void {
    this.#ids.delete(tabId);
    this.#placements.delete(tabId);
    this.#frame.delete(tabId);
    this.#frameShown.delete(tabId);
  }

  /**
   * Runs `request` in the tab's frames: one round trip, plus one injection and
   * a retry for frames that don't have the perception script yet (a new page,
   * or an update of Tabnaut). With `key`, a frame whose document isn't the one
   * the request was made for answers `stale`. Frames that answered nothing are
   * left out.
   */
  async call<T>(
    tabId: number,
    frames: 'all' | number[],
    request: PageRequest,
    { key = null, inject = true }: { key?: string | null; inject?: boolean } = {},
  ): Promise<Array<{ frameId: number; reply: Called<T> }>> {
    const wanted = this.#frame.get(tabId);
    const frame = request.op !== 'working' && wanted && wanted !== 'off' ? wanted : null;
    type Target = { tabId: number; allFrames: true } | { tabId: number; frameIds: number[] };
    const run = (target: Target) =>
      browser.scripting.executeScript({
        target,
        func: pageCall,
        args: [API_VERSION, frame, key, request],
      });
    let results: Array<{ frameId: number; result?: unknown }>;
    try {
      results = await run(
        frames === 'all' ? { tabId, allFrames: true } : { tabId, frameIds: frames },
      );
      const missing = results
        .filter((entry) => isMissing(entry.result))
        .map((entry) => entry.frameId);
      if (missing.length && inject) {
        await this.inject(tabId, missing);
        const again = await run({ tabId, frameIds: missing });
        results = [...results.filter((entry) => !missing.includes(entry.frameId)), ...again];
      }
    } catch (error) {
      throw toReadError(error);
    }
    const answered = results.filter((entry) => !isMissing(entry.result));
    if (frame && answered.some((entry) => entry.frameId === 0)) this.#frameShown.set(tabId, frame);
    return answered.map(({ frameId, result }) => {
      const reply = result as { stale: true } | { value: T };
      return { frameId, reply: 'stale' in reply ? { stale: true } : { value: reply.value } };
    });
  }

  /** Runs `request` in one frame; null when that frame didn't answer. */
  async callFrame<T>(
    tabId: number,
    frameId: number,
    request: PageRequest,
    options?: { key?: string | null; inject?: boolean },
  ): Promise<Called<T> | null> {
    const [first] = await this.call<T>(tabId, [frameId], request, options);
    return first?.reply ?? null;
  }

  /**
   * Shows the "Tabnaut is working" (or paused) frame on the tab's page, or
   * hides it. Only calls the page when the state changed: every later call
   * carries the state too, so a page the task moves to gets the frame as well.
   */
  async setFrame(tabId: number, state: FrameState): Promise<void> {
    this.#frame.set(tabId, state);
    if (this.#frameShown.get(tabId) === state) return;
    try {
      await this.call(tabId, [0], { op: 'working', state }, { inject: state !== 'off' });
      this.#frameShown.set(tabId, state);
    } catch {
      // No access, or the page is gone.
    }
  }

  /** Loads the perception script into frames (it installs itself once per document). */
  async inject(tabId: number, frames: boolean | number[]): Promise<void> {
    const target =
      typeof frames === 'boolean' ? { tabId, allFrames: frames } : { tabId, frameIds: frames };
    try {
      await browser.scripting.executeScript({ target, files: [SCRIPT] });
    } catch (error) {
      throw toReadError(error);
    }
  }

  /**
   * A snapshot of the tab's controls and text, formatted to fit `budget`
   * tokens, with the top document's tool forms (in the same call).
   */
  async snapshot(
    tabId: number,
    budget?: number,
    options: SnapshotOptions = {},
    keepFrame?: (url: string) => boolean,
  ): Promise<PageRead> {
    const results = await this.call<SnapshotReply>(tabId, 'all', {
      op: 'snapshot',
      options,
      toolForms: true,
    });
    const frames: FrameResult[] = [];
    let top: PageRead['top'] | undefined;
    for (const { frameId, reply } of results) {
      const snapshot = reply.stale ? null : reply.value.snapshot;
      if (!snapshot) continue;
      // A frame from a site the task may not use isn't read at all (the top frame was checked).
      if (frameId !== 0 && keepFrame && !keepFrame(snapshot.url)) continue;
      frames.push({ frameId, snapshot });
      if (frameId === 0 && !reply.stale) {
        top = { documentKey: snapshot.documentKey, toolForms: reply.value.toolForms ?? [] };
      }
    }
    if (!top) {
      throw new PageReadError('no-access', 'Tabnaut couldn’t read the top of this page.');
    }
    const page = mergeFrames(frames, this.#idsFor(tabId));
    this.#placements.set(tabId, page.placements);
    if (keepFrame) markOutside(page.nodes, keepFrame);
    return { page, formatted: formatSnapshot(page, budget), top };
  }

  /** The page's main text (Readability), cut to about `budget` tokens. */
  async readText(tabId: number, budget = DEFAULT_TEXT_BUDGET): Promise<ReadText> {
    const reply = await this.callFrame<ReadableText | null>(tabId, 0, { op: 'readable' });
    const readable = reply && !reply.stale ? reply.value : null;
    if (!readable) throw new PageReadError('unknown', 'The page returned no text.');
    const { text, cut } = truncateToTokens(readable.text, budget);
    const full = cut ? `${text}\n\n[The text continues; it was cut to save space.]` : text;
    return { readable, text: full, tokens: Math.ceil(full.length / 3.5), cut };
  }

  /** Draws the snapshot's IDs on the page; returns how many labels are visible. */
  async showLabels(tabId: number, page: PageSnapshot): Promise<number> {
    const ids = this.#idsFor(tabId);
    const byFrame = new Map<number, Array<[number, number]>>();
    for (const control of controlsOf(page.nodes)) {
      const ref = ids.resolve(control.id);
      if (!ref) continue;
      const list = byFrame.get(ref.frameId) ?? [];
      list.push([ref.localId, control.id]);
      byFrame.set(ref.frameId, list);
    }
    let shown = 0;
    for (const [frameId, labels] of byFrame) {
      try {
        const [result] = await browser.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          func: (pairs: Array<[number, number]>) => globalThis.__tabnaut?.showLabels(pairs) ?? 0,
          args: [labels],
        });
        shown += result?.result ?? 0;
      } catch {
        // The frame navigated away; skip it.
      }
    }
    return shown;
  }

  async hideLabels(tabId: number): Promise<void> {
    try {
      await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => globalThis.__tabnaut?.hideLabels(),
      });
    } catch {
      // Nothing to hide, or no access any more.
    }
  }
}
