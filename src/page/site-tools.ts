/**
 * Finds and runs a page's WebMCP tools. Tools registered in script live in the
 * page's own JavaScript world, so they're listed and run there
 * (`scripting.executeScript` with `world: 'MAIN'`), with the standard API
 * (`document.modelContext.getTools()` and `executeTool()`), whether the
 * browser provides it or the page loads a polyfill. Forms declared as tools
 * are read by Tabnaut's own content script instead (with the page snapshot),
 * and filled through the same checked actions as any other form.
 *
 * Chrome's API has changed under us, so both page functions cope with every
 * version from 148: `navigator.modelContext` before 152, input as a JSON string
 * before 155, and from 160 tools that are interface objects, which
 * `JSON.stringify` turns into `{}` (so fields are read one by one).
 */
import type { FormControl, ToolForm } from '@/perception/webmcp';
import {
  declarativeTool,
  imperativeTool,
  mergeSiteTools,
  type SiteTool,
} from '@/webmcp/site-tools';
import type { PageRead, PageReader } from './read-page';

/** A tool form with page-wide element IDs. */
export interface PageToolForm {
  tool: SiteTool;
  controls: Record<string, FormControl>;
  submitId: number | null;
  lastTextId: number | null;
}

export interface PageSiteTools {
  tools: SiteTool[];
  forms: Map<string, PageToolForm>;
}

export type SiteToolRun =
  | { ok: true; result: string | null; navigated?: boolean }
  | {
      ok: false;
      reason: 'missing' | 'unsupported' | 'threw' | 'timeout' | 'ambiguous' | 'stopped';
      message?: string;
    };

/** Listing a page's script tools gives up after this long (the page may never answer). */
export const LIST_TIMEOUT_MS = 2000;
/** Running one gives up after this long. */
export const RUN_TIMEOUT_MS = 30_000;

const NONE: PageSiteTools = { tools: [], forms: new Map() };

function timeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface InPageTool {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: {
    readOnlyHint?: unknown;
    consequentialHint?: unknown;
    untrustedContentHint?: unknown;
    debugging?: unknown;
  } | null;
  /** The origin of the document that registered it (Chrome); only differs for a frame's tools. */
  origin?: unknown;
  /** The window that registered it, or null once that document is gone (Chrome). */
  source?: unknown;
  execute?: (input: unknown, options?: { signal?: AbortSignal }) => unknown;
}

interface InPageContext {
  getTools?: () => unknown;
  executeTool?: (tool: unknown, input: unknown, options?: { signal?: AbortSignal }) => unknown;
}

/**
 * Runs in the page: lists its script tools as plain data. Must not use
 * anything from outside. A tool from another origin (a frame that exposes its
 * tools) is marked `foreign`; Tabnaut doesn't offer those.
 */
export async function listInPage(waitMs: number): Promise<unknown[] | null> {
  const holder = document as unknown as { modelContext?: InPageContext };
  const nav = navigator as unknown as { modelContext?: InPageContext };
  const context = holder.modelContext ?? nav.modelContext;
  if (!context || typeof context.getTools !== 'function') return null;
  const getTools = context.getTools.bind(context);
  const tools = await Promise.race([
    Promise.resolve().then(getTools),
    new Promise((resolve) => setTimeout(() => resolve(null), waitMs)),
  ]);
  if (!Array.isArray(tools)) return null;
  const copy = (value: unknown): unknown => {
    try {
      return JSON.parse(JSON.stringify(value ?? null));
    } catch {
      return null;
    }
  };
  return tools.slice(0, 50).map((entry: InPageTool) => {
    try {
      const hints = entry?.annotations;
      const origin = typeof entry?.origin === 'string' ? entry.origin : '';
      return {
        name: String(entry?.name ?? ''),
        title: entry?.title == null ? '' : String(entry.title),
        description: String(entry?.description ?? ''),
        inputSchema:
          typeof entry?.inputSchema === 'string' ? entry.inputSchema : copy(entry?.inputSchema),
        annotations: {
          readOnlyHint: hints?.readOnlyHint === true,
          consequentialHint: hints?.consequentialHint === true,
          untrustedContentHint: hints?.untrustedContentHint === true,
          debugging: hints?.debugging === true,
        },
        foreign: origin !== '' && origin !== 'null' && origin !== location.origin,
      };
    } catch {
      return null;
    }
  });
}

/** Where the page keeps the stop switches of running tools (see `cancelInPage`). */
export const RUNS = 'tabnaut.siteToolRuns';

/**
 * Runs in the page: calls one of its script tools. Must not use anything from
 * outside. `runId` names its stop switch, so Stop in the panel can cancel it.
 */
export async function runInPage(
  name: string,
  input: Record<string, unknown>,
  runId: string,
  runsKey: string,
): Promise<{ ok: true; result: string | null } | { ok: false; reason: string; message?: string }> {
  const holder = document as unknown as { modelContext?: InPageContext };
  const nav = navigator as unknown as { modelContext?: InPageContext };
  const context = holder.modelContext ?? nav.modelContext;
  if (!context || typeof context.getTools !== 'function') return { ok: false, reason: 'missing' };
  const store = globalThis as unknown as Record<symbol, Map<string, AbortController> | undefined>;
  const key = Symbol.for(runsKey);
  const runs = store[key] ?? new Map<string, AbortController>();
  store[key] = runs;
  const stop = new AbortController();
  runs.set(runId, stop);
  try {
    const tools = await context.getTools();
    const own = (Array.isArray(tools) ? (tools as InPageTool[]) : []).filter((entry) => {
      if (entry?.name !== name) return false;
      const origin = typeof entry.origin === 'string' ? entry.origin : '';
      return origin === '' || origin === 'null' || origin === location.origin;
    });
    // Two tools with one name (the page's and a frame's): which would run can't be told.
    if (own.length > 1) return { ok: false, reason: 'ambiguous' };
    const tool = own[0];
    if (!tool) return { ok: false, reason: 'missing' };
    const options = { signal: stop.signal };
    let output: unknown;
    if (typeof context.executeTool === 'function') {
      const execute = context.executeTool.bind(context);
      try {
        output = await execute(tool, input, options);
      } catch (error) {
        // Chrome 149–154 take the input as JSON text, and reject an object like this.
        const message = error instanceof Error ? error.message : String(error);
        if (!message.startsWith('Failed to parse input')) throw error;
        output = await execute(tool, JSON.stringify(input), options);
      }
    } else if (typeof tool.execute === 'function') {
      output = await tool.execute(input, options);
    } else {
      return { ok: false, reason: 'unsupported' };
    }
    if (output === null || output === undefined) return { ok: true, result: null };
    let text: string;
    if (typeof output === 'string') text = output;
    else {
      try {
        text = JSON.stringify(output);
      } catch {
        text = String(output);
      }
    }
    return { ok: true, result: text.slice(0, 20_000) };
  } catch (error) {
    if (stop.signal.aborted) return { ok: false, reason: 'stopped' };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: 'threw', message: message.slice(0, 300) };
  } finally {
    runs.delete(runId);
  }
}

/** Runs in the page: cancels a tool `runInPage` started. Must not use anything from outside. */
export function cancelInPage(runId: string, runsKey: string): void {
  const store = globalThis as unknown as Record<symbol, Map<string, AbortController> | undefined>;
  store[Symbol.for(runsKey)]?.get(runId)?.abort();
}

export class SiteTools {
  readonly #reader: PageReader;
  /** Each tab's script tools, for the document they were listed in. */
  readonly #listed = new Map<number, { documentKey: string; tools: unknown[] }>();

  constructor(reader: PageReader) {
    this.#reader = reader;
  }

  /**
   * The page's tools. Never throws: a page without tools (or that won't say)
   * has none. `top` is the snapshot's top document, with its tool forms; when
   * it's given and `fresh` isn't, the script tools listed earlier for that same
   * document are used again instead of asking the page.
   */
  async list(
    tabId: number,
    { top, fresh = true }: { top?: PageRead['top']; fresh?: boolean } = {},
  ): Promise<PageSiteTools> {
    const forms = top
      ? { documentKey: top.documentKey, forms: top.toolForms }
      : await this.#forms(tabId);
    const cached = this.#listed.get(tabId);
    const scripted =
      !fresh && forms && cached?.documentKey === forms.documentKey
        ? cached.tools
        : await this.#scripted(tabId);
    if (forms) this.#listed.set(tabId, { documentKey: forms.documentKey, tools: scripted });
    const declarative: SiteTool[] = [];
    const byName = new Map<string, PageToolForm>();
    for (const form of forms?.forms ?? []) {
      const tool = declarativeTool(form);
      if (!tool || byName.has(tool.name)) continue;
      declarative.push(tool);
      byName.set(tool.name, this.#withPageIds(tabId, form, forms?.documentKey ?? ''));
    }
    const imperative = scripted
      .map((raw) => imperativeTool(raw))
      .filter((tool): tool is SiteTool => tool !== null);
    const tools = mergeSiteTools(declarative, imperative);
    if (tools.length === 0) return NONE;
    const kept = new Set(tools.map((tool) => tool.name));
    for (const name of [...byName.keys()]) if (!kept.has(name)) byName.delete(name);
    for (const tool of declarative) {
      const form = byName.get(tool.name);
      if (form) form.tool = tool;
    }
    return { tools, forms: byName };
  }

  #withPageIds(tabId: number, form: ToolForm, documentKey: string): PageToolForm {
    const id = (localId: number) =>
      this.#reader.pageIdFor(tabId, { frameId: 0, documentKey, localId });
    const controls: Record<string, FormControl> = {};
    for (const [name, control] of Object.entries(form.controls)) {
      controls[name] =
        control.kind === 'radio'
          ? {
              kind: 'radio',
              choices: control.choices.map((choice) => ({ ...choice, id: id(choice.id) })),
            }
          : { ...control, id: id(control.id) };
    }
    return {
      tool: declarativeTool(form) as SiteTool,
      controls,
      submitId: form.submitId === null ? null : id(form.submitId),
      lastTextId: form.lastTextId === null ? null : id(form.lastTextId),
    };
  }

  /** Forgets a closed tab. */
  forget(tabId: number): void {
    this.#listed.delete(tabId);
  }

  async #forms(tabId: number): Promise<{ documentKey: string; forms: ToolForm[] } | null> {
    try {
      const reply = await this.#reader.callFrame<{ documentKey: string; forms: ToolForm[] }>(
        tabId,
        0,
        { op: 'toolForms' },
      );
      return reply && !reply.stale ? reply.value : null;
    } catch {
      return null;
    }
  }

  async #scripted(tabId: number): Promise<unknown[]> {
    try {
      const results = await timeout(
        browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: listInPage,
          args: [LIST_TIMEOUT_MS],
        }),
        LIST_TIMEOUT_MS + 500,
        [],
      );
      const result = results[0]?.result;
      return Array.isArray(result) ? result : [];
    } catch {
      return [];
    }
  }

  /** Calls a script tool in the page. Aborting `signal` (the user's Stop) cancels it there. */
  async run(
    tabId: number,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SiteToolRun> {
    const before = await browser.tabs.get(tabId).catch(() => undefined);
    const runId = crypto.randomUUID();
    const cancel = () => {
      browser.scripting
        .executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: cancelInPage,
          args: [runId, RUNS],
        })
        .catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const results = await timeout(
        browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runInPage,
          args: [name, input, runId, RUNS],
        }),
        RUN_TIMEOUT_MS,
        null,
      );
      if (results === null) {
        cancel();
        return { ok: false, reason: 'timeout' };
      }
      const result = results[0]?.result as SiteToolRun | undefined;
      if (!result) return { ok: true, result: null, navigated: true };
      return result;
    } catch (error) {
      // The page unloaded while the tool ran: it did something, and a new page loaded.
      const after = await browser.tabs.get(tabId).catch(() => undefined);
      if (after && (after.status === 'loading' || after.url !== before?.url)) {
        return { ok: true, result: null, navigated: true };
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
}
