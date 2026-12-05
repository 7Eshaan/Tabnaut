/**
 * The agent's hands in the browser: reads and acts on the task's tabs (the
 * tab it started in, plus tabs it opens), asks for site access when the task
 * reaches a new site, and returns the updated page after every action.
 */
import { type PageActor, waitForLoad } from '@/page/act-page';
import type { PageReader } from '@/page/read-page';
import { accessFor, type PageAccess, siteKey } from '@/page/site-access';
import { groupTabs } from '@/page/tab-group';
import { MAX_VISITS } from '@/perception/collect';
import {
  type ApprovalMode,
  assessAction,
  assessNavigate,
  type ConfirmRequest,
  stricter,
  type Verdict,
} from '@/safety/policy';
import { addressData, type Provenance } from '@/safety/provenance';
import type { RunControl } from './control';
import { describeStep } from './describe';
import { wrapPageContent } from './page-content';
import { TAB_LIMIT, TaskTabs, type TaskTabsState } from './task-tabs';
import type { AgentAction, AgentHost, HostResult } from './tools';

/** Waiting for text gives up after this long. */
export const WAIT_LIMIT_MS = 15_000;
const POLL_MS = 400;
/** extract reads (nearly) the whole page, not just the budgeted snapshot. */
const EXTRACT_MAX_NODES = Math.floor(MAX_VISITS / 3);
const EXTRACT_MAX_LINES = 40;

export interface BrowserHostOptions {
  /** The tab the task starts in. */
  tabId: number;
  /** A resumed task's tabs, from its checkpoint. */
  tabs?: TaskTabsState;
  browserName: 'chrome' | 'firefox';
  reader: PageReader;
  actor: PageActor;
  control: RunControl;
  /** Shows the user an "Allow on host" prompt; resolves with whether they allowed it. */
  requestAccess(access: Extract<PageAccess, { state: 'needs-permission' }>): Promise<boolean>;
  /** Shows the question in the panel and resolves with the user's answer. */
  askUser(question: string): Promise<string>;
  /** Asks the user to allow a risky step; resolves with whether they did. */
  confirm(request: ConfirmRequest): Promise<boolean>;
  /** The user's approval setting, read when each step is checked. */
  approval(): ApprovalMode;
  /** Where text came from during this task (user messages are added by the caller). */
  provenance: Provenance;
}

export class HostError extends Error {
  override name = 'HostError';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** The tool result when the user says no. */
function declined(step: string, again = false): HostResult {
  const said = again ? 'The user already said no to this' : "The user didn't allow this step";
  return {
    ok: false,
    changed: false,
    text: `${said}: ${step}. Don't try to do the same thing another way. Ask the user how to continue, or call done.`,
  };
}

/** A page title for the tab list: one line, not too long (titles come from pages). */
function titleOf(title: string | undefined): string {
  const line = (title ?? '').replace(/\s+/g, ' ').trim();
  return JSON.stringify(line.length > 80 ? `${line.slice(0, 79)}…` : line);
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
  readonly #tabs: TaskTabs;
  /** Snapshot lines by browser tab, then by element ID, for step labels. */
  readonly #lines = new Map<number, Map<number, string>>();
  /** Steps the user declined in this task, so the agent can't keep asking. */
  readonly #declined = new Set<string>();
  /** Sites the user wouldn't let Tabnaut use in this task (see siteKey). */
  readonly #refused = new Set<string>();
  #group: number | null = null;

  constructor(options: BrowserHostOptions) {
    this.#o = options;
    this.#tabs = new TaskTabs(options.tabs ?? options.tabId);
  }

  /** The browser ID of the tab the agent is working in now. */
  get tabId(): number {
    return this.#tabs.current.id;
  }

  /** Every tab this task uses (for the checkpoint). */
  get tabs(): TaskTabsState {
    return this.#tabs.state;
  }

  /** The snapshot line for an element ID in the current tab, for step labels. */
  lineFor(id: number): string | undefined {
    return this.#lines.get(this.tabId)?.get(id);
  }

  #remember(text: string): void {
    const lines = new Map<number, string>();
    for (const line of text.split('\n')) {
      const match = LINE.exec(line);
      if (match) lines.set(Number(match[1]), line.trim());
    }
    // IDs are stable across snapshots of the same page, so keep the old ones too.
    const known = this.#lines.get(this.tabId);
    if (known) for (const [id, line] of lines) known.set(id, line);
    else this.#lines.set(this.tabId, lines);
  }

  async #ensureAccess(): Promise<void> {
    const { browserName, control } = this.#o;
    const tabId = this.tabId;
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (!tab) {
      const label = this.#tabs.current.label;
      const others = this.#tabs.all.length > 1 ? ' Use list_tabs and switch_tab to continue.' : '';
      throw new HostError(`Tab ${label}, which Tabnaut was working in, has been closed.${others}`);
    }
    const access = await accessFor(tab, browserName, browser.permissions);
    if (access.state === 'restricted') {
      throw new HostError(`Tabnaut can't use this page: ${access.reason} Open a regular web page.`);
    }
    if (access.state === 'no-tab') throw new HostError('There is no page open in the tab.');
    // Also when the site is allowed: it may be another name for a site the user refused.
    if (this.#refused.has(siteKey(access.url))) {
      throw new HostError(this.#refusedText(access.host));
    }
    if (access.state === 'needs-permission') {
      const granted = await control.race(this.#o.requestAccess(access));
      if (!granted) {
        this.#refused.add(siteKey(access.url));
        throw new HostError(
          `The user didn't allow Tabnaut on ${access.host}. Ask them how to continue, or finish.`,
        );
      }
    }
    await this.#o.actor.working(tabId, control.state === 'running' ? 'working' : 'paused');
  }

  #refusedText(host: string): string {
    return `The user already said no to Tabnaut on ${host} (or another name for the same site) in this task. Don't try to reach it another way; ask them how to continue, or finish.`;
  }

  /**
   * Asks for access to a site before going there, so that a "no" leaves the
   * tab where it was. Returns a tool result when the site can't be used.
   */
  async #accessBeforeOpening(url: URL): Promise<HostResult | null> {
    if (this.#refused.has(siteKey(url.href))) {
      return { ok: false, changed: false, text: this.#refusedText(url.host) };
    }
    const access = await accessFor(
      { id: this.tabId, url: url.href },
      this.#o.browserName,
      browser.permissions,
    );
    if (access.state !== 'needs-permission') return null;
    const granted = await this.#o.control.race(this.#o.requestAccess(access));
    if (granted) return null;
    this.#refused.add(siteKey(url.href));
    return {
      ok: false,
      changed: false,
      text: `The user didn't allow Tabnaut on ${access.host}, so the tab stayed where it was. Ask them how to continue, or finish.`,
    };
  }

  /** Notes what a site showed the agent, to trace data later. */
  #saw(url: string, text: string): void {
    this.#o.provenance.addPage(originOf(url), text);
  }

  async #page(): Promise<{ text: string; url: string }> {
    const read = await this.#o.reader.snapshot(this.tabId);
    this.#remember(read.formatted.text);
    this.#saw(read.page.url, read.formatted.text);
    return { text: wrapPageContent(read.page.url, read.formatted.text), url: read.page.url };
  }

  async readPage(mode: 'elements' | 'text'): Promise<HostResult> {
    await this.#ensureAccess();
    if (mode === 'text') {
      const read = await this.#o.reader.readText(this.tabId);
      const tab = await browser.tabs.get(this.tabId);
      const url = tab.url ?? '';
      this.#saw(url, read.text);
      return { text: wrapPageContent(url, read.text), url };
    }
    const page = await this.#page();
    return { text: page.text, url: page.url };
  }

  async extract(query: string): Promise<HostResult> {
    await this.#ensureAccess();
    const read = await this.#o.reader.snapshot(this.tabId, Number.POSITIVE_INFINITY, {
      maxNodes: EXTRACT_MAX_NODES,
    });
    this.#remember(read.formatted.text);
    this.#saw(read.page.url, read.formatted.text);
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

  /**
   * Applies a verdict: goes ahead, refuses, or asks the user. Returns a tool
   * result when the step must not run, or null when it may.
   */
  async #gate(verdict: Verdict, step: string, site: string): Promise<HostResult | null> {
    if (verdict.decision === 'allow') return null;
    if (verdict.decision === 'block') {
      return { ok: false, changed: false, text: `Refused: ${verdict.reason}` };
    }
    const key = `${step}@${site}`;
    if (this.#declined.has(key)) return declined(step, true);
    const allowed = await this.#o.control.race(
      this.#o.confirm({
        step,
        site,
        kind: verdict.kind ?? 'submit',
        reason: verdict.reason,
        details: verdict.details,
      }),
    );
    if (!allowed) {
      this.#declined.add(key);
      return declined(step);
    }
    return null;
  }

  /** Whether Tabnaut may use `origin` (the frame an element is in, which may differ from the tab's). */
  async #mayUse(origin: string): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return true; // about:blank and sandboxed frames belong to their parent.
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    return browser.permissions
      .contains({ origins: [`${parsed.protocol}//${parsed.hostname}/*`] })
      .catch(() => false);
  }

  /** Checks a page action against the policy (and the user) before it runs. */
  async #check(action: AgentAction): Promise<HostResult | null> {
    const { actor } = this.#o;
    const tabId = this.tabId;
    const facts = await actor.facts(tabId, action);
    if (!facts) {
      // Without facts the step can't be checked, so it doesn't run.
      return {
        ok: false,
        changed: false,
        text: 'The page changed since it was read, or that element is gone. Read the page again.',
      };
    }
    if (!(await this.#mayUse(facts.origin))) {
      return {
        ok: false,
        changed: false,
        text: `Tabnaut isn't allowed on ${hostOf(facts.origin)}, which this part of the page comes from.`,
      };
    }
    let verdict = assessAction(action, facts, { approval: this.#o.approval() });
    if (action.type === 'type') {
      const data = this.#o.provenance.check(action.text, facts.origin, {
        personal: Boolean(facts.field?.personal),
      });
      if (data) verdict = stricter(verdict, data);
    }
    const step = describeStep(action.type, action as Record<string, unknown>, (id) =>
      this.lineFor(id),
    );
    const urlBefore = (await browser.tabs.get(tabId)).url;
    const gate = await this.#gate(verdict, step, hostOf(facts.origin));
    if (gate) return gate;
    if (verdict.decision === 'confirm' && (await browser.tabs.get(tabId)).url !== urlBefore) {
      // What the user approved is no longer on screen.
      return {
        ok: false,
        changed: false,
        text: 'The page changed while waiting for the user. Read it again.',
      };
    }
    return null;
  }

  async act(action: AgentAction): Promise<HostResult> {
    await this.#ensureAccess();
    const refused = await this.#check(action);
    if (refused) return refused;
    const outcome = await this.#o.actor.act(this.tabId, action);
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

  /**
   * Checks an address before it's opened (in this tab or a new one). Returns
   * the parsed URL, or a tool result when it must not be opened.
   */
  async #checkAddress(url: string, step: (host: string) => string): Promise<URL | HostResult> {
    let verdict = assessNavigate(url, { approval: this.#o.approval() });
    if (verdict.decision === 'block') return { ok: false, text: `Refused: ${verdict.reason}` };
    const parsed = new URL(url);
    // Data from one site carried to another in the address (a common way to leak it).
    const data = this.#o.provenance.check(addressData(parsed.href), parsed.origin);
    if (data) verdict = stricter(verdict, data);
    const gate = await this.#gate(verdict, step(parsed.host), parsed.host);
    return gate ?? parsed;
  }

  async navigate(url: string): Promise<HostResult> {
    const parsed = await this.#checkAddress(url, (host) => `Open ${host}`);
    if (!(parsed instanceof URL)) return parsed;
    const refused = await this.#accessBeforeOpening(parsed);
    if (refused) return refused;
    await this.#o.control.race(this.#o.actor.navigate(this.tabId, parsed.href));
    await this.#ensureAccess();
    const page = await this.#page();
    return { changed: true, url: page.url, text: `Opened ${parsed.href}\n\n${page.text}` };
  }

  async back(): Promise<HostResult> {
    if (this.#o.approval() === 'every') {
      const tab = await browser.tabs.get(this.tabId);
      const gate = await this.#gate(
        {
          decision: 'confirm',
          kind: 'every',
          reason: 'You asked Tabnaut to check every step.',
          details: [],
        },
        'Go back',
        hostOf(tab.url ?? ''),
      );
      if (gate) return gate;
    }
    const moved = await this.#o.control.race(this.#o.actor.back(this.tabId));
    await this.#ensureAccess();
    const page = await this.#page();
    const message = moved ? 'Went back.' : 'There is no earlier page in this tab.';
    return { ok: moved, changed: moved, url: page.url, text: `${message}\n\n${page.text}` };
  }

  /** Moves the agent to another task tab: the working frame follows, and the tab comes to the front. */
  async #moveTo(label: number): Promise<void> {
    const from = this.#tabs.current;
    if (from.label === label) return;
    await this.#o.actor.working(from.id, 'off');
    this.#tabs.select(label);
    await browser.tabs.update(this.tabId, { active: true }).catch(() => undefined);
  }

  /** Drops task tabs the user has closed. */
  async #prune(): Promise<void> {
    for (const tab of [...this.#tabs.all]) {
      const open = await browser.tabs.get(tab.id).catch(() => undefined);
      if (!open) this.#tabs.remove(tab.label);
    }
  }

  async listTabs(): Promise<HostResult> {
    await this.#prune();
    const lines: string[] = [];
    for (const tab of this.#tabs.all) {
      const info = await browser.tabs.get(tab.id).catch(() => undefined);
      if (!info) continue;
      const current = tab.label === this.#tabs.current.label ? ' (current)' : '';
      const started = tab.opened ? '' : ', where the task started';
      lines.push(
        `- Tab ${tab.label}${current}${started}: ${titleOf(info.title)} ${info.url ?? ''}`,
      );
    }
    if (lines.length === 0) return { ok: false, text: 'All of this task’s tabs have been closed.' };
    return {
      changed: false,
      text: `This task's tabs (titles come from the pages):\n${lines.join('\n')}\nThe task can open ${TAB_LIMIT - this.#tabs.opened} more.`,
    };
  }

  async openTab(url: string): Promise<HostResult> {
    await this.#prune();
    if (this.#tabs.opened >= TAB_LIMIT) {
      return {
        ok: false,
        changed: false,
        text: `This task has already opened ${TAB_LIMIT} tabs, the most it may. Close one with close_tab first.`,
      };
    }
    const parsed = await this.#checkAddress(url, (host) => `Open ${host} in a new tab`);
    if (!(parsed instanceof URL)) return parsed;
    const refused = await this.#accessBeforeOpening(parsed);
    if (refused) return refused;
    const { control } = this.#o;
    // New tabs open next to the task's first tab, in its window.
    const anchor = await browser.tabs
      .get(this.#tabs.all[0]?.id ?? this.tabId)
      .catch(() => undefined);
    const created = await control.race(
      browser.tabs.create({
        url: parsed.href,
        active: true,
        ...(anchor?.windowId !== undefined ? { windowId: anchor.windowId } : {}),
      }),
    );
    if (created.id === undefined) throw new HostError('The browser didn’t open the tab.');
    const tab = this.#tabs.add(created.id);
    await this.#o.actor.working(this.#tabs.current.id, 'off');
    this.#tabs.select(tab.label);
    await control.race(waitForLoad(tab.id));
    const opened = this.#tabs.all.filter((entry) => entry.opened).map((entry) => entry.id);
    this.#group = await groupTabs(opened, this.#group);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: true,
      url: page.url,
      text: `Opened ${parsed.href} in tab ${tab.label}, which is now the current tab.\n\n${page.text}`,
    };
  }

  async switchTab(label: number): Promise<HostResult> {
    await this.#prune();
    const tab = this.#tabs.byLabel(label);
    if (!tab) {
      const known = this.#tabs.all.map((entry) => entry.label).join(', ');
      return {
        ok: false,
        changed: false,
        text: `There is no tab ${label} in this task. Its tabs are: ${known || 'none'}.`,
      };
    }
    const moved = tab.label !== this.#tabs.current.label;
    await this.#moveTo(label);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: moved,
      url: page.url,
      text: `${moved ? 'Switched to' : 'Already in'} tab ${label}.\n\n${page.text}`,
    };
  }

  async closeTab(label: number): Promise<HostResult> {
    await this.#prune();
    const tab = this.#tabs.byLabel(label);
    if (!tab) return { ok: false, changed: false, text: `There is no tab ${label} in this task.` };
    if (!tab.opened) {
      return {
        ok: false,
        changed: false,
        text: `Tab ${label} is the user's own tab, where the task started. Tabnaut only closes tabs it opened.`,
      };
    }
    const wasCurrent = tab.label === this.#tabs.current.label;
    await this.#o.actor.working(tab.id, 'off');
    this.#tabs.remove(label);
    await browser.tabs.remove(tab.id).catch(() => undefined);
    this.#lines.delete(tab.id);
    if (!wasCurrent) return { changed: false, text: `Closed tab ${label}.` };
    const next = this.#tabs.current;
    await browser.tabs.update(next.id, { active: true }).catch(() => undefined);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: true,
      url: page.url,
      text: `Closed tab ${label}. Now in tab ${next.label}.\n\n${page.text}`,
    };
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
    const { control, reader } = this.#o;
    const tabId = this.tabId;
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

  async askUser(question: string): Promise<string> {
    const answer = await this.#o.control.race(this.#o.askUser(question));
    // The user's own words may go anywhere.
    this.#o.provenance.addUser(answer);
    return answer;
  }

  /** Hides the working frame on every tab when the task ends. */
  async end(): Promise<void> {
    await Promise.all(this.#tabs.all.map((tab) => this.#o.actor.working(tab.id, 'off')));
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.#o.actor.working(this.tabId, paused ? 'paused' : 'working');
  }
}
