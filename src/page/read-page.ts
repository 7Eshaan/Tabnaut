/**
 * Reads pages for the panel: injects the perception script on demand, asks
 * every frame for its snapshot, and merges them. Keeps one ID map per tab so
 * element IDs stay stable between snapshots.
 */
import { type FormattedSnapshot, formatSnapshot } from '@/perception/format';
import {
  type ElementRef,
  type FrameResult,
  IdCounter,
  IdMap,
  mergeFrames,
  type PageSnapshot,
} from '@/perception/merge';
import { truncateToTokens } from '@/perception/tokens';
import type {
  ControlNode,
  FrameSnapshot,
  ReadableText,
  SnapNode,
  SnapshotOptions,
} from '@/perception/types';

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
}

export interface ReadText {
  readable: ReadableText;
  text: string;
  tokens: number;
  cut: boolean;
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

  /** Drops state for a closed tab. */
  forget(tabId: number): void {
    this.#ids.delete(tabId);
  }

  async inject(tabId: number, frames: boolean | number[]): Promise<void> {
    const target =
      typeof frames === 'boolean' ? { tabId, allFrames: frames } : { tabId, frameIds: frames };
    try {
      await browser.scripting.executeScript({ target, files: [SCRIPT] });
    } catch (error) {
      throw toReadError(error);
    }
  }

  /** A snapshot of the tab's controls and text, formatted to fit `budget` tokens. */
  async snapshot(tabId: number, budget?: number, options: SnapshotOptions = {}): Promise<PageRead> {
    await this.inject(tabId, true);
    let results: Array<{ frameId: number; result?: FrameSnapshot | null }>;
    try {
      results = await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (opts: SnapshotOptions) => globalThis.__tabnaut?.snapshot(opts) ?? null,
        args: [options],
      });
    } catch (error) {
      throw toReadError(error);
    }
    const frames: FrameResult[] = [];
    for (const { frameId, result } of results) {
      if (result) frames.push({ frameId, snapshot: result });
    }
    if (!frames.some((frame) => frame.frameId === 0)) {
      throw new PageReadError('no-access', 'Tabnaut couldn’t read the top of this page.');
    }
    const page = mergeFrames(frames, this.#idsFor(tabId));
    return { page, formatted: formatSnapshot(page, budget) };
  }

  /** The page's main text (Readability), cut to about `budget` tokens. */
  async readText(tabId: number, budget = DEFAULT_TEXT_BUDGET): Promise<ReadText> {
    await this.inject(tabId, false);
    let readable: ReadableText | undefined;
    try {
      const [first] = await browser.scripting.executeScript({
        target: { tabId },
        func: () => globalThis.__tabnaut?.readable() ?? null,
      });
      readable = first?.result ?? undefined;
    } catch (error) {
      throw toReadError(error);
    }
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
