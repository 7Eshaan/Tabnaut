/**
 * Records Tabnaut doing everyday tasks on real websites with a real model
 * (`pnpm showcase`), for the README. For each task in `tasks.ts` it saves the
 * end of the run (the page next to the panel, 1280 × 800) to
 * `media/showcase/<id>.png`, an animated GIF for some, and what happened to
 * `media/showcase/results.json`: whether the checks passed, the steps, time,
 * tokens and the answer. Nothing is scripted: the model decides every step.
 *
 * The model is `TABNAUT_SHOWCASE_MODEL`, written as for the evals
 * (`tests/eval/models.ts`; default `google:gemini-3.5-flash-lite`), with its
 * key in the environment. The key stays in a local proxy; the extension only
 * gets a placeholder. `TABNAUT_SHOWCASE_TASKS` picks tasks by ID, and
 * `TABNAUT_SHOWCASE_OUT` writes somewhere other than `media/showcase/`.
 *
 * Waiting for the model is shortened in the GIFs (still frames are dropped),
 * and the result is held for a few seconds at the end.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BrowserContext,
  test as base,
  chromium,
  expect,
  type Page,
  type Worker,
} from '@playwright/test';
import type { ChatMessage } from '../../src/chat/types';
import { defaultSettings } from '../../src/shared/providers';
import { builtExtension } from '../e2e/paths';
import { panelChat } from '../eval/chat';
import { type ModelProxy, startModelProxy } from '../eval/model-proxy';
import { PLACEHOLDER_KEY, parseModels } from '../eval/models';
import { FALLBACK_ANSWER } from '../eval/tasks';
import { SHOWCASE_TASKS, type ShowcaseTask } from './tasks';

const OUT =
  process.env.TABNAUT_SHOWCASE_OUT ??
  fileURLToPath(new URL('../../media/showcase', import.meta.url));
const RESULTS = join(OUT, 'results.json');
const PAGE = { width: 880, height: 800 };
const PANEL = { width: 400, height: 800 };
/** How often a GIF frame is taken, and the longest a task may run. */
const EVERY_MS = 400;
const TASK_MS = 300_000;

const MODEL = (() => {
  const [model] = parseModels(process.env.TABNAUT_SHOWCASE_MODEL ?? 'google:gemini-3.5-flash-lite');
  if (!model) throw new Error('TABNAUT_SHOWCASE_MODEL names no model.');
  return model;
})();

const wanted = (process.env.TABNAUT_SHOWCASE_TASKS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const TASKS = wanted.length
  ? SHOWCASE_TASKS.filter((task) => wanted.includes(task.id))
  : SHOWCASE_TASKS;

export interface ShowcaseResult {
  id: string;
  site: string;
  useCase: string;
  prompt: string;
  model: string;
  date: string;
  /** How the reply ended: done, stopped, error, or timeout. */
  status: string;
  passed: boolean;
  /** The checks that failed. */
  failed: string[];
  steps: number;
  confirmations: number;
  /** Each step as the panel listed it, and how it went. */
  log: string[];
  /** What each "Allow this step?" said, and how the simulated user answered. */
  asked: string[];
  seconds: number;
  tokens: { input: number; output: number } | null;
  reply: string;
  table: string[][] | null;
}

const test = base.extend<
  { context: BrowserContext; serviceWorker: Worker; extensionId: string },
  { modelProxy: ModelProxy }
>({
  modelProxy: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const proxy = await startModelProxy(MODEL);
      await use(proxy);
      await proxy.close();
    },
    { scope: 'worker' },
  ],
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
  context: async ({}, use) => {
    const extensionPath = builtExtension('chrome-mv3-showcase');
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      viewport: PAGE,
      colorScheme: 'dark',
      locale: 'en-US',
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    await use(context);
    await context.close();
  },
  serviceWorker: async ({ context }, use) => {
    await use(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
  },
  extensionId: async ({ serviceWorker }, use) => {
    await use(new URL(serviceWorker.url()).host);
  },
});

// One at a time, in order (one worker), and a task that fails doesn't skip the rest.
test.beforeAll(() => mkdirSync(OUT, { recursive: true }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function ffmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
}

async function useModel(serviceWorker: Worker, proxy: ModelProxy) {
  const settings = defaultSettings();
  settings.activeProvider = MODEL.provider;
  settings.providers[MODEL.provider] = {
    apiKey: PLACEHOLDER_KEY,
    model: MODEL.model,
    baseURL: proxy.baseURL,
    price: MODEL.price ?? null,
  };
  await serviceWorker.evaluate((value) => browser.storage.local.set({ settings: value }), settings);
}

/** The tab the task is on: the one it used last (switching and opening both update that). */
async function taskPage(context: BrowserContext, serviceWorker: Worker, fallback: Page) {
  const url = await serviceWorker.evaluate(async () => {
    const tabs = (await browser.tabs.query({})).filter(
      (tab) => tab.url?.startsWith('http') && tab.lastAccessed !== undefined,
    );
    tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    return tabs[0]?.url;
  });
  return context.pages().find((candidate) => candidate.url() === url) ?? fallback;
}

async function savedReply(serviceWorker: Worker): Promise<ChatMessage | undefined> {
  // The panel shows the end of a task a moment before it saves the conversation.
  for (let wait = 0; wait < 40; wait++) {
    const chat = panelChat(await serviceWorker.evaluate(() => browser.storage.session.get(null)));
    const reply = [...chat].reverse().find((message) => message.role === 'assistant');
    if (reply && reply.status !== 'streaming') return reply;
    await sleep(250);
  }
  return undefined;
}

/**
 * A style sheet that covers the text matching `pattern` while a screenshot is
 * taken (Playwright adds it for that screenshot only, so the page and what
 * Tabnaut reads don't change). Up to four matches get a box each; if the text
 * is there but can't be placed, the whole page is covered rather than shown.
 */
async function covers(page: Page, pattern: RegExp): Promise<string | undefined> {
  const found = await page
    .evaluate(
      ({ source, flags }) => {
        const match = new RegExp(source, flags.includes('g') ? flags : `${flags}g`);
        const boxes: { x: number; y: number; width: number; height: number }[] = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (const hit of (node.textContent ?? '').matchAll(match)) {
            const range = document.createRange();
            range.setStart(node, hit.index);
            range.setEnd(node, hit.index + hit[0].length);
            for (const box of range.getClientRects()) boxes.push(box.toJSON());
          }
        }
        return { boxes, shown: new RegExp(source, flags).test(document.body.textContent ?? '') };
      },
      { source: pattern.source, flags: pattern.flags },
    )
    .catch(() => ({ boxes: [], shown: true }));
  const slots = ['html::before', 'html::after', 'body::before', 'body::after'];
  const cover = (slot: string, box: string) =>
    `${slot} { content: '' !important; position: fixed !important; z-index: 2147483647 !important; background: #6b7280 !important; border-radius: 3px !important; ${box} }`;
  if (found.boxes.length && found.boxes.length <= slots.length) {
    return found.boxes
      .map((box, at) =>
        cover(
          slots[at] as string,
          `left: ${box.x - 3}px !important; top: ${box.y - 1}px !important; width: ${box.width + 6}px !important; height: ${box.height + 2}px !important;`,
        ),
      )
      .join('\n');
  }
  return found.shown || found.boxes.length
    ? cover('html::after', 'inset: 0 !important; border-radius: 0 !important;')
    : undefined;
}

/** The page's text as it reads on screen. */
async function bodyText(page: Page): Promise<string> {
  const body = page.locator('body');
  // biome-ignore lint/performance/useDomNodeTextContent: checks match rendered lines.
  return body.innerText({ timeout: 5000 }).catch(() => '');
}

/** The texts of the items a `top` check compares against (none without one). */
async function topItems(task: ShowcaseTask, page: Page): Promise<string[]> {
  if (!task.check.top) return [];
  const items = await page
    .locator(task.check.top.items)
    .allInnerTexts()
    .catch(() => []);
  return items.map((item) => item.trim());
}

/** What failed among the task's checks (nothing, when it passed). */
function failures(
  task: ShowcaseTask,
  reply: ChatMessage | undefined,
  page: { text: string; itemsAtStart: string[]; itemsAtEnd: string[] },
  confirms: string[],
): string[] {
  const failed: string[] = [];
  if (reply?.status !== 'done') failed.push(`ended ${reply?.status ?? 'without a reply'}`);
  const table = reply?.table ? [reply.table.columns, ...reply.table.rows] : [];
  const answer = [reply?.text ?? '', ...table.map((row) => row.join(' | '))].join('\n');
  for (const pattern of task.check.reply ?? []) {
    if (!pattern.test(answer)) failed.push(`answer lacks ${pattern}`);
  }
  if (task.check.rows && (reply?.table?.rows.length ?? 0) < task.check.rows) {
    failed.push(`table has ${reply?.table?.rows.length ?? 0} rows, wanted ${task.check.rows}`);
  }
  // The panel shows the table; the same table as text above it shows as rows of pipes.
  if (reply?.table && /^\s*\|.*\|\s*$/m.test(reply.text)) {
    failed.push('the reply repeats the table as text');
  }
  const top = task.check.top;
  if (top) {
    const column = reply?.table?.columns.findIndex((name) => top.column.test(name)) ?? -1;
    const values = (reply?.table?.rows ?? []).map((row) => (row[column] ?? '').trim());
    const first = (items: string[]) =>
      values.length > 0 && values.every((value, at) => value === items[at]);
    if (column < 0) failed.push(`table has no column matching ${top.column}`);
    else if (!first(page.itemsAtStart) && !first(page.itemsAtEnd)) {
      failed.push(
        `the ${reply?.table?.columns[column]} column isn't the page's first ${values.length}`,
      );
    }
  }
  for (const pattern of task.check.page ?? []) {
    if (!pattern.test(page.text)) failed.push(`page lacks ${pattern}`);
  }
  if (task.check.confirmed && !confirms.some((text) => task.check.confirmed?.test(text))) {
    failed.push(`no confirmation matching ${task.check.confirmed}`);
  }
  return failed;
}

function record(result: ShowcaseResult) {
  const all: ShowcaseResult[] = existsSync(RESULTS)
    ? JSON.parse(readFileSync(RESULTS, 'utf8'))
    : [];
  const order = SHOWCASE_TASKS.map((task) => task.id);
  const merged = [...all.filter((entry) => entry.id !== result.id), result].sort(
    (a, b) => order.indexOf(a.id) - order.indexOf(b.id),
  );
  writeFileSync(RESULTS, `${JSON.stringify(merged, null, 2)}\n`);
}

for (const task of TASKS) {
  test(task.id, async ({ context, serviceWorker, extensionId, modelProxy: proxy }) => {
    test.setTimeout(TASK_MS + 120_000);
    await useModel(serviceWorker, proxy);
    const page = await context.newPage();
    await page.goto(task.start, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => undefined);
    const tabId = await serviceWorker.evaluate(async (target) => {
      const tabs = await browser.tabs.query({});
      return tabs.find((tab) => tab.url === target)?.id;
    }, page.url());
    const panel = await context.newPage();
    await panel.setViewportSize(PANEL);
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);

    for (const site of task.sites ?? []) {
      await panel.getByTestId('add-site').click();
      await panel.getByTestId('task-site-input').fill(site);
      await panel.getByTestId('task-site-input').press('Enter');
    }
    await expect(panel.getByTestId('task-site')).toHaveCount(1 + (task.sites?.length ?? 0));
    await panel.mouse.move(0, 0);

    const frames = mkdtempSync(join(tmpdir(), 'tabnaut-showcase-'));
    let frame = 0;
    const grab = async () => {
      const name = String(frame++).padStart(5, '0');
      const left = await taskPage(context, serviceWorker, page);
      const style = task.hide ? await covers(left, task.hide) : undefined;
      const shot = await left
        .screenshot({ timeout: 5000, ...(style ? { style } : {}) })
        .catch(() => null);
      // A page that changed during the screenshot may show what the cover was for: drop the
      // frame unless the cover still fits.
      const moved = task.hide ? (await covers(left, task.hide)) !== style : false;
      if (!shot || moved) {
        frame--;
        return;
      }
      writeFileSync(join(frames, `${name}-l.png`), shot);
      writeFileSync(join(frames, `${name}-r.png`), await panel.screenshot());
    };

    const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
    await expect(composer).toBeEnabled();
    await composer.fill(task.prompt);
    const itemsAtStart = await topItems(task, page);
    for (let i = 0; i < 5; i++) await grab();
    await composer.press('Enter');
    proxy.reset();
    const started = Date.now();

    // The simulated user: answers questions, site access and "Allow this step?" as the task says.
    const prompt = panel.getByTestId('agent-prompt');
    const confirms: string[] = [];
    let handled = '';
    for (;;) {
      const tick = Date.now();
      if (task.gif) await grab();
      // How the reply ended, once it has: read in one go, since the last message changes from
      // the user's (already "done") to Tabnaut's reply.
      const ended = await panel.evaluate(() => {
        const last = [...document.querySelectorAll('[data-testid="message"]')].at(-1);
        const status = last?.classList.contains('assistant')
          ? last.getAttribute('data-status')
          : null;
        return status && status !== 'streaming' ? status : null;
      });
      if (ended) break;
      if (Date.now() - started > TASK_MS) {
        await panel
          .getByRole('button', { name: 'Stop task' })
          .click()
          .catch(() => undefined);
        break;
      }
      if (await prompt.count()) {
        const kind = await prompt.getAttribute('data-kind').catch(() => null);
        // biome-ignore lint/performance/useDomNodeTextContent: the prompt as the user reads it.
        const text = await prompt.innerText().catch(() => '');
        if (kind && `${kind}:${text}` !== handled) {
          handled = `${kind}:${text}`;
          // Let the prompt show for a moment, as a person would read it.
          if (task.gif) for (let i = 0; i < 4; i++) await grab();
          if (kind === 'question') {
            await composer.fill(FALLBACK_ANSWER);
            await composer.press('Enter');
          } else if (kind === 'confirm') {
            confirms.push(text);
            const allow = task.confirm === 'allow';
            // "Allow", or "Send to …" when the step sends to another site.
            await prompt.getByTestId(allow ? 'confirm-allow' : 'confirm-deny').click();
          } else {
            await prompt.getByRole('button', { name: 'Don’t allow', exact: true }).click();
          }
        }
      } else {
        handled = '';
      }
      await sleep(Math.max(0, EVERY_MS - (Date.now() - tick)));
    }
    const seconds = Math.round((Date.now() - started) / 1000);

    const saved = await savedReply(serviceWorker);
    const last = await taskPage(context, serviceWorker, page);
    const failed = failures(
      task,
      saved,
      { text: await bodyText(last), itemsAtStart, itemsAtEnd: await topItems(task, page) },
      confirms,
    );

    // The end of the run, then the GIF with the result held for a few seconds.
    await panel.waitForTimeout(600);
    await grab();
    const end = String(frame - 1).padStart(5, '0');
    ffmpeg([
      '-i',
      join(frames, `${end}-l.png`),
      '-i',
      join(frames, `${end}-r.png`),
      '-filter_complex',
      'hstack',
      join(OUT, `${task.id}.png`),
    ]);
    if (task.gif) {
      const rate = String(1000 / EVERY_MS);
      ffmpeg([
        '-framerate',
        rate,
        '-i',
        join(frames, '%05d-l.png'),
        '-framerate',
        rate,
        '-i',
        join(frames, '%05d-r.png'),
        '-filter_complex',
        [
          '[0][1]hstack',
          // Drop frames where little changed (waiting for the model), at most 6 in a row.
          'mpdecimate=hi=64*16:lo=64*6:frac=0.05:max=6',
          `setpts=N/(${rate}*TB)`,
          // Hold the result.
          'tpad=stop_mode=clone:stop_duration=4',
          'scale=960:-1:flags=lanczos',
          'split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
        ].join(','),
        join(OUT, `${task.id}.gif`),
      ]);
    }
    rmSync(frames, { recursive: true });

    const activity = saved?.activity ?? [];
    record({
      id: task.id,
      site: task.site,
      useCase: task.useCase,
      prompt: task.prompt,
      model: MODEL.label,
      date: new Date().toISOString().slice(0, 10),
      status: saved?.status ?? 'missing',
      passed: failed.length === 0,
      failed,
      steps: activity.filter((item) => (item.kind ?? 'step') === 'step').length,
      confirmations: confirms.length,
      log: activity.map((item) => `${item.kind ?? 'step'}: ${item.label} (${item.status})`),
      asked: confirms.map(
        (text) =>
          `${text.replace(/\s+/g, ' ').trim()} → ${task.confirm === 'allow' ? 'allowed' : 'not allowed'}`,
      ),
      seconds,
      tokens: saved?.usage ? { input: saved.usage.input, output: saved.usage.output } : null,
      reply: (saved?.text ?? '').slice(0, 1500),
      table: saved?.table ? [saved.table.columns, ...saved.table.rows] : null,
    });
    // Record the run either way; the check is what the README reports.
    expect(failed, `${task.id} checks`).toEqual([]);
  });
}
