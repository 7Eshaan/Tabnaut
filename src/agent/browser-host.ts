/**
 * The agent's hands in the browser: reads and acts on the task's tabs (the
 * tab it started in, plus tabs it opens), asks for site access when the task
 * reaches a new site, and returns the updated page after every action.
 */
import { type ActOutcome, dialogText, type PageActor, waitForLoad } from '@/page/act-page';
import type { PageReader } from '@/page/read-page';
import { MAX_SCREENSHOT_EDGE } from '@/page/screenshot';
import { accessFor, hasAllSitesAccess, type PageAccess, siteKey } from '@/page/site-access';
import {
  type PageSiteTools,
  type PageToolForm,
  RUN_TIMEOUT_MS,
  type SiteTools,
} from '@/page/site-tools';
import { groupTabs } from '@/page/tab-group';
import { MAX_VISITS } from '@/perception/collect';
import { parseKeyChord } from '@/perception/keys';
import type { ActionFacts, SnapshotOptions, UploadFile } from '@/perception/types';
import { confirmView } from '@/safety/confirm-view';
import { factsDigest } from '@/safety/digest';
import {
  type ApprovalMode,
  assessAction,
  assessDialog,
  assessNavigate,
  assessSiteTool,
  type ConfirmRequest,
  stricter,
  type Verdict,
} from '@/safety/policy';
import { addressData, type Provenance } from '@/safety/provenance';
import {
  allows,
  outsidePage,
  refuseAction,
  refuseAddress,
  refuseBack,
  type SiteSet,
  siteOf,
} from '@/safety/task-sites';
import {
  argumentLines,
  argumentText,
  checkArguments,
  formatSiteTools,
  resultText,
  type SiteTool,
  secretArguments,
} from '@/webmcp/site-tools';
import type { RunControl } from './control';
import { describeStep, fullTarget } from './describe';
import { wrapPageContent } from './page-content';
import { TAB_LIMIT, TaskTabs, type TaskTabsState } from './task-tabs';
import type { AgentAction, AgentHost, ClickOptions, HostResult } from './tools';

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
  /** Finds and runs the page's WebMCP tools. Without it, pages offer none. */
  siteTools?: SiteTools;
  control: RunControl;
  /** Shows the user an "Allow on host" prompt; resolves with whether they allowed it. */
  requestAccess(access: Extract<PageAccess, { state: 'needs-permission' }>): Promise<boolean>;
  /** Shows the question in the panel and resolves with the user's answer. */
  askUser(question: string): Promise<string>;
  /** Asks the user to allow a risky step; resolves with whether they did. */
  confirm(request: ConfirmRequest): Promise<boolean>;
  /**
   * Asks the user to choose files to upload for a step; resolves with them,
   * or null when they choose none. Without it, the agent can't upload.
   */
  chooseFile?(request: { step: string; site: string }): Promise<UploadFile[] | null>;
  /** The user's approval setting, read when each step is checked. */
  approval(): ApprovalMode;
  /**
   * The sites this task may use, read at each check (the user can add sites
   * while it runs). Without it, any site the user allows.
   */
  sites?(): SiteSet;
  /** Where text came from during this task (user messages are added by the caller). */
  provenance: Provenance;
}

export class HostError extends Error {
  override name = 'HostError';
}

/** Every tab the task used is closed: there's nowhere left to work, so the task ends. */
export class NoTabsError extends HostError {
  override name = 'NoTabsError';
  readonly endsRun = true;
  constructor() {
    super('All of the task’s tabs were closed, so it can’t go on.');
  }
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
  /** The lines of each tab's latest snapshot, in order (to find elements again by name). */
  readonly #latest = new Map<number, string[]>();
  /** Steps the user declined in this task, so the agent can't keep asking. */
  readonly #declined = new Set<string>();
  /** Sites the user wouldn't let Tabnaut use in this task (see siteKey). */
  readonly #refused = new Set<string>();
  /** Sites the task has worked on (see `siteOf`), saved with a workflow. */
  readonly #visited = new Set<string>();
  #group: number | null = null;
  /** Said once, in the next tab tool's result: the current tab was closed and the task moved. */
  #notice = '';
  /** By tab: the image pixels per page pixel of its latest screenshot (for click_at). */
  readonly #shotScale = new Map<number, number>();
  /** By tab: elements found at a point of a screenshot, as page lines (for step labels). */
  readonly #pointLines = new Map<number, Map<number, string>>();
  /** Tabs where the user allowed the step that opened the page's dialog: answering it isn't asked again. */
  readonly #dialogAllowed = new Set<number>();

  constructor(options: BrowserHostOptions) {
    this.#o = options;
    this.#tabs = new TaskTabs(options.tabs ?? options.tabId);
  }

  /** The browser ID of the tab the agent is working in now. */
  get tabId(): number {
    const current = this.#tabs.current;
    if (!current) throw new NoTabsError();
    return current.id;
  }

  /** Every tab this task uses (for the checkpoint). */
  get tabs(): TaskTabsState {
    return this.#tabs.state;
  }

  /** The sites the task has worked on, in the order it reached them. */
  get visitedSites(): string[] {
    return [...this.#visited];
  }

  #sites(): SiteSet {
    return this.#o.sites?.() ?? 'any';
  }

  /** Which frames a page read keeps: all of them, or those on the task's sites. */
  #keepFrame(): ((url: string) => boolean) | undefined {
    const sites = this.#sites();
    return sites === 'any' ? undefined : (url) => allows(sites, url);
  }

  /** The address of the tab the task is working in now. */
  async currentUrl(): Promise<string> {
    return (await browser.tabs.get(this.tabId).catch(() => undefined))?.url ?? '';
  }

  /** The snapshot line for an element ID in the current tab, for step labels. */
  lineFor(id: number): string | undefined {
    const tab = this.#tabs.current;
    if (!tab) return undefined;
    return this.#lines.get(tab.id)?.get(id) ?? this.#pointLines.get(tab.id)?.get(id);
  }

  /**
   * An element as a workflow saves it: its role and name, and which of the
   * elements with that role and name it is (0 for the first).
   */
  targetOf(id: number): { name: string; nth: number } | undefined {
    const lines = this.#latest.get(this.#tabs.current?.id ?? -1) ?? [];
    const index = lines.findIndex((line) => LINE.exec(line)?.[1] === String(id));
    const name = fullTarget(index >= 0 ? lines[index] : this.lineFor(id));
    if (!name) return undefined;
    const nth =
      index < 0 ? 0 : lines.slice(0, index).filter((line) => fullTarget(line) === name).length;
    return { name, nth };
  }

  /** The ID of a saved element in the current tab's latest snapshot, if it's there. */
  findTarget(target: { name: string; nth: number }): number | undefined {
    const matches = (this.#latest.get(this.#tabs.current?.id ?? -1) ?? []).filter(
      (line) => fullTarget(line) === target.name,
    );
    const line = matches[target.nth] ?? (matches.length === 1 ? matches[0] : undefined);
    const id = line ? LINE.exec(line)?.[1] : undefined;
    return id === undefined ? undefined : Number(id);
  }

  #remember(text: string): void {
    const lines = new Map<number, string>();
    const ordered: string[] = [];
    for (const line of text.split('\n')) {
      const match = LINE.exec(line);
      if (match) {
        lines.set(Number(match[1]), line.trim());
        ordered.push(line.trim());
      }
    }
    this.#latest.set(this.tabId, ordered);
    // IDs are stable across snapshots of the same page, so keep the old ones too.
    const known = this.#lines.get(this.tabId);
    if (known) for (const [id, line] of lines) known.set(id, line);
    else this.#lines.set(this.tabId, lines);
  }

  async #ensureAccess(): Promise<void> {
    const { browserName, control } = this.#o;
    const tabId = this.tabId;
    // A dialog freezes the page: nothing can read it or act on it until it's answered.
    const dialog = this.#o.actor.dialog(tabId);
    if (dialog) {
      throw new HostError(`${dialogText(dialog)} Answer it before anything else.`);
    }
    const tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (!tab) {
      const label = this.#tabs.current?.label;
      const others = this.#tabs.all.length > 1 ? ' Use list_tabs and switch_tab to continue.' : '';
      throw new HostError(`Tab ${label}, which Tabnaut was working in, has been closed.${others}`);
    }
    const access = await accessFor(tab, browserName, browser.permissions);
    if (access.state === 'restricted') {
      throw new HostError(`Tabnaut can't use this page: ${access.reason} Open a regular web page.`);
    }
    if (access.state === 'no-tab') throw new HostError('There is no page open in the tab.');
    // A redirect, or a link the page followed by itself, can land outside the task's sites.
    const outside = outsidePage(access.url, this.#sites());
    if (outside) throw new HostError(outside);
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
    const site = siteOf(access.url);
    if (site) this.#visited.add(site);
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

  /**
   * The page's WebMCP tools; none when there's no way to look, or the page
   * won't say. See `SiteTools.list` for `top` and `fresh`.
   */
  async #siteTools(options?: Parameters<SiteTools['list']>[1]): Promise<PageSiteTools> {
    const { siteTools } = this.#o;
    if (!siteTools) return { tools: [], forms: new Map() };
    return siteTools.list(this.tabId, options);
  }

  /**
   * Reads the page for a tool result. Script tools are listed again unless
   * `fresh` is false (after an action that didn't move the page on), when the
   * listing for the same document is used again.
   */
  async #page(before = '', { fresh = true } = {}): Promise<{ text: string; url: string }> {
    const read = await this.#o.reader.snapshot(
      this.tabId,
      undefined,
      await this.#readOptions(),
      this.#keepFrame(),
    );
    this.#remember(read.formatted.text);
    const tools = formatSiteTools((await this.#siteTools({ top: read.top, fresh })).tools);
    const text = [before, read.formatted.text, tools].filter(Boolean).join('\n\n');
    this.#saw(read.page.url, text);
    return { text: wrapPageContent(read.page.url, text), url: read.page.url };
  }

  /** With full control, where the page has click handlers, so the reader lists those elements too. */
  async #readOptions(extra: SnapshotOptions = {}): Promise<SnapshotOptions> {
    const clickable = await this.#o.actor.clickable(this.tabId).catch(() => []);
    return clickable.length > 0 ? { ...extra, clickable } : extra;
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
    const read = await this.#o.reader.snapshot(
      this.tabId,
      Number.POSITIVE_INFINITY,
      await this.#readOptions({ maxNodes: EXTRACT_MAX_NODES }),
      this.#keepFrame(),
    );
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
  async #gate(
    verdict: Verdict,
    step: string,
    site: string,
    hold?: (tone: 'routine' | 'danger') => Promise<() => Promise<void>>,
  ): Promise<HostResult | null> {
    if (verdict.decision === 'allow') return null;
    if (verdict.decision === 'block') {
      return { ok: false, changed: false, text: `Refused: ${verdict.reason}` };
    }
    const key = `${step}@${site}`;
    if (this.#declined.has(key)) return declined(step, true);
    const request: ConfirmRequest = {
      step,
      site,
      kind: verdict.kind ?? 'submit',
      reason: verdict.reason,
      details: verdict.details,
    };
    // The element stays outlined on the page until the user decides.
    const release = hold
      ? await hold(confirmView(request).tier === 'consequential' ? 'danger' : 'routine')
      : null;
    let allowed: boolean;
    try {
      allowed = await this.#o.control.race(this.#o.confirm(request));
    } finally {
      await release?.();
    }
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

  /**
   * Checks a page action against the policy (and the user) before it runs.
   * Returns why it mustn't run, or the fingerprint of the facts it was allowed
   * on, which the page checks again just before acting.
   */
  async #check(
    action: AgentAction,
  ): Promise<{ refused: HostResult } | { expect: string; asked: boolean; site: string }> {
    const { actor } = this.#o;
    const tabId = this.tabId;
    const facts = await actor.facts(tabId, action);
    if (!facts) {
      // Without facts the step can't be checked, so it doesn't run.
      return {
        refused: {
          ok: false,
          changed: false,
          text:
            this.#elsewhere(action) ??
            'The page changed since it was read, or that element is gone. Read the page again.',
        },
      };
    }
    if (!(await this.#mayUse(facts.origin))) {
      return {
        refused: {
          ok: false,
          changed: false,
          text: `Tabnaut isn't allowed on ${hostOf(facts.origin)}, which this part of the page comes from.`,
        },
      };
    }
    // A frame, form or link outside the task's sites: refused before anything is asked.
    const outside = refuseAction(facts, this.#sites());
    if (outside) return { refused: { ok: false, changed: false, text: outside } };
    let verdict = assessAction(action, facts, { approval: this.#o.approval() });
    const data = this.#dataCheck(action, facts);
    if (data) verdict = stricter(verdict, data);
    const step = describeStep(action.type, action as Record<string, unknown>, (id) =>
      this.lineFor(id),
    );
    const urlBefore = (await browser.tabs.get(tabId)).url;
    const gate = await this.#gate(verdict, step, hostOf(facts.origin), (tone) =>
      this.#o.actor.hold(tabId, action, tone),
    );
    if (gate) return { refused: gate };
    if (verdict.decision === 'confirm' && (await browser.tabs.get(tabId)).url !== urlBefore) {
      // What the user approved is no longer on screen.
      return {
        refused: {
          ok: false,
          changed: false,
          text: 'The page changed while waiting for the user. Read it again.',
        },
      };
    }
    return {
      expect: factsDigest(facts),
      asked: verdict.decision === 'confirm',
      site: hostOf(facts.origin),
    };
  }

  /** Why an element ID doesn't work here, when it belongs to another of the task's tabs. */
  #elsewhere(action: AgentAction): string | null {
    if (action.id === undefined || this.#o.reader.resolve(this.tabId, action.id)) return null;
    const owner = this.#o.reader.ownerOf(action.id);
    const tab = owner === undefined ? undefined : this.#tabs.byId(owner);
    if (!tab) return null;
    const here = this.#tabs.current?.label;
    return `Element [${action.id}] is in tab ${tab.label}, not in this tab (tab ${here}). Use an ID from this tab's latest page content, or switch_tab to tab ${tab.label} first.`;
  }

  /**
   * Whether text the step puts into a field came from another site. Both the
   * text typed and the field's whole value afterwards are checked, so data
   * can't slip through in pieces too short to recognise one at a time.
   */
  #dataCheck(action: AgentAction, facts: ActionFacts): Verdict | null {
    const typed =
      action.type === 'type'
        ? action.text
        : facts.pressed === 'text' && action.type === 'press_key'
          ? (parseKeyChord(action.key)?.key.text ?? '')
          : null;
    if (typed === null) return null;
    const { provenance } = this.#o;
    const options = { personal: Boolean(facts.field?.personal) };
    const after = facts.field?.after;
    return (
      provenance.check(typed, facts.origin, options) ??
      (after !== undefined && after !== typed
        ? provenance.check(after, facts.origin, options)
        : null)
    );
  }

  async act(action: AgentAction): Promise<HostResult> {
    await this.#ensureAccess();
    const checked = await this.#check(action);
    if ('refused' in checked) return checked.refused;
    return this.#run(action, checked);
  }

  /** Runs a checked action and returns what it did, with the page after it. */
  async #run(
    action: AgentAction,
    checked: { expect: string; asked: boolean },
  ): Promise<HostResult> {
    const tabId = this.tabId;
    const outcome = await this.#o.actor.act(tabId, action, checked.expect);
    // What a dialog said is page content, like anything else the page shows.
    for (const gone of outcome.closedDialogs ?? []) this.#saw(gone.url, gone.message);
    const dialog = this.#o.actor.dialog(tabId);
    if (dialog) {
      // The page can't be read until the dialog is answered. If the user just
      // allowed this step, answering the dialog it opened isn't asked again.
      if (checked.asked) this.#dialogAllowed.add(tabId);
      else this.#dialogAllowed.delete(tabId);
      this.#saw(dialog.url, dialog.message);
      return { ok: true, changed: true, moved: true, text: outcome.message };
    }
    // A new page may be on a site Tabnaut hasn't been allowed on yet.
    if (outcome.navigated) await this.#ensureAccess();
    const page = await this.#page('', { fresh: outcome.navigated || outcome.moved === true });
    return {
      ok: outcome.ok,
      changed: outcome.changed,
      ...(outcome.navigated || outcome.moved ? { moved: true } : {}),
      url: page.url,
      text: `${outcome.message}\n\n${page.text}`,
    };
  }

  /** Clicks what is at a point of the latest screenshot, checked like any click. */
  async clickAt(x: number, y: number, options: ClickOptions = {}): Promise<HostResult> {
    await this.#ensureAccess();
    const tabId = this.tabId;
    const scale = this.#shotScale.get(tabId);
    if (scale === undefined) {
      return {
        ok: false,
        changed: false,
        text: 'Take a screenshot first: click_at uses a point in the latest screenshot.',
      };
    }
    const point = { x: Math.round(x / scale), y: Math.round(y / scale) };
    const hit = await this.#o.actor.elementAt(tabId, point);
    if (!hit.found) {
      return {
        ok: false,
        changed: false,
        text:
          hit.reason === 'frame'
            ? 'That point is in a frame from another site. Use read_page and the IDs of what is in it.'
            : 'There is nothing at that point of the page.',
      };
    }
    let lines = this.#pointLines.get(tabId);
    if (!lines) {
      lines = new Map();
      this.#pointLines.set(tabId, lines);
    }
    lines.set(hit.id, `[${hit.id}] ${hit.target}`);
    return this.act({
      type: 'click',
      id: hit.id,
      at: point,
      ...(options.button ? { button: options.button } : {}),
      ...(options.double ? { double: true } : {}),
    });
  }

  /**
   * A screenshot of the visible part of the tab, for models that can see.
   * The page is read too, so what the screenshot shows is noted for the data
   * checks like any page content, and the model has the IDs to go with it.
   */
  async screenshot(): Promise<HostResult> {
    await this.#ensureAccess();
    const tabId = this.tabId;
    if (this.#o.browserName === 'firefox' && !(await hasAllSitesAccess())) {
      return {
        ok: false,
        changed: false,
        text: 'Screenshots in Firefox need Tabnaut to have access to all sites (in its settings). Use read_page instead.',
      };
    }
    const shot = await this.#o.actor.screenshot(tabId, MAX_SCREENSHOT_EDGE);
    this.#shotScale.set(tabId, shot.scale);
    const page = await this.#page();
    return {
      url: page.url,
      image: { data: shot.data, mediaType: shot.mediaType },
      text: `Screenshot of the tab, ${shot.width}×${shot.height} pixels: it follows as an image. It is page content, like the text below. To click something it shows that has no ID below, use click_at with a point in the image.\n\n${page.text}`,
    };
  }

  /** Answers the dialog the page opened (OK or Cancel), checked like a step. */
  async answerDialog(accept: boolean, text?: string): Promise<HostResult> {
    const { actor, provenance } = this.#o;
    const tabId = this.tabId;
    const dialog = actor.dialog(tabId);
    if (!dialog) {
      // The user may have answered it on the page already.
      const closed = await actor.dialogClosed(tabId);
      if (!closed) {
        return { ok: false, changed: false, text: 'There is no dialog open on the page.' };
      }
      this.#dialogAllowed.delete(tabId);
      return this.#afterDialog(closed);
    }
    const allowed = this.#dialogAllowed.has(tabId);
    let verdict = assessDialog(dialog, accept, { approval: this.#o.approval() }, allowed);
    if (accept && dialog.type === 'prompt' && text) {
      const data = provenance.check(text, originOf(dialog.url), { personal: false });
      if (data) verdict = stricter(verdict, data);
    }
    const step = describeStep('answer_dialog', { accept }, () => undefined);
    const gate = await this.#gate(verdict, step, hostOf(dialog.url));
    if (gate) return gate;
    this.#dialogAllowed.delete(tabId);
    return this.#afterDialog(await actor.answerDialog(tabId, accept, text));
  }

  /** What answering a dialog led to, with the page after it. */
  async #afterDialog(outcome: ActOutcome): Promise<HostResult> {
    for (const gone of outcome.closedDialogs ?? []) this.#saw(gone.url, gone.message);
    if (this.#o.actor.dialog(this.tabId)) {
      return { ok: true, changed: true, moved: true, text: outcome.message };
    }
    if (outcome.navigated) await this.#ensureAccess();
    const page = await this.#page();
    return {
      ok: outcome.ok,
      changed: true,
      moved: true,
      url: page.url,
      text: `${outcome.message}\n\n${page.text}`,
    };
  }

  /** Uploads files the user chooses to a file input (or drop zone), checked like a step. */
  async uploadFile(id: number): Promise<HostResult> {
    await this.#ensureAccess();
    const { chooseFile, control } = this.#o;
    if (!chooseFile) {
      return { ok: false, changed: false, text: 'Uploading files isn’t available here.' };
    }
    const action: AgentAction = { type: 'upload', id };
    const checked = await this.#check(action);
    if ('refused' in checked) return checked.refused;
    const step = describeStep('upload', action as Record<string, unknown>, (line) =>
      this.lineFor(line),
    );
    const files = await control.race(chooseFile({ step, site: checked.site }));
    if (!files?.length) {
      return {
        ok: false,
        changed: false,
        text: "The user didn't choose a file. Ask them how to continue, or call done.",
      };
    }
    return this.#run({ ...action, files }, checked);
  }

  /**
   * Uses one of the page's WebMCP tools. A form declared as a tool is filled in
   * with the normal checked actions (and its submission confirmed like any
   * other); a script tool runs in the page after the site-tool check. Either
   * way, secrets are refused and data from other sites needs the user's OK.
   */
  async useSiteTool(name: string, input: string): Promise<HostResult> {
    await this.#ensureAccess();
    let args: unknown;
    try {
      args = input.trim() === '' ? {} : JSON.parse(input);
    } catch {
      return {
        ok: false,
        changed: false,
        text: 'The arguments must be a JSON object, e.g. {"query": "tents"}.',
      };
    }
    const { tools, forms } = await this.#siteTools();
    const tool = tools.find((entry) => entry.name === name);
    if (tool?.ambiguous) {
      return {
        ok: false,
        changed: false,
        text: `Refused: more than one part of this page offers a site tool called "${name}", so Tabnaut can't tell which would run. Use the page's controls instead.`,
      };
    }
    if (!tool) {
      const offered = tools.map((entry) => entry.name).join(', ');
      return {
        ok: false,
        changed: false,
        text: offered
          ? `This page has no site tool called "${name}". It offers: ${offered}.`
          : `This page offers no site tools, so there is no "${name}". Use the page's controls instead.`,
      };
    }
    const problem = checkArguments(tool, args);
    if (problem) return { ok: false, changed: false, text: problem };
    const values = args as Record<string, unknown>;
    const secrets = secretArguments(tool, values);
    if (secrets.length) {
      return {
        ok: false,
        changed: false,
        text: `Refused: Tabnaut never passes on passwords, payment details or one-time codes (${secrets.join(', ')}). Ask the user to enter them on the page themselves.`,
      };
    }
    const form = forms.get(name);
    if (tool.kind === 'declarative' && form) return this.#fillToolForm(form, values);
    return this.#runScriptTool(tool, values, input);
  }

  async #runScriptTool(
    tool: SiteTool,
    args: Record<string, unknown>,
    input: string,
  ): Promise<HostResult> {
    const { control, provenance, siteTools } = this.#o;
    const tabId = this.tabId;
    const url = (await browser.tabs.get(tabId)).url ?? '';
    let verdict = assessSiteTool(tool, argumentLines(args), { approval: this.#o.approval() });
    const data = provenance.check(argumentText(args), originOf(url));
    if (data) verdict = stricter(verdict, data);
    const step = describeStep(
      'use_site_tool',
      { name: tool.name, arguments: input },
      () => undefined,
    );
    const gate = await this.#gate(verdict, step, hostOf(url));
    if (gate) return gate;
    if (verdict.decision === 'confirm' && (await browser.tabs.get(tabId)).url !== url) {
      return {
        ok: false,
        changed: false,
        text: 'The page changed while waiting for the user. Read it again.',
      };
    }
    if (!siteTools) throw new HostError('Site tools aren’t available here.');
    const outcome = await control.race(siteTools.run(tabId, tool.name, args, control.signal));
    if (outcome.ok && outcome.navigated) await control.race(waitForLoad(tabId));
    await this.#ensureAccess();
    if (!outcome.ok) {
      const why = {
        missing: 'the page no longer offers it',
        unsupported: 'the page offers it in a way Tabnaut can’t call',
        threw: 'it failed',
        timeout: `it didn’t answer within ${RUN_TIMEOUT_MS / 1000} seconds`,
        ambiguous: 'more than one part of the page offers a tool with that name',
        stopped: 'it was cancelled',
      }[outcome.reason];
      const page = await this.#page(
        outcome.message ? `The site's error message: ${JSON.stringify(outcome.message)}` : '',
      );
      return {
        ok: false,
        changed: false,
        url: page.url,
        text: `Couldn't use the site tool "${tool.name}": ${why}.\n\n${page.text}`,
      };
    }
    const from = tool.untrustedResult
      ? 'from the site, which says it includes text written by others'
      : 'from the site';
    const page = await this.#page(
      `Result of the site tool "${tool.name}" (${from}):\n${resultText(outcome.result)}`,
    );
    const moved = outcome.navigated ? ' The tab loaded a new page.' : '';
    return {
      changed: true,
      // A site's script may have changed anything on the page.
      moved: true,
      url: page.url,
      text: `Used the site tool "${tool.name}".${moved}\n\n${page.text}`,
    };
  }

  /** Fills in a form declared as a tool, one checked action per field, then submits it if the site asks. */
  async #fillToolForm(form: PageToolForm, args: Record<string, unknown>): Promise<HostResult> {
    const { actor } = this.#o;
    const name = form.tool.name;
    // Read first, so the step labels can name the fields.
    await this.#page();
    const steps: AgentAction[] = [];
    for (const [key, value] of Object.entries(args)) {
      const control = form.controls[key];
      if (!control) continue;
      const text = String(value);
      if (control.kind === 'text') {
        steps.push({ type: 'type', id: control.id, text, clear: true });
      } else if (control.kind === 'select') {
        steps.push({ type: 'select', id: control.id, option: text });
      } else if (control.kind === 'checkbox') {
        if ((value === true || value === 'true') !== control.checked) {
          steps.push({ type: 'click', id: control.id });
        }
      } else {
        const choice = control.choices.find(
          (entry) => entry.label === text || entry.value === text,
        );
        if (choice) steps.push({ type: 'click', id: choice.id });
      }
    }
    if (form.tool.autoSubmit) {
      if (form.submitId !== null) steps.push({ type: 'click', id: form.submitId });
      else if (form.lastTextId !== null) {
        steps.push({ type: 'press_key', id: form.lastTextId, key: 'Enter' });
      }
    }
    let navigated = false;
    for (const action of steps) {
      const checked = await this.#check(action);
      if ('refused' in checked) {
        const { refused } = checked;
        const page = await this.#page();
        return {
          ...refused,
          url: page.url,
          text: `${refused.text} (Filling in the form for "${name}" stopped there.)\n\n${page.text}`,
        };
      }
      const outcome = await actor.act(this.tabId, action, checked.expect);
      if (outcome.navigated) {
        navigated = true;
        await this.#ensureAccess();
      }
      if (!outcome.ok) {
        const page = await this.#page();
        return {
          ok: false,
          changed: true,
          url: page.url,
          text: `Couldn't fill in the form for "${name}": ${outcome.message}\n\n${page.text}`,
        };
      }
    }
    const page = await this.#page();
    const what = form.tool.autoSubmit
      ? `Filled in and submitted the form for "${name}".${navigated ? ' The tab loaded a new page.' : ''}`
      : `Filled in the form for "${name}". The site wants the user to submit it themselves: tell them it's ready.`;
    return { changed: true, moved: true, url: page.url, text: `${what}\n\n${page.text}` };
  }

  /**
   * Checks an address before it's opened (in this tab or a new one). Returns
   * the parsed URL, or a tool result when it must not be opened.
   */
  async #checkAddress(url: string, step: (host: string) => string): Promise<URL | HostResult> {
    let verdict = assessNavigate(url, { approval: this.#o.approval() });
    if (verdict.decision === 'block') return { ok: false, text: `Refused: ${verdict.reason}` };
    const parsed = new URL(url);
    // Outside the task's sites: refused before anything is asked.
    const outside = refuseAddress(parsed.href, this.#sites());
    if (outside) return { ok: false, changed: false, text: outside };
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
    return {
      changed: true,
      moved: true,
      url: page.url,
      text: `Opened ${parsed.href}\n\n${page.text}`,
    };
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
    // The page before may be on a site outside the task's: go forward again, unread.
    const landed = (await browser.tabs.get(this.tabId).catch(() => undefined))?.url ?? '';
    const outside = moved ? refuseBack(landed, this.#sites()) : null;
    if (outside) {
      await this.#o.control.race(this.#o.actor.forward(this.tabId));
      return { ok: false, changed: false, text: outside };
    }
    await this.#ensureAccess();
    const page = await this.#page();
    const message = moved ? 'Went back.' : 'There is no earlier page in this tab.';
    return {
      ok: moved,
      changed: moved,
      moved,
      url: page.url,
      text: `${message}\n\n${page.text}`,
    };
  }

  /** Moves the agent to another task tab: the working frame follows, and the tab comes to the front. */
  async #moveTo(label: number): Promise<void> {
    const from = this.#tabs.current;
    if (from?.label === label) return;
    if (from) await this.#o.actor.working(from.id, 'off');
    this.#tabs.select(label);
    await browser.tabs.update(this.tabId, { active: true }).catch(() => undefined);
  }

  /**
   * Drops task tabs the user has closed. If the current one went, the task
   * moves to another tab, and the next tab tool's result says so.
   */
  async #prune(): Promise<void> {
    const before = this.#tabs.current?.label;
    for (const tab of [...this.#tabs.all]) {
      const open = await browser.tabs.get(tab.id).catch(() => undefined);
      if (!open) {
        this.#tabs.remove(tab.label);
        this.#lines.delete(tab.id);
        this.#latest.delete(tab.id);
      }
    }
    const after = this.#tabs.current?.label;
    if (before !== undefined && after !== undefined && after !== before) {
      this.#notice = `Tab ${before}, which Tabnaut was working in, was closed. The task is now in tab ${after}.`;
    }
  }

  /** Adds the notice about a closed tab, once. */
  #withNotice(result: HostResult): HostResult {
    const notice = this.#notice;
    if (!notice) return result;
    this.#notice = '';
    return { ...result, moved: true, text: `${notice}\n${result.text}` };
  }

  async listTabs(): Promise<HostResult> {
    return this.#withNotice(await this.#listTabs());
  }

  async #listTabs(): Promise<HostResult> {
    await this.#prune();
    const lines: string[] = [];
    for (const tab of this.#tabs.all) {
      const info = await browser.tabs.get(tab.id).catch(() => undefined);
      if (!info) continue;
      const current = tab.label === this.#tabs.current?.label ? ' (current)' : '';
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
    return this.#withNotice(await this.#openTab(url));
  }

  async #openTab(url: string): Promise<HostResult> {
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
    const from = this.#tabs.current;
    if (from) await this.#o.actor.working(from.id, 'off');
    this.#tabs.select(tab.label);
    await control.race(waitForLoad(tab.id));
    const opened = this.#tabs.all.filter((entry) => entry.opened).map((entry) => entry.id);
    this.#group = await groupTabs(opened, this.#group);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: true,
      moved: true,
      url: page.url,
      text: `Opened ${parsed.href} in tab ${tab.label}, which is now the current tab.\n\n${page.text}`,
    };
  }

  async switchTab(label: number): Promise<HostResult> {
    return this.#withNotice(await this.#switchTab(label));
  }

  async #switchTab(label: number): Promise<HostResult> {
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
    const moved = tab.label !== this.#tabs.current?.label;
    await this.#moveTo(label);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: moved,
      moved,
      url: page.url,
      text: `${moved ? 'Switched to' : 'Already in'} tab ${label}.\n\n${page.text}`,
    };
  }

  async closeTab(label: number): Promise<HostResult> {
    return this.#withNotice(await this.#closeTab(label));
  }

  async #closeTab(label: number): Promise<HostResult> {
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
    const wasCurrent = tab.label === this.#tabs.current?.label;
    await this.#o.actor.working(tab.id, 'off');
    this.#tabs.remove(label);
    await browser.tabs.remove(tab.id).catch(() => undefined);
    this.#lines.delete(tab.id);
    this.#latest.delete(tab.id);
    if (!wasCurrent) return { changed: false, text: `Closed tab ${label}.` };
    const next = this.#tabs.current;
    if (!next) throw new NoTabsError();
    await browser.tabs.update(next.id, { active: true }).catch(() => undefined);
    await this.#ensureAccess();
    const page = await this.#page();
    return {
      changed: true,
      moved: true,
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
        const read = await reader.snapshot(
          tabId,
          Number.POSITIVE_INFINITY,
          { maxNodes: EXTRACT_MAX_NODES },
          this.#keepFrame(),
        );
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
    const { actor } = this.#o;
    // A page frozen by a dialog can't be reached; the user answers it.
    const reachable = this.#tabs.all.filter((tab) => !actor.dialog(tab.id));
    await Promise.all(reachable.map((tab) => actor.working(tab.id, 'off')));
  }

  async setPaused(paused: boolean): Promise<void> {
    const tab = this.#tabs.current;
    if (tab) await this.#o.actor.working(tab.id, paused ? 'paused' : 'working');
  }
}
