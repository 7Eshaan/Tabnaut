/**
 * The agent's hands in the browser: reads and acts on one tab (the task's
 * tab, fixed when the task starts), asks for site access when the task
 * reaches a new site, and returns the updated page after every action.
 */
import type { PageActor } from '@/page/act-page';
import type { PageReader } from '@/page/read-page';
import { accessFor, type PageAccess } from '@/page/site-access';
import { MAX_VISITS } from '@/perception/collect';
import type { RunControl } from './control';
import { wrapPageContent } from './page-content';
import type { AgentAction, AgentHost, HostResult } from './tools';

/** Waiting for text gives up after this long. */
export const WAIT_LIMIT_MS = 15_000;
const POLL_MS = 400;
/** extract reads (nearly) the whole page, not just the budgeted snapshot. */
const EXTRACT_MAX_NODES = Math.floor(MAX_VISITS / 3);
const EXTRACT_MAX_LINES = 40;

export interface BrowserHostOptions {
  tabId: number;
  browserName: 'chrome' | 'firefox';
  reader: PageReader;
  actor: PageActor;
  control: RunControl;
  /** Shows the user an "Allow on host" prompt; resolves with whether they allowed it. */
  requestAccess(access: Extract<PageAccess, { state: 'needs-permission' }>): Promise<boolean>;
  /** Shows the question in the panel and resolves with the user's answer. */
  askUser(question: string): Promise<string>;
}

export class HostError extends Error {
  override name = 'HostError';
}

const LINE = /^\s*(?:- )?\[(\d+)\]/;

/** Most lines of one list item (or row) shown around a match. */
const ITEM_LINES = 6;

/**
 * Splits snapshot lines into items: a list item ("- " line plus the lines
 * continuing it at the same indentation, and anything nested deeper) or a
 * single line. Returns, for each line, the index of its item's first line.
 */
function itemStarts(all: readonly string[]): number[] {
  const starts: number[] = [];
  let item = -1;
  let indent = '';
  all.forEach((line, index) => {
    const bullet = /^(\s*)- /.exec(line);
    if (bullet) {
      item = index;
      indent = bullet[1] ?? '';
    } else if (
      item >= 0 &&
      line.startsWith(`${indent}  `) &&
      !/^\s*#{1,6} /.test(line) &&
      line.trim() !== ''
    ) {
      // Continues the current item.
    } else {
      item = -1;
    }
    starts.push(item >= 0 ? item : index);
  });
  return starts;
}

/**
 * Lines of `text` that contain `query` (or all its words), each with its
 * nearest heading. A match inside a list item brings the whole item, so the
 * item's buttons and links come along with the text that matched.
 */
export function matchingLines(text: string, query: string): { lines: string[]; total: number } {
  const phrase = query.trim().toLowerCase();
  const words = phrase.split(/\s+/).filter(Boolean);
  const all = text.split('\n');
  const starts = itemStarts(all);
  const out: string[] = [];
  const shown = new Set<number>();
  let total = 0;
  let heading: string | null = null;
  let headingShown = false;
  for (const [index, line] of all.entries()) {
    if (/^\s*#{1,6} /.test(line)) {
      heading = line.trim();
      headingShown = false;
    }
    const lower = line.toLowerCase();
    if (!(lower.includes(phrase) || words.every((word) => lower.includes(word)))) continue;
    total++;
    if (out.length >= EXTRACT_MAX_LINES) continue;
    if (heading && !headingShown && heading !== line.trim()) {
      out.push(heading);
      headingShown = true;
    }
    const first = starts[index] ?? index;
    for (let at = first; at < all.length && at < first + ITEM_LINES; at++) {
      if (at !== first && starts[at] !== first) break;
      if (shown.has(at)) continue;
      shown.add(at);
      out.push((all[at] as string).trim());
    }
  }
  return { lines: out, total };
}

export class BrowserHost implements AgentHost {
  readonly #o: BrowserHostOptions;
  readonly #lines = new Map<number, string>();

  constructor(options: BrowserHostOptions) {
    this.#o = options;
  }

  get tabId(): number {
    return this.#o.tabId;
  }

  /** The snapshot line for an element ID, for step labels. */
  lineFor(id: number): string | undefined {
    return this.#lines.get(id);
  }

  #remember(text: string): void {
    for (const line of text.split('\n')) {
      const match = LINE.exec(line);
      if (match) this.#lines.set(Number(match[1]), line.trim());
    }
  }

  async #ensureAccess(): Promise<void> {
    const { tabId, browserName, control } = this.#o;
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (!tab) throw new HostError('The tab Tabnaut was working in has been closed.');
    const access = await accessFor(tab, browserName, browser.permissions);
    if (access.state === 'restricted') {
      throw new HostError(`Tabnaut can't use this page: ${access.reason} Open a regular web page.`);
    }
    if (access.state === 'no-tab') throw new HostError('There is no page open in the tab.');
    if (access.state === 'needs-permission') {
      const granted = await control.race(this.#o.requestAccess(access));
      if (!granted) {
        throw new HostError(
          `The user didn't allow Tabnaut on ${access.host}. Ask them how to continue, or finish.`,
        );
      }
    }
    await this.#o.actor.working(tabId, control.state === 'running' ? 'working' : 'paused');
  }

  async #page(): Promise<{ text: string; url: string }> {
    const read = await this.#o.reader.snapshot(this.#o.tabId);
    this.#remember(read.formatted.text);
    return { text: wrapPageContent(read.page.url, read.formatted.text), url: read.page.url };
  }

  async readPage(mode: 'elements' | 'text'): Promise<HostResult> {
    await this.#ensureAccess();
    if (mode === 'text') {
      const read = await this.#o.reader.readText(this.#o.tabId);
      const tab = await browser.tabs.get(this.#o.tabId);
      const url = tab.url ?? '';
      return { text: wrapPageContent(url, read.text), url };
    }
    const page = await this.#page();
    return { text: page.text, url: page.url };
  }

  async extract(query: string): Promise<HostResult> {
    await this.#ensureAccess();
    const read = await this.#o.reader.snapshot(this.#o.tabId, Number.POSITIVE_INFINITY, {
      maxNodes: EXTRACT_MAX_NODES,
    });
    this.#remember(read.formatted.text);
    const { lines, total } = matchingLines(read.formatted.text, query);
    const url = read.page.url;
    if (total === 0) {
      return { text: `Nothing on the page matches "${query}".`, url, changed: undefined };
    }
    const more =
      total > EXTRACT_MAX_LINES ? `\n… ${total - EXTRACT_MAX_LINES} more matches not shown` : '';
    const header = `Lines matching "${query}" (${total}):`;
    return { text: wrapPageContent(url, `${header}\n${lines.join('\n')}${more}`), url };
  }

  async act(action: AgentAction): Promise<HostResult> {
    await this.#ensureAccess();
    const outcome = await this.#o.actor.act(this.#o.tabId, action);
    // A new page may be on a site Tabnaut hasn't been allowed on yet.
    if (outcome.navigated) await this.#ensureAccess();
    const page = await this.#page();
    return {
      ok: outcome.ok,
      changed: outcome.changed,
      url: page.url,
      text: `${outcome.message}\n\n${page.text}`,
    };
  }

  async navigate(url: string): Promise<HostResult> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, text: `"${url}" isn't a valid web address.` };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, text: 'Only http and https addresses can be opened.' };
    }
    await this.#o.control.race(this.#o.actor.navigate(this.#o.tabId, parsed.href));
    await this.#ensureAccess();
    const page = await this.#page();
    return { changed: true, url: page.url, text: `Opened ${parsed.href}\n\n${page.text}` };
  }

  async back(): Promise<HostResult> {
    const moved = await this.#o.control.race(this.#o.actor.back(this.#o.tabId));
    await this.#ensureAccess();
    const page = await this.#page();
    const message = moved ? 'Went back.' : 'There is no earlier page in this tab.';
    return { ok: moved, changed: moved, url: page.url, text: `${message}\n\n${page.text}` };
  }

  async waitFor({
    text,
    gone,
    seconds,
  }: {
    text?: string;
    gone?: boolean;
    seconds?: number;
  }): Promise<HostResult> {
    const { control, reader, tabId } = this.#o;
    if (!text) {
      await control.sleep(Math.min(seconds ?? 1, 15) * 1000);
      await this.#ensureAccess();
      const page = await this.#page();
      return { url: page.url, text: `Waited ${seconds ?? 1} seconds.\n\n${page.text}` };
    }
    await this.#ensureAccess();
    const limit = Math.min((seconds ?? WAIT_LIMIT_MS / 1000) * 1000, WAIT_LIMIT_MS);
    const wanted = text.toLowerCase();
    const start = Date.now();
    let met = false;
    while (Date.now() - start < limit) {
      try {
        const read = await reader.snapshot(tabId, Number.POSITIVE_INFINITY, {
          maxNodes: EXTRACT_MAX_NODES,
        });
        const present = read.formatted.text.toLowerCase().includes(wanted);
        if (present !== Boolean(gone)) {
          met = true;
          break;
        }
      } catch {
        // The page is between loads; try again.
      }
      await control.sleep(POLL_MS);
    }
    const page = await this.#page();
    const waited = ((Date.now() - start) / 1000).toFixed(1);
    const message = met
      ? `"${text}" ${gone ? 'is gone' : 'appeared'} after ${waited}s.`
      : `Gave up after ${waited}s: "${text}" ${gone ? 'is still there' : "didn't appear"}.`;
    return { ok: met, changed: met, url: page.url, text: `${message}\n\n${page.text}` };
  }

  askUser(question: string): Promise<string> {
    return this.#o.control.race(this.#o.askUser(question));
  }

  /** Hides the working frame when the task ends. */
  async end(): Promise<void> {
    await this.#o.actor.working(this.#o.tabId, 'off');
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.#o.actor.working(this.#o.tabId, paused ? 'paused' : 'working');
  }
}
