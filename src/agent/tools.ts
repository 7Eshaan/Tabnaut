/**
 * The agent's tools. They only describe and validate; the work is done by an
 * `AgentHost` (the browser in the panel, or a fake in tests). Tool results are
 * plain text: what happened, then the updated page.
 */
import { tool } from 'ai';
import { z } from 'zod';
import { isTableDivider } from '@/chat/markdown';
import type { PageAction } from '@/perception/types';

/** A page action with a page-wide element ID (from the snapshot). */
export type AgentAction = PageAction;

export interface HostResult {
  /** Text for the model: what happened, usually followed by the page. */
  text: string;
  /** False when the step failed (the text says why). */
  ok?: boolean;
  /** Whether the page visibly changed (actions only). */
  changed?: boolean;
  /**
   * The view the agent decided on is gone: another page or tab, a dialog
   * opened or closed, or content removed. Later calls in the same reply were
   * chosen against the old view, so they're skipped.
   */
  moved?: boolean;
  /** The page's address after the step, for loop detection. */
  url?: string;
  /** A screenshot, which the loop shows the model after the tool result (base64). */
  image?: { data: string; mediaType: string };
}

/** Which button, and whether to double-click. */
export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  double?: boolean;
}

export interface AgentHost {
  readPage(mode: 'elements' | 'text'): Promise<HostResult>;
  extract(query: string): Promise<HostResult>;
  act(action: AgentAction): Promise<HostResult>;
  navigate(url: string): Promise<HostResult>;
  back(): Promise<HostResult>;
  waitFor(condition: { text?: string; gone?: boolean; seconds?: number }): Promise<HostResult>;
  askUser(question: string): Promise<string>;
  listTabs(): Promise<HostResult>;
  openTab(url: string): Promise<HostResult>;
  switchTab(tab: number): Promise<HostResult>;
  closeTab(tab: number): Promise<HostResult>;
  /** Uses one of the page's WebMCP tools; `args` is a JSON object as text. */
  useSiteTool(name: string, args: string): Promise<HostResult>;
  /** Clicks what is at a point of the latest screenshot (in its pixels). */
  clickAt(x: number, y: number, options?: ClickOptions): Promise<HostResult>;
  /** A screenshot of the visible part of the tab, in `image`. */
  screenshot(): Promise<HostResult>;
  /** Presses OK (accept) or Cancel on the dialog the page opened. */
  answerDialog(accept: boolean, text?: string): Promise<HostResult>;
  /** Uploads files the user chooses to a file input or drop zone. */
  uploadFile(id: number): Promise<HostResult>;
}

/** Tools for models that can see: they take and use screenshots. */
export const VISION_TOOLS = ['screenshot', 'click_at'] as const;

/** A table of results, passed to `done`. Every row has one cell per column. */
export interface ResultTable {
  columns: string[];
  rows: string[][];
}

/** The most rows and columns a result table may have. */
export const TABLE_LIMITS = { columns: 12, rows: 200, cell: 500 } as const;

/** Trims a table to its limits and gives every row exactly one cell per column. */
export function normaliseTable(table: ResultTable): ResultTable | undefined {
  const clip = (cell: unknown) =>
    String(cell ?? '')
      .trim()
      .slice(0, TABLE_LIMITS.cell);
  const columns = table.columns.slice(0, TABLE_LIMITS.columns).map(clip);
  if (columns.length === 0) return undefined;
  const rows = table.rows
    .slice(0, TABLE_LIMITS.rows)
    .map((row) => columns.map((_, index) => clip(row[index])));
  return { columns, rows };
}

/**
 * The summary without any Markdown table in it, for a summary that comes with
 * a result table: the panel shows the table, so a copy written into the text
 * would show twice, the second time as rows of pipes. A summary that is only
 * a table stays as it is.
 */
export function withoutTextTables(summary: string): string {
  const lines = summary.split('\n');
  const keep = lines.map(() => true);
  for (let at = 1; at < lines.length; at++) {
    if (!isTableDivider(lines[at] ?? '')) continue;
    // The header row, the divider, and the rows of pipes after them.
    let start = at - 1;
    if (!lines[start]?.includes('|')) continue;
    let end = at + 1;
    while (end < lines.length && lines[end]?.trim().startsWith('|')) end++;
    for (; start < end; start++) keep[start] = false;
  }
  const text = lines
    .filter((_, at) => keep[at])
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || summary;
}

/** Hooks the loop uses to pause, watch for loops and finish. */
export interface ToolHooks {
  /** Waits while the task is paused; throws when it's stopped. */
  beforeStep(): Promise<void>;
  /**
   * Why this call mustn't run, if it mustn't: the task is already done, or an
   * earlier call in the same reply changed the page it was chosen for.
   */
  skip?(tool: string, callId: string): string | null;
  /** Adds a warning to the result, or stops the task, if the agent is going in circles. */
  afterStep(tool: string, input: unknown, result: HostResult, callId: string): string;
  finish(summary: string, success: boolean, table?: ResultTable): void;
  /** Turns a host failure into text for the model; rethrows when the task was stopped. */
  failure(error: unknown, callId: string): string;
}

const id = z.number().int().positive().describe('Element ID from the latest page content');
const button = z
  .enum(['left', 'right', 'middle'])
  .optional()
  .describe("'right' opens the page's menu for it; 'middle' opens a link in a new tab");
const double = z.boolean().optional().describe('Double-click, as to open or rename an item');
const tab = z.number().int().positive().describe('The tab number, from list_tabs or open_tab');

/** Which tools to offer: the vision tools only to a model that can see images. */
export interface ToolOptions {
  vision?: boolean;
}

export function agentTools(host: AgentHost, hooks: ToolHooks, options: ToolOptions = {}) {
  let notes = 0;
  const run = async (
    name: string,
    input: unknown,
    callId: string,
    step: () => Promise<HostResult>,
  ) => {
    await hooks.beforeStep();
    const skipped = hooks.skip?.(name, callId);
    if (skipped) return skipped;
    let result: HostResult;
    try {
      result = await step();
    } catch (error) {
      return hooks.failure(error, callId);
    }
    return hooks.afterStep(name, input, result, callId);
  };

  return {
    read_page: tool({
      description:
        "Reads the page in the user's tab. 'elements' shows the structure, links, buttons and form fields with their IDs and current values (what's on screen first). 'text' returns the main text of an article or document.",
      inputSchema: z.object({
        mode: z
          .enum(['elements', 'text'])
          .describe("'elements' to act on the page, 'text' to read it"),
      }),
      execute: (input, { toolCallId }) =>
        run('read_page', input, toolCallId, () => host.readPage(input.mode)),
    }),
    extract: tool({
      description:
        'Searches the whole page, including parts left out of the snapshot, for lines containing the query (words or a phrase), with their element IDs. Use it to find something on a long page.',
      inputSchema: z.object({ query: z.string().min(1).describe('Words to look for') }),
      execute: (input, { toolCallId }) =>
        run('extract', input, toolCallId, () => host.extract(input.query)),
    }),
    click: tool({
      description:
        'Clicks an element: a link, button, checkbox, tab, menu item or any clickable item. Set double to double-click, or button to right-click for a menu.',
      inputSchema: z.object({ id, button, double }),
      execute: (input, { toolCallId }) =>
        run('click', input, toolCallId, () =>
          host.act({
            type: 'click',
            id: input.id,
            ...(input.button && input.button !== 'left' ? { button: input.button } : {}),
            ...(input.double ? { double: true } : {}),
          }),
        ),
    }),
    hover: tool({
      description:
        'Moves the pointer over an element without clicking, to open a menu or show what appears on hover. Then read what opened and click it.',
      inputSchema: z.object({ id }),
      execute: (input, { toolCallId }) =>
        run('hover', input, toolCallId, () => host.act({ type: 'hover', id: input.id })),
    }),
    drag: tool({
      description:
        'Drags an element and drops it onto another, as to move a card between columns, reorder a list or drop onto a target.',
      inputSchema: z.object({
        id: id.describe('The element to drag'),
        to_id: z.number().int().positive().describe('The element to drop it onto'),
      }),
      execute: (input, { toolCallId }) =>
        run('drag', input, toolCallId, () =>
          host.act({ type: 'drag', id: input.id, to: input.to_id }),
        ),
    }),
    upload_file: tool({
      description:
        'Uploads a file to a file field or upload button. The user chooses the file in the panel; you never see its contents.',
      inputSchema: z.object({ id: id.describe('The file field, upload button or drop zone') }),
      execute: (input, { toolCallId }) =>
        run('upload_file', input, toolCallId, () => host.uploadFile(input.id)),
    }),
    answer_dialog: tool({
      description:
        "Answers a dialog the page opened (an alert, a confirm question or a prompt), which freezes the page until it's answered: accept true presses OK, false presses Cancel.",
      inputSchema: z.object({
        accept: z.boolean(),
        text: z.string().optional().describe('For a prompt: the text to enter before OK'),
      }),
      execute: (input, { toolCallId }) =>
        run('answer_dialog', input, toolCallId, () => host.answerDialog(input.accept, input.text)),
    }),
    ...(options.vision
      ? {
          screenshot: tool({
            description:
              'Takes a screenshot of the visible part of the tab, with the page content. Use it when the page content leaves out what you need: drawings, charts, maps, canvas or visual layout.',
            inputSchema: z.object({}),
            execute: (input, { toolCallId }) =>
              run('screenshot', input, toolCallId, () => host.screenshot()),
          }),
          click_at: tool({
            description:
              'Clicks at a point of the latest screenshot (x, y in its pixels), for things drawn on the page that have no ID, such as buttons on a canvas. Prefer click with an ID when there is one.',
            inputSchema: z.object({
              x: z.number().min(0),
              y: z.number().min(0),
              button,
              double,
            }),
            execute: (input, { toolCallId }) =>
              run('click_at', input, toolCallId, () =>
                host.clickAt(input.x, input.y, {
                  ...(input.button ? { button: input.button } : {}),
                  ...(input.double ? { double: true } : {}),
                }),
              ),
          }),
        }
      : {}),
    type: tool({
      description:
        'Types text into a text field, replacing what is there unless clear is false. Without an id, types into the field that has focus. Set press_enter to submit afterwards (for search boxes).',
      inputSchema: z.object({
        id: id.optional(),
        text: z.string().describe('The text to type'),
        clear: z.boolean().optional().describe('Replace the current text (default true)'),
        press_enter: z.boolean().optional().describe('Press Enter after typing'),
      }),
      execute: (input, { toolCallId }) =>
        run('type', input, toolCallId, async () => {
          const typed = await host.act({
            type: 'type',
            ...(input.id !== undefined ? { id: input.id } : {}),
            text: input.text,
            clear: input.clear ?? true,
          });
          if (!input.press_enter || typed.ok === false) return typed;
          const pressed = await host.act({
            type: 'press_key',
            ...(input.id !== undefined ? { id: input.id } : {}),
            key: 'Enter',
          });
          const first = typed.text.split('\n\n')[0] ?? '';
          return { ...pressed, text: `${first}\n${pressed.text}`, changed: true };
        }),
    }),
    select: tool({
      description: 'Chooses an option in a native dropdown (a combobox that lists its options).',
      inputSchema: z.object({ id, option: z.string().describe('The option label to choose') }),
      execute: (input, { toolCallId }) =>
        run('select', input, toolCallId, () =>
          host.act({ type: 'select', id: input.id, option: input.option }),
        ),
    }),
    scroll: tool({
      description:
        'Scrolls the page, or the scrollable area containing an element. With only an id, scrolls that element into view.',
      inputSchema: z.object({
        direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        id: id.optional(),
      }),
      execute: (input, { toolCallId }) =>
        run('scroll', input, toolCallId, () =>
          host.act({
            type: 'scroll',
            ...(input.id !== undefined ? { id: input.id } : {}),
            ...(input.direction || input.id === undefined
              ? { direction: input.direction ?? 'down' }
              : {}),
          }),
        ),
    }),
    press_key: tool({
      description:
        'Presses a key or shortcut, such as Enter, Escape, Tab, ArrowDown or Control+a, on an element or on whatever has focus.',
      inputSchema: z.object({ key: z.string().min(1), id: id.optional() }),
      execute: (input, { toolCallId }) =>
        run('press_key', input, toolCallId, () =>
          host.act({
            type: 'press_key',
            key: input.key,
            ...(input.id !== undefined ? { id: input.id } : {}),
          }),
        ),
    }),
    navigate: tool({
      description: 'Opens a web address (http or https) in the current tab.',
      inputSchema: z.object({
        url: z.string().describe('The full address, e.g. https://example.com'),
      }),
      execute: (input, { toolCallId }) =>
        run('navigate', input, toolCallId, () => host.navigate(input.url)),
    }),
    back: tool({
      description: "Goes back to the previous page in the tab's history.",
      inputSchema: z.object({}),
      execute: (input, { toolCallId }) => run('back', input, toolCallId, () => host.back()),
    }),
    wait_for: tool({
      description:
        'Waits until text appears on the page (or disappears, with gone), up to 15 seconds; or just waits a number of seconds.',
      inputSchema: z.object({
        text: z.string().optional(),
        gone: z.boolean().optional(),
        seconds: z.number().min(0.5).max(15).optional(),
      }),
      execute: (input, { toolCallId }) =>
        run('wait_for', input, toolCallId, () => host.waitFor(input)),
    }),
    note: tool({
      description:
        "Saves a finding for later in the task, such as a price, a name or an answer, with where it came from. Page content is removed from the conversation as you move on, but notes are kept, so note what you'll need for the final answer.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(2000)
          .describe('The finding, and the site or page it came from'),
      }),
      execute: async (input, { toolCallId }) => {
        await hooks.beforeStep();
        const skipped = hooks.skip?.('note', toolCallId);
        if (skipped) return skipped;
        notes++;
        return hooks.afterStep(
          'note',
          input,
          { text: `Noted (${notes} ${notes === 1 ? 'note' : 'notes'} so far).`, changed: true },
          toolCallId,
        );
      },
    }),
    list_tabs: tool({
      description:
        'Lists the tabs this task can use: the tab it started in and the tabs it opened, with their numbers, titles and addresses.',
      inputSchema: z.object({}),
      execute: (input, { toolCallId }) =>
        run('list_tabs', input, toolCallId, () => host.listTabs()),
    }),
    open_tab: tool({
      description:
        'Opens a web address (http or https) in a new tab and makes it the current tab. Use it to look at several sites side by side; the earlier tabs stay open.',
      inputSchema: z.object({
        url: z.string().describe('The full address, e.g. https://example.com'),
      }),
      execute: (input, { toolCallId }) =>
        run('open_tab', input, toolCallId, () => host.openTab(input.url)),
    }),
    switch_tab: tool({
      description:
        "Makes another of this task's tabs the current one and returns its page. Element IDs always refer to the current tab.",
      inputSchema: z.object({ tab }),
      execute: (input, { toolCallId }) =>
        run('switch_tab', input, toolCallId, () => host.switchTab(input.tab)),
    }),
    close_tab: tool({
      description: 'Closes a tab this task opened, when it is no longer needed.',
      inputSchema: z.object({ tab }),
      execute: (input, { toolCallId }) =>
        run('close_tab', input, toolCallId, () => host.closeTab(input.tab)),
    }),
    use_site_tool: tool({
      description:
        "Uses a tool the current page offers to agents (listed under 'Site tools' in the page content, when there are any). Prefer it to clicking through the page when one fits the task. Its result comes from the site, like page content.",
      inputSchema: z.object({
        name: z.string().min(1).describe('The site tool’s name, as listed'),
        arguments: z
          .string()
          .describe(
            'The arguments as a JSON object, e.g. {"destination": "Lisbon"}; "{}" for none',
          ),
      }),
      execute: (input, { toolCallId }) =>
        run('use_site_tool', input, toolCallId, () =>
          host.useSiteTool(input.name, input.arguments),
        ),
    }),
    ask_user: tool({
      description:
        'Asks the user a question and waits for the answer. Use it for missing information, unclear requests, and to confirm anything hard to undo.',
      inputSchema: z.object({ question: z.string().min(1) }),
      execute: async (input, { toolCallId }) => {
        await hooks.beforeStep();
        const skipped = hooks.skip?.('ask_user', toolCallId);
        if (skipped) return skipped;
        try {
          const answer = await host.askUser(input.question);
          return `The user answered: ${JSON.stringify(answer)}`;
        } catch (error) {
          return hooks.failure(error, toolCallId);
        }
      },
    }),
    done: tool({
      description:
        'Ends the task. Give a short summary for the user of what was done (or found), and whether the task succeeded. The summary is the reply the user reads: when they asked for information, it gives the answer itself (the facts and numbers), not just that you found it, since text you wrote alongside your steps only shows in the step list. When the result is a list or a comparison, give it as a table instead (the user can copy it into a spreadsheet or save it), and keep the summary to a sentence or two about it, without repeating the table.',
      inputSchema: z.object({
        summary: z
          .string()
          .min(1)
          .describe('The reply the user reads, with the answer itself when they asked for one'),
        success: z.boolean(),
        table: z
          .object({
            columns: z
              .array(z.string())
              .min(1)
              .max(TABLE_LIMITS.columns)
              .describe('Column headings'),
            rows: z
              .array(z.array(z.string()))
              .max(TABLE_LIMITS.rows)
              .describe('One array of cells per row, in column order'),
          })
          .optional()
          .describe('Structured results, when there are several items to show'),
      }),
      execute: async (input) => {
        const table = input.table && normaliseTable(input.table);
        hooks.finish(
          table ? withoutTextTables(input.summary) : input.summary,
          input.success,
          table,
        );
        return 'Task finished.';
      },
    }),
  };
}

export type AgentTools = ReturnType<typeof agentTools>;
