/**
 * Finds and runs a page's WebMCP tools. Tools registered in script live in the
 * page's own JavaScript world, so they're listed and run there
 * (`scripting.executeScript` with `world: 'MAIN'`), with the standard API
 * (`document.modelContext.getTools()` and `executeTool()`), whether the
 * browser provides it or the page loads a polyfill. Forms declared as tools
 * are read by Tabnaut's own content script instead, and filled through the
 * same checked actions as any other form.
 */
import type { FormControl, ToolForm } from '@/perception/webmcp';
import {
  declarativeTool,
  imperativeTool,
  mergeSiteTools,
  type SiteTool,
} from '@/webmcp/site-tools';
import type { PageReader } from './read-page';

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
  | { ok: false; reason: 'missing' | 'unsupported' | 'threw' | 'timeout'; message?: string };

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
  annotations?: { readOnlyHint?: unknown };
  execute?: (input: unknown) => unknown;
}

interface InPageContext {
  getTools?: () => unknown;
  executeTool?: (tool: unknown, input: unknown) => unknown;
}

/** Runs in the page: lists its script tools as plain data. Must not use anything from outside. */
async function listInPage(waitMs: number): Promise<unknown[] | null> {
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
      return {
        name: String(entry?.name ?? ''),
        title: entry?.title == null ? '' : String(entry.title),
        description: String(entry?.description ?? ''),
        inputSchema:
          typeof entry?.inputSchema === 'string' ? entry.inputSchema : copy(entry?.inputSchema),
        annotations: { readOnlyHint: entry?.annotations?.readOnlyHint === true },
      };
    } catch {
      return null;
    }
  });
}

/** Runs in the page: calls one of its script tools. Must not use anything from outside. */
async function runInPage(
  name: string,
  input: Record<string, unknown>,
): Promise<{ ok: true; result: string | null } | { ok: false; reason: string; message?: string }> {
  const holder = document as unknown as { modelContext?: InPageContext };
  const nav = navigator as unknown as { modelContext?: InPageContext };
  const context = holder.modelContext ?? nav.modelContext;
  if (!context || typeof context.getTools !== 'function') return { ok: false, reason: 'missing' };
  try {
    const tools = await context.getTools();
    const tool = Array.isArray(tools)
      ? (tools as InPageTool[]).find((entry) => entry?.name === name)
      : undefined;
    if (!tool) return { ok: false, reason: 'missing' };
    let output: unknown;
    if (typeof context.executeTool === 'function') {
      output = await context.executeTool(tool, input);
    } else if (typeof tool.execute === 'function') {
      output = await tool.execute(input);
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
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: 'threw', message: message.slice(0, 300) };
  }
}

export class SiteTools {
  readonly #reader: PageReader;

  constructor(reader: PageReader) {
    this.#reader = reader;
  }

  /** The page's tools. Never throws: a page without tools (or that won't say) has none. */
  async list(tabId: number): Promise<PageSiteTools> {
    const [forms, scripted] = await Promise.all([this.#forms(tabId), this.#scripted(tabId)]);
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

  async #forms(tabId: number): Promise<{ documentKey: string; forms: ToolForm[] } | null> {
    try {
      await this.#reader.inject(tabId, [0]);
      const [first] = await browser.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: () => {
          const api = globalThis.__tabnaut;
          return api ? { documentKey: api.documentKey, forms: api.toolForms() } : null;
        },
      });
      return (first?.result as { documentKey: string; forms: ToolForm[] } | null) ?? null;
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

  /** Calls a script tool in the page. */
  async run(tabId: number, name: string, input: Record<string, unknown>): Promise<SiteToolRun> {
    const before = await browser.tabs.get(tabId).catch(() => undefined);
    try {
      const results = await timeout(
        browser.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: 'MAIN',
          func: runInPage,
          args: [name, input],
        }),
        RUN_TIMEOUT_MS,
        null,
      );
      if (results === null) return { ok: false, reason: 'timeout' };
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
    }
  }
}
