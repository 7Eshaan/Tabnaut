/**
 * The README demo GIF, the store screenshots and the promo tile.
 *
 * Each picture is the task's tab (880 px wide) next to the panel (400 px), as
 * Chrome shows them, which makes the 1280 × 800 the Chrome Web Store asks
 * for. The model is the e2e mock replaying a fixture task's script, slowed
 * down so each step can be seen. The pages are the test fixtures with a
 * stylesheet added, served through a local proxy under readable `.test`
 * names (a `--mode media` build may read those).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { defaultSettings } from '../../src/shared/providers';
import { AGENT_TASKS, type AgentTask } from '../e2e/agent-tasks';
import { type MockLlmServer, startMockLlmServer } from '../e2e/mock-llm-server';
import { builtExtension } from '../e2e/paths';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';

const OUT = fileURLToPath(new URL('../../media', import.meta.url));
const PAGE = { width: 880, height: 800 };
const PANEL = { width: 400, height: 800 };

/** Demo names for the fixture origins (`origin`, `cross`, `third`). */
const NAMES = {
  origin: 'northwind-audio.test',
  cross: 'bayside-electronics.test',
  third: 'cedar-tech.test',
  shop: 'trailhead-outfitters.test',
} as const;

/** Makes the bare fixture pages look like small shops. Added to http pages only. */
const DEMO_CSS = `
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2937; background: #f8fafc; }
  body > header, body > nav { background: #0f766e; color: #fff; padding: 14px 32px; font-size: 18px; }
  body > header a, body > nav a { color: #fff; text-decoration: none; }
  main, body > form, body > section { max-width: 720px; margin: 24px auto; padding: 24px 28px; background: #fff;
    border: 1px solid #e5e7eb; border-radius: 12px; box-shadow: 0 1px 3px rgb(0 0 0 / 6%); }
  h1 { font-size: 26px; margin: 0 0 12px; letter-spacing: -0.3px; }
  table { border-collapse: collapse; margin: 12px 0 18px; min-width: 320px; }
  caption { text-align: left; font-weight: 600; padding-bottom: 6px; }
  th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid #e5e7eb; }
  button, input[type=submit] { font: inherit; padding: 8px 16px; border-radius: 8px; border: 0; background: #0f766e; color: #fff; cursor: pointer; }
  input, select, textarea { font: inherit; padding: 7px 10px; border: 1px solid #cbd5e1; border-radius: 8px; margin: 4px 12px 10px 4px; }
  input[type=checkbox], input[type=radio] { margin: 0 6px 0 0; }
  label { display: inline-block; margin-right: 8px; }
  fieldset { border: 1px solid #e5e7eb; border-radius: 8px; margin: 8px 0 12px; }
`;

const test = base.extend<
  { context: BrowserContext; serviceWorker: Worker; extensionId: string },
  { llm: MockLlmServer; site: FixtureSite; demoProxy: string }
>({
  // An HTTP proxy that sends each demo name to its fixture origin.
  demoProxy: [
    async ({ site }, use) => {
      const targets: Record<string, string> = {
        [NAMES.origin]: site.origin,
        [NAMES.cross]: site.crossOrigin,
        [NAMES.third]: site.thirdOrigin,
        [NAMES.shop]: site.origin,
      };
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://invalid');
        const target = targets[url.hostname];
        if (!target) {
          res.writeHead(502).end(`No demo site for ${url.hostname}`);
          return;
        }
        const upstream = request(
          new URL(url.pathname + url.search, target),
          { method: req.method, headers: { ...req.headers, host: new URL(target).host } },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on('error', () => res.writeHead(502).end());
        req.pipe(upstream);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      await use(`127.0.0.1:${(server.address() as AddressInfo).port}`);
      await new Promise((resolve) => server.close(resolve));
    },
    { scope: 'worker' },
  ],
  site: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const site = await startFixtureSite();
      await use(site);
      await site.close();
    },
    { scope: 'worker' },
  ],
  llm: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
    async ({}, use) => {
      const server = await startMockLlmServer();
      await use(server);
      await server.close();
    },
    { scope: 'worker' },
  ],
  context: async ({ demoProxy }, use) => {
    const extensionPath = builtExtension('chrome-mv3-media');
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      viewport: PAGE,
      colorScheme: 'dark',
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        // Loopback (the mock model) is never proxied.
        `--proxy-server=http://${demoProxy}`,
      ],
    });
    await context.addInitScript((css) => {
      if (location.protocol !== 'http:') return;
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.id = 'demo-css';
        style.textContent = css;
        document.head.append(style);
      });
    }, DEMO_CSS);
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

test.beforeAll(() => mkdirSync(OUT, { recursive: true }));

function task(name: string): AgentTask {
  const found = AGENT_TASKS.find((entry) => entry.name === name);
  if (!found) throw new Error(`No task ${name}`);
  return found;
}

/** A fixture page's address under its demo name. */
function demoUrl(name: keyof typeof NAMES, path: string): string {
  return `http://${NAMES[name]}/${path}`;
}

async function useMockModel(serviceWorker: Worker, llm: MockLlmServer) {
  llm.vars.origin = `http://${NAMES.origin}`;
  llm.vars.cross = `http://${NAMES.cross}`;
  llm.vars.third = `http://${NAMES.third}`;
  const settings = defaultSettings();
  settings.activeProvider = 'openai-compatible';
  // The scripted mock, under a name that doesn't pretend to be a real model.
  settings.providers['openai-compatible'] = {
    apiKey: '',
    model: 'demo-model',
    baseURL: llm.baseURL,
    price: { input: 1000, output: 2000 },
  };
  await serviceWorker.evaluate((value) => browser.storage.local.set({ settings: value }), settings);
}

async function openPanel(
  context: BrowserContext,
  serviceWorker: Worker,
  extensionId: string,
  url: string,
): Promise<{ page: Page; panel: Page }> {
  const page = await context.newPage();
  await page.goto(url);
  const tabId = await serviceWorker.evaluate(async (target) => {
    const tabs = await browser.tabs.query({});
    return tabs.find((tab) => tab.url === target)?.id;
  }, page.url());
  const panel = await context.newPage();
  await panel.setViewportSize(PANEL);
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
  return { page, panel };
}

async function send(panel: Page, prompt: string) {
  const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
  await expect(composer).toBeEnabled();
  await composer.fill(prompt);
  await composer.press('Enter');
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
  const page = context.pages().find((candidate) => candidate.url() === url) ?? fallback;
  // Tabs the extension opens can load before Playwright's init script reaches them.
  if ((await page.locator('#demo-css').count()) === 0) {
    await page.addStyleTag({ content: DEMO_CSS }).catch(() => undefined);
  }
  return page;
}

/** The page and the panel side by side, as one 1280 × 800 PNG. */
async function sideBySide(page: Page, panel: Page, file: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tabnaut-shot-'));
  writeFileSync(join(dir, 'l.png'), await page.screenshot());
  writeFileSync(join(dir, 'r.png'), await panel.screenshot());
  ffmpeg(['-i', join(dir, 'l.png'), '-i', join(dir, 'r.png'), '-filter_complex', 'hstack', file]);
  rmSync(dir, { recursive: true });
}

function ffmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
}

test('demo: comparing three stores in three tabs', async ({
  context,
  serviceWorker,
  extensionId,
  llm,
}) => {
  const compare = task('compare-three-stores');
  await useMockModel(serviceWorker, llm);
  const { page, panel } = await openPanel(
    context,
    serviceWorker,
    extensionId,
    demoUrl('origin', compare.start),
  );
  const frames = mkdtempSync(join(tmpdir(), 'tabnaut-frames-'));
  const every = 250;
  let frame = 0;
  const grab = async () => {
    const name = String(frame++).padStart(4, '0');
    const left = await taskPage(context, serviceWorker, page);
    writeFileSync(join(frames, `${name}-l.png`), await left.screenshot());
    writeFileSync(join(frames, `${name}-r.png`), await panel.screenshot());
  };

  // The task's sites: the shop it starts on, plus the other two, added as the user would.
  for (const name of ['cross', 'third'] as const) {
    await panel.getByTestId('add-site').click();
    await panel.getByTestId('task-site-input').fill(NAMES[name]);
    await panel.getByTestId('task-site-input').press('Enter');
  }
  await expect(panel.getByTestId('task-site')).toHaveCount(3);
  // Move the pointer off the chips, so nothing shows as hovered.
  await panel.mouse.move(0, 0);
  // A still moment before the task, the task at a pace a person can follow, then the result.
  for (let i = 0; i < 6; i++) await grab();
  await send(panel, compare.prompt);
  llm.pace.delayMs = 1500;
  const reply = panel.getByTestId('message').last();
  // The reply comes a moment after the user's message, which reads "done" too.
  const running = async () =>
    !(await reply.getAttribute('class'))?.includes('assistant') ||
    (await reply.getAttribute('data-status')) === 'streaming';
  while (await running()) {
    const started = Date.now();
    await grab();
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, every - (Date.now() - started))),
    );
  }
  llm.pace.delayMs = 0;
  await expect(panel.getByTestId('result-table')).toBeVisible();
  const last = frame;
  await grab();
  await sideBySide(
    await taskPage(context, serviceWorker, page),
    panel,
    join(OUT, 'screenshot-compare.png'),
  );
  // Hold the result on screen for a few seconds.
  for (let i = 0; i < 14; i++) {
    const name = String(frame++).padStart(4, '0');
    const from = String(last).padStart(4, '0');
    for (const side of ['l', 'r']) {
      writeFileSync(
        join(frames, `${name}-${side}.png`),
        readFileSync(join(frames, `${from}-${side}.png`)),
      );
    }
  }

  const rate = String(1000 / every);
  ffmpeg([
    '-framerate',
    rate,
    '-i',
    join(frames, '%04d-l.png'),
    '-framerate',
    rate,
    '-i',
    join(frames, '%04d-r.png'),
    '-filter_complex',
    '[0][1]hstack,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
    join(OUT, 'demo.gif'),
  ]);
  rmSync(frames, { recursive: true });
});

test('screenshot: a risky step waits for your OK', async ({
  context,
  serviceWorker,
  extensionId,
  llm,
}) => {
  const signup = task('react-signup');
  await useMockModel(serviceWorker, llm);
  const { page, panel } = await openPanel(
    context,
    serviceWorker,
    extensionId,
    demoUrl('shop', signup.start),
  );
  await send(panel, signup.prompt);
  const prompt = panel.getByTestId('agent-prompt');
  await expect(prompt).toHaveAttribute('data-kind', 'confirm');
  await sideBySide(page, panel, join(OUT, 'screenshot-confirm.png'));
  await prompt.getByRole('button', { name: 'Don’t allow' }).click();
});

test('screenshot: what Tabnaut sees on a page', async ({
  context,
  serviceWorker,
  extensionId,
  llm,
}) => {
  await useMockModel(serviceWorker, llm);
  const { page, panel } = await openPanel(
    context,
    serviceWorker,
    extensionId,
    demoUrl('shop', 'shop.html'),
  );
  await panel.getByRole('button', { name: 'Inspect page' }).click();
  await expect(panel.getByTestId('inspector-stats')).toContainText('tokens');
  await sideBySide(page, panel, join(OUT, 'screenshot-inspector.png'));
});

test('screenshot: settings', async ({ context, extensionId }) => {
  const options = await context.newPage();
  await options.setViewportSize({ width: 1280, height: 800 });
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await expect(options.getByRole('heading', { name: 'Tabnaut settings' })).toBeVisible();
  await options.screenshot({ path: join(OUT, 'screenshot-settings.png') });
});

test('store promo tile', async ({ context }) => {
  const icon = readFileSync(fileURLToPath(new URL('../../public/icon/128.png', import.meta.url)));
  const tile = await context.newPage();
  await tile.setViewportSize({ width: 440, height: 280 });
  await tile.setContent(`<!doctype html>
    <style>
      html, body { margin: 0; background: #0f172a; }
      .tile { width: 440px; height: 280px; box-sizing: border-box; padding: 0 32px; display: flex;
        align-items: center; gap: 20px; font-family: system-ui, sans-serif; color: #fff;
        background: linear-gradient(135deg, #0f172a, #1e3a8a); }
      .name { font-size: 38px; font-weight: 700; letter-spacing: -0.5px; }
      .line { font-size: 16px; line-height: 1.4; margin-top: 6px; opacity: 0.9; }
    </style>
    <div class="tile">
      <img src="data:image/png;base64,${icon.toString('base64')}" width="92" height="92" alt="">
      <div>
        <div class="name">Tabnaut</div>
        <div class="line">A browser agent that works through your tabs, with you in control.</div>
      </div>
    </div>`);
  await tile.locator('.tile').screenshot({ path: join(OUT, 'promo-tile.png') });
});
