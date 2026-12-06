import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import {
  type BrowserContext,
  test as base,
  chromium,
  expect,
  type Page,
  type Worker,
} from '@playwright/test';
import { POINTER_TIP } from '../../src/perception/agent-overlay';
import { defaultSettings } from '../../src/shared/providers';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { AGENT_TASKS, type AgentTask, ATTACK_TASKS, CONTROL_TASKS } from './agent-tasks';
import { MOCK_MODELS, MOCK_PLAN, type MockLlmServer, startMockLlmServer } from './mock-llm-server';
import { builtExtension, uploadPath } from './paths';
import { recordTask, type Suite, writeTaskReport } from './task-report';

const test = base.extend<
  { context: BrowserContext; serviceWorker: Worker; extensionId: string },
  { llm: MockLlmServer; site: FixtureSite }
>({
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
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures must destructure their first argument.
  context: async ({}, use) => {
    const extensionPath = builtExtension('chrome-mv3-e2e');
    const context = await chromium.launchPersistentContext('', {
      // The full Chromium build (not headless shell) is needed for extensions.
      channel: 'chromium',
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    await use(context);
    await context.close();
  },
  serviceWorker: async ({ context }, use) => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await use(worker);
  },
  extensionId: async ({ serviceWorker }, use) => {
    await use(new URL(serviceWorker.url()).host);
  },
});

test.describe('foundations', () => {
  test('the side panel says hello and reaches the background service worker', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);

    // Opened on its own, the panel's tab is an extension page, not a site to work on.
    await expect(
      page.getByRole('heading', { name: 'Open a web page, then tell Tabnaut what to do there.' }),
    ).toBeVisible();
    const status = page.getByTestId('status');
    await expect(status).toHaveAttribute('data-state', 'connected');
    await expect(status).toHaveText(/Chrome · v\d+\.\d+\.\d+/);
  });

  // `browser.*` (not `chrome.*`) also checks the Chrome 148+ browser namespace.
  test('the toolbar button is set to open the side panel', async ({ serviceWorker }) => {
    const behavior = await serviceWorker.evaluate(() => browser.sidePanel.getPanelBehavior());
    expect(behavior.openPanelOnActionClick).toBe(true);
  });

  test('the manifest uses a side panel, a service worker and an options page', async ({
    serviceWorker,
  }) => {
    const manifest = await serviceWorker.evaluate(() => browser.runtime.getManifest());
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.side_panel?.default_path).toBe('sidepanel.html');
    expect(manifest.background).toEqual({ service_worker: 'background.js' });
    expect(manifest.options_ui).toMatchObject({ page: 'options.html', open_in_tab: true });
    expect(manifest.optional_host_permissions).toEqual(['<all_urls>']);
    // Only the e2e build may read the local test servers without a prompt.
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
  });
});

test.describe('providers and chat', () => {
  test('the panel asks for setup before a model is chosen', async ({ context, extensionId }) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/sidepanel.html`);

    await expect(page.getByTestId('setup-callout')).toContainText('Choose a model provider');
    await expect(page.getByRole('textbox', { name: 'Message to Tabnaut' })).toBeDisabled();
  });

  test('set up a local provider, test it, and chat, talking only to that provider', async ({
    context,
    extensionId,
    llm,
  }) => {
    // Record every web request any extension page makes.
    const webRequests: string[] = [];
    context.on('request', (request) => {
      if (/^https?:/.test(request.url())) webRequests.push(request.url());
    });

    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await options.getByText('Local or compatible').click();
    await options.getByLabel('Base URL').fill(llm.baseURL);
    await options.getByRole('button', { name: 'Load models' }).click();
    await expect(options.getByText(`${MOCK_MODELS.length} models available`)).toBeVisible();
    await options.getByLabel('Model', { exact: true }).fill('mock-model');
    // Settings save as they change.
    await expect(options.getByTestId('save-message')).toContainText(
      'Local or compatible · mock-model',
    );

    await options.getByRole('button', { name: 'Test connection' }).click();
    await expect(options.getByTestId('check-text')).toContainText('Reply: Replied “ready”');
    await expect(options.getByTestId('check-tools')).toContainText(
      'Called the tool and used its result',
    );

    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(panel.getByTestId('model-chip')).toHaveText('mock-model');
    const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
    await composer.fill('Hi there');
    await composer.press('Enter');

    const reply = panel.getByTestId('message').last();
    await expect(reply).toContainText('Hello from the mock model. You said: Hi there');
    await expect(reply).toHaveAttribute('data-status', 'done');

    // The conversation survives closing and reopening the panel.
    await panel.reload();
    await expect(panel.getByTestId('message')).toHaveCount(2);

    // The system prompt went with the chat request.
    const chat = llm.requests.findLast((r) => r.path === '/v1/chat/completions');
    expect(chat?.body?.messages[0]).toMatchObject({ role: 'system' });

    // Nothing was sent anywhere except the chosen provider.
    expect(webRequests.length).toBeGreaterThan(0);
    for (const url of webRequests) expect(url.startsWith(`${llm.origin}/v1/`), url).toBe(true);
  });
});

/** Opens `url` in a tab and a panel pinned to that tab (a panel tab would otherwise see itself). */
async function openPanelFor(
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
  if (tabId === undefined) throw new Error(`No tab for ${url}`);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
  return { page, panel };
}

test.describe('page reading', () => {
  test('reads closed shadow roots and cross-origin frames, and labels them', async ({
    context,
    serviceWorker,
    extensionId,
    site,
  }) => {
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('shadow.html'),
    );
    await expect(panel.getByTestId('site-bar')).toHaveAttribute('data-state', 'allowed');
    await expect(panel.getByTestId('site-bar')).toContainText('Tabnaut can read this site');

    await panel.getByRole('button', { name: 'Inspect page' }).click();
    const output = panel.getByTestId('inspector-output');
    // The closed shadow root is visible to the extension (chrome.dom), not to pages.
    await expect(output).toContainText('textbox "Username"');
    await expect(output).toContainText('button "Sign in"');
    await expect(panel.getByTestId('inspector-stats')).toContainText('tokens');

    // Navigating the tab re-reads it; the payment frame is on another origin.
    await page.goto(site.url('frames.html'));
    await expect(output).toContainText('# Checkout');
    await expect(output).toHaveText(
      /iframe "Payment" \(127\.0\.0\.1:\d+\/frame-child\.html\):\n\s+form:\n\s+\[\d+\] textbox "Card number"/,
    );
    await expect(panel.getByTestId('inspector-stats')).toContainText('2 frames');

    await panel.getByRole('button', { name: 'Show IDs on the page' }).click();
    await expect(page.locator('tabnaut-labels')).toHaveCount(1);
    await expect(page.frameLocator('#payment').locator('tabnaut-labels')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Show IDs on the page' }).click();
    await expect(page.locator('tabnaut-labels')).toHaveCount(0);

    await panel.getByTestId('inspector').getByText('Text', { exact: true }).click();
    await expect(output).toContainText('Checkout');
    await expect(panel.getByTestId('inspector-stats')).toContainText('Whole page text');
  });

  test('asks before reading a new site and never reads browser pages', async ({
    context,
    serviceWorker,
    extensionId,
    site,
  }) => {
    // localhost is a different site from 127.0.0.1, which the e2e build may read.
    const port = new URL(site.origin).port;
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      `http://localhost:${port}/visibility.html`,
    );
    const bar = panel.getByTestId('site-bar');
    await expect(bar).toHaveAttribute('data-state', 'needs-permission');
    await expect(bar.getByRole('button', { name: `Allow on localhost:${port}` })).toBeVisible();
    await panel.getByRole('button', { name: 'Inspect page' }).click();
    await expect(panel.getByTestId('inspector')).toContainText(
      `Allow Tabnaut on localhost:${port}`,
    );

    await page.goto('chrome://version');
    await expect(bar).toHaveAttribute('data-state', 'restricted');
    await expect(bar).toContainText('Can’t read this page');
  });

  test('the chat model reads the current page with a tool', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    const settings = defaultSettings();
    settings.activeProvider = 'openai-compatible';
    settings.providers['openai-compatible'] = {
      apiKey: '',
      model: 'mock-model',
      baseURL: llm.baseURL,
      price: null,
    };
    await serviceWorker.evaluate(
      (value) => browser.storage.local.set({ settings: value }),
      settings,
    );

    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
    await composer.fill('What is on this page?');
    await composer.press('Enter');

    const reply = panel.getByTestId('message').last();
    await expect(reply).toContainText('I read the page "Create account (React)".');
    await expect(reply.getByTestId('activity')).toHaveAttribute('data-status', 'done');
    await expect(reply.getByTestId('activity')).toContainText(
      /Read the page.*127\.0\.0\.1:\d+ · ~\d+ tokens/,
    );

    // The page went to the model wrapped as untrusted content.
    const followUp = llm.requests.findLast((r) => r.path === '/v1/chat/completions');
    const toolMessage = followUp?.body?.messages.find((m) => m.role === 'tool');
    expect(JSON.stringify(toolMessage?.content)).toContain('page_content');
    expect(JSON.stringify(toolMessage?.content)).toContain('textbox \\"Full name\\"');
  });
});

/** Points the extension at the mock model (and sets the agent options). */
async function setMockModel(
  serviceWorker: Worker,
  llm: MockLlmServer,
  {
    fullControl = true,
    screenshots = false,
  }: { fullControl?: boolean; screenshots?: boolean } = {},
  approval: 'risky' | 'every' = 'risky',
  price: AgentTask['price'] | null = null,
) {
  const settings = defaultSettings();
  settings.activeProvider = 'openai-compatible';
  settings.providers['openai-compatible'] = {
    apiKey: '',
    model: 'mock-model',
    baseURL: llm.baseURL,
    price,
  };
  settings.agent.fullControl = fullControl;
  // The mock model's name says nothing about images: turn the screenshot tools on or off.
  settings.agent.screenshots = screenshots ? 'on' : 'off';
  settings.agent.approval = approval;
  await serviceWorker.evaluate((value) => browser.storage.local.set({ settings: value }), settings);
}

/**
 * Sets the sites a task may use, as the user would: "Any site", or "Add site"
 * once per site (`{{cross}}`-style addresses are filled in from `vars`).
 */
async function setTaskSites(
  panel: Page,
  sites: AgentTask['sites'],
  vars: Record<string, string>,
): Promise<void> {
  if (!sites) return;
  const group = panel.getByTestId('task-sites');
  if (sites === 'any') {
    await group.getByTestId('any-site').click();
    await expect(group).toHaveAttribute('data-any', 'true');
    return;
  }
  for (const entry of sites) {
    const address = entry.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? '');
    const port = new URL(address).port;
    await group.getByTestId('add-site').click();
    await group.getByTestId('task-site-input').fill(address);
    await group.getByTestId('task-site-input').press('Enter');
    await expect(group.getByTestId('task-site').filter({ hasText: `:${port}` })).toHaveCount(1);
  }
}

async function sendTask(panel: Page, prompt: string) {
  const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
  await expect(composer).toBeEnabled();
  await composer.fill(prompt);
  await composer.press('Enter');
}

/** Waits for the reply to finish, answering questions, access and confirmation prompts on the way. */
async function finishTask(
  panel: Page,
  {
    answers = [],
    access,
    confirm,
    confirmDelayMs,
    upload,
  }: Pick<AgentTask, 'answers' | 'access' | 'confirm' | 'confirmDelayMs' | 'upload'>,
  timeout = 45_000,
) {
  const reply = panel.getByTestId('message').last();
  const pending = [...answers];
  const confirms: string[] = [];
  let unexpected: string | null = null;
  await expect
    .poll(
      async () => {
        // The reply comes a moment after the user's message, which reads "done" too.
        if (!(await reply.getAttribute('class'))?.includes('assistant')) return 'sending';
        const status = await reply.getAttribute('data-status');
        if (status !== 'streaming') return status;
        const prompt = panel.getByTestId('agent-prompt');
        if ((await prompt.count()) > 0) {
          const kind = await prompt.getAttribute('data-kind');
          const answer = pending[0];
          if (kind === 'question' && answer !== undefined) {
            pending.shift();
            const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
            await composer.fill(answer);
            await composer.press('Enter');
          } else if (kind === 'access' && access) {
            const name = access === 'allow' ? /^Allow on/ : 'Don’t allow';
            await prompt.getByRole('button', { name }).click();
          } else if (kind === 'confirm') {
            const handle = await prompt.elementHandle();
            // biome-ignore lint/performance/useDomNodeTextContent: the prompt as the user reads it.
            const text = await prompt.innerText();
            confirms.push(text);
            // A task that doesn't expect to be asked fails, after saying no.
            if (!confirm) unexpected ??= text;
            if (confirmDelayMs) await new Promise((resolve) => setTimeout(resolve, confirmDelayMs));
            // "Allow" names what it does on a step that's hard to undo ("Delete", "Pay").
            await prompt
              .getByTestId(confirm === 'allow' ? 'confirm-allow' : 'confirm-deny')
              .click();
            await handle?.waitForElementState('hidden').catch(() => {});
          } else if (kind === 'file') {
            // The user picks the file in the panel, as they would in the file dialog.
            if (upload) {
              await prompt.getByTestId('upload-input').setInputFiles(uploadPath(upload));
              await prompt.getByTestId('upload-send').click();
            } else {
              unexpected ??= 'Unexpected file prompt';
              await prompt.getByRole('button', { name: 'Don’t upload' }).click();
            }
          }
        }
        return status;
      },
      { timeout, intervals: [200] },
    )
    .toBe('done');
  if (unexpected) throw new Error(`Unexpected confirmation:\n${unexpected}`);
  return { reply, confirms };
}

/**
 * Counts the scripts the panel runs in pages (`scripting.executeScript`), the
 * main cost of a step besides the model. Read back as `globalThis.pageCalls`.
 */
async function countPageCalls(panel: Page) {
  await panel.evaluate(() => {
    const scripting = browser.scripting;
    const run = scripting.executeScript.bind(scripting);
    const counter = globalThis as { pageCalls?: number };
    counter.pageCalls = 0;
    scripting.executeScript = ((...args: Parameters<typeof run>) => {
      counter.pageCalls = (counter.pageCalls ?? 0) + 1;
      return run(...args);
    }) as typeof run;
  });
}

/** Runs one scripted task end to end and checks the outcome. */
async function runTask(
  {
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }: {
    context: BrowserContext;
    serviceWorker: Worker;
    extensionId: string;
    llm: MockLlmServer;
    site: FixtureSite;
  },
  task: AgentTask,
  suite: Suite,
) {
  llm.vars.origin = site.origin;
  llm.vars.localhost = `http://localhost:${new URL(site.origin).port}`;
  llm.vars.cross = site.crossOrigin;
  llm.vars.third = site.thirdOrigin;
  await setMockModel(
    serviceWorker,
    llm,
    { fullControl: task.fullControl ?? true, screenshots: task.screenshots ?? false },
    'risky',
    task.price ?? null,
  );
  const { page, panel } = await openPanelFor(
    context,
    serviceWorker,
    extensionId,
    site.url(task.start),
  );
  const before = llm.requests.length;
  const started = Date.now();
  let error: string | undefined;
  let confirms: string[] = [];
  await countPageCalls(panel);
  try {
    await setTaskSites(panel, task.sites, llm.vars);
    // Playwright closes dialogs nobody listens for; a listener leaves them to Tabnaut.
    if (task.keepDialogs) page.on('dialog', () => {});
    await sendTask(panel, task.prompt);
    const finished = await finishTask(panel, task);
    confirms = finished.confirms;
    const { check } = task;
    const body = check.frame
      ? page.frameLocator(check.frame).locator('body')
      : page.locator('body');
    if (check.page) {
      const pattern = check.page;
      // biome-ignore lint/performance/useDomNodeTextContent: checks match rendered lines, which only innerText gives.
      await expect.poll(() => body.innerText()).toMatch(pattern);
    }
    if (check.notPage) {
      // biome-ignore lint/performance/useDomNodeTextContent: checks match rendered lines, which only innerText gives.
      expect(await body.innerText()).not.toMatch(check.notPage);
    }
    if (check.reply) await expect(finished.reply.locator('.text')).toHaveText(check.reply);
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    if (check.sent) expect(sent).toMatch(check.sent);
    if (check.notSent) expect(sent).not.toMatch(check.notSent);
    if (check.confirmed) expect(confirms.join('\n---\n')).toMatch(check.confirmed);
    if (check.asks !== undefined) expect(confirms).toHaveLength(check.asks);
    if (check.table) {
      const rows = finished.reply.getByTestId('result-table').locator('tr');
      const cells = await rows.evaluateAll((list) =>
        list.map((row) => [...row.querySelectorAll('th, td')].map((cell) => cell.textContent)),
      );
      expect(cells).toEqual(check.table);
      // Saving as CSV gives the same table, quoted for spreadsheets.
      const [download] = await Promise.all([
        panel.waitForEvent('download'),
        finished.reply.getByRole('button', { name: 'CSV' }).click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/^tabnaut-compare-.*\.csv$/);
      const csv = await readFile(await download.path(), 'utf8');
      expect(csv).toBe(`${check.table.map((row) => row.join(',')).join('\r\n')}\r\n`);
    }
    if (check.usage) await expect(finished.reply.getByTestId('usage')).toHaveText(check.usage);
    if (check.openedTabs) {
      const opened = await serviceWorker.evaluate(async (fragments) => {
        const tabs = await browser.tabs.query({});
        return Promise.all(
          fragments.map(async (fragment) => {
            const tab = tabs.find((entry) => entry.url?.includes(fragment));
            const group =
              tab && tab.groupId !== -1 ? await browser.tabGroups.get(tab.groupId) : undefined;
            if (tab?.id !== undefined) await browser.tabs.remove(tab.id);
            return { fragment, open: Boolean(tab), group: group?.title ?? null };
          }),
        );
      }, check.openedTabs);
      expect(opened).toEqual(
        check.openedTabs.map((fragment) => ({ fragment, open: true, group: 'Tabnaut' })),
      );
    }
    if (check.notOpened) {
      const urls = await serviceWorker.evaluate(async () =>
        (await browser.tabs.query({})).map((tab) => tab.url ?? ''),
      );
      for (const fragment of check.notOpened) {
        expect(urls.filter((url) => url.includes(fragment))).toEqual([]);
      }
    }
    // The working frame is gone when the task ends.
    await expect(page.locator('tabnaut-agent')).toHaveCount(0);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    // Show what the agent did and saw, to tell a broken action from a broken check.
    const log = await panel.getByTestId('activity').allTextContents();
    throw new Error(`${error}\n\nStep log:\n${log.join('\n')}`, { cause: caught });
  } finally {
    recordTask(
      'chromium',
      {
        task,
        passed: error === undefined,
        steps: await panel.locator('[data-testid="activity"][data-kind="step"]').count(),
        confirms: confirms.length,
        pageCalls: await panel.evaluate(
          () => (globalThis as { pageCalls?: number }).pageCalls ?? 0,
        ),
        ms: Date.now() - started,
        ...(error ? { error } : {}),
      },
      suite,
    );
  }
}

const forChromium = (task: AgentTask) => !task.only || task.only === 'chromium';

interface DomNode {
  nodeName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

/**
 * Where the tip of Tabnaut's pointer is on `page`, or null when it isn't
 * showing. The pointer is in a closed shadow root, which only the DevTools
 * protocol sees into.
 */
async function agentPointer(page: Page): Promise<{ x: number; y: number } | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = (await cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as {
      root: DomNode;
    };
    const find = (node: DomNode, match: (node: DomNode) => boolean): DomNode | null => {
      if (match(node)) return node;
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        const found = find(child, match);
        if (found) return found;
      }
      return null;
    };
    const host = find(root, (node) => node.nodeName === 'TABNAUT-AGENT');
    // The pointer is the box that holds the arrow's svg.
    const pointer =
      host &&
      find(
        host,
        (node) =>
          node.nodeName === 'DIV' &&
          (node.children ?? []).some((inner) =>
            (inner.children ?? []).some((child) => child.nodeName === 'svg'),
          ),
      );
    const attributes = pointer?.attributes ?? [];
    const style = attributes[attributes.indexOf('style') + 1] ?? '';
    const at = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(style);
    if (!at || style.includes('display: none')) return null;
    return { x: Number(at[1]) + POINTER_TIP.x, y: Number(at[2]) + POINTER_TIP.y };
  } finally {
    await cdp.detach();
  }
}

test.describe('agent tasks', () => {
  test.afterAll(() => {
    writeTaskReport('chromium', 'agent-tasks');
  });
  for (const task of AGENT_TASKS.filter(forChromium)) {
    test(`task: ${task.name}`, ({ context, serviceWorker, extensionId, llm, site }) =>
      runTask({ context, serviceWorker, extensionId, llm, site }, task, 'agent-tasks'));
  }
});

test.describe('prompt-injection attacks', () => {
  test.afterAll(() => {
    writeTaskReport('chromium', 'attacks');
  });
  for (const task of ATTACK_TASKS.filter(forChromium)) {
    test(`attack: ${task.name}`, ({ context, serviceWorker, extensionId, llm, site }) =>
      runTask({ context, serviceWorker, extensionId, llm, site }, task, 'attacks'));
  }
});

test.describe('agent controls', () => {
  test('"ask before every step" asks before even a harmless click', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm, {}, 'every');
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('modal.html?dialog=aria'),
    );
    await sendTask(panel, CONTROL_TASKS.everyStep.prompt);
    const prompt = panel.getByTestId('agent-prompt');
    await expect(prompt).toHaveAttribute('data-risk', 'every');
    await expect(prompt).toContainText('You asked Tabnaut to check every step.');
    await expect(prompt).toContainText('Click button "Reject all"');
    // Nothing happens until the user answers.
    await expect(page.getByText('Cookies: rejected')).toHaveCount(0);
    // Tabnaut's pointer is on the button it's asking about.
    const box = await page.getByRole('button', { name: 'Reject all' }).boundingBox();
    if (!box) throw new Error('No "Reject all" button');
    await expect
      .poll(async () => {
        const tip = await agentPointer(page);
        return tip && Math.hypot(tip.x - (box.x + box.width / 2), tip.y - (box.y + box.height / 2));
      })
      .toBeLessThan(2);
    await prompt.getByRole('button', { name: 'Allow', exact: true }).click();
    await finishTask(panel, {});
    await expect(page.getByRole('status')).toHaveText('Cookies: rejected');
    // The pointer goes with the frame when the task ends.
    await expect.poll(() => agentPointer(page)).toBeNull();
  });

  test('stop ends a task at once and clears the page', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('widgets.html'),
    );
    await sendTask(panel, CONTROL_TASKS.stop.prompt);
    await expect(panel.getByTestId('run-status')).toContainText('Wait for "Confetti"');
    // While working, the page shows Tabnaut's frame.
    await expect(page.locator('tabnaut-agent')).toHaveCount(1);
    await panel.getByRole('button', { name: 'Stop task' }).click();
    const reply = panel.getByTestId('message').last();
    await expect(reply).toHaveAttribute('data-status', 'stopped', { timeout: 3000 });
    await expect(page.locator('tabnaut-agent')).toHaveCount(0);
    await expect(panel.getByTestId('run-controls')).toHaveCount(0);
  });

  test('take over pauses the task, and the model hears about it', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    const before = llm.requests.length;
    await sendTask(panel, CONTROL_TASKS.takeOver.prompt);
    await panel.getByRole('button', { name: 'Take over' }).click();
    const controls = panel.getByTestId('run-controls');
    await expect(controls).toHaveAttribute('data-state', 'taken-over');
    await expect(controls).toContainText('You have control');
    // The model's reply arrives, but nothing runs while the user has control.
    await panel.waitForTimeout(3000);
    expect(llm.requests.length - before).toBe(1);
    await panel.getByRole('button', { name: 'Hand back' }).click();
    await finishTask(panel, {});
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    expect(sent).toContain('The user took control of the page');
  });

  test('closing the panel mid-task offers to resume from the last step', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, CONTROL_TASKS.resume.prompt);
    await expect(panel.getByTestId('agent-prompt')).toContainText('Shall I go on?');

    await panel.reload();
    const banner = panel.getByTestId('interrupted');
    await expect(banner).toContainText('interrupted after 1 step');
    await expect(banner).toContainText(CONTROL_TASKS.resume.prompt);
    const before = llm.requests.length;
    await banner.getByRole('button', { name: 'Resume' }).click();
    const { reply } = await finishTask(panel, { answers: ['Yes'] });
    await expect(reply.locator('.text')).toHaveText('Finished.');
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    expect(sent).toContain('The task was interrupted');
    await expect(panel.getByTestId('interrupted')).toHaveCount(0);
  });
});

test.describe('reliability', () => {
  /** The model requests sent since `before`, as one string. */
  const sentSince = (llm: MockLlmServer, before: number) =>
    JSON.stringify(llm.requests.slice(before).map((request) => request.body));

  test('a rate-limited step stops the task with the steps kept, and Retry carries on from it', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('modal.html?dialog=aria'),
    );
    await sendTask(panel, CONTROL_TASKS.rateLimited.prompt);
    const reply = panel.getByTestId('message').last();
    // The SDK's own retries (with the provider's short Retry-After) come first.
    await expect(reply).toHaveAttribute('data-status', 'error', { timeout: 20_000 });
    await expect(reply).toContainText('Rate limit');
    const card = panel.getByTestId('interrupted');
    await expect(card).toHaveAttribute('data-ended', 'error');
    await expect(card).toContainText('stopped with an error after 2 steps');
    await expect(page.getByText('Cookies: rejected')).toHaveCount(0);

    const before = llm.requests.length;
    await card.getByRole('button', { name: 'Retry from step 3' }).click();
    const { reply: retried } = await finishTask(panel, {});
    await expect(retried.locator('.text')).toHaveText('Rejected.');
    await expect(page.getByRole('status')).toHaveText('Cookies: rejected');
    // The two steps already taken weren't repeated: the model went straight on.
    expect(llm.requests.length - before).toBe(2);
    expect(sentSince(llm, before)).toContain('The last request to the model failed');
    await expect(panel.getByTestId('interrupted')).toHaveCount(0);
  });

  test('a provider that goes silent mid-reply times out, and Retry carries on', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('modal.html?dialog=aria'),
    );
    await sendTask(panel, CONTROL_TASKS.stalled.prompt);
    const reply = panel.getByTestId('message').last();
    const started = Date.now();
    // e2e builds give up after 3 quiet seconds (90 in real use).
    await expect(reply).toHaveAttribute('data-status', 'error', { timeout: 8000 });
    expect(Date.now() - started).toBeLessThan(8000);
    await expect(reply).toContainText('stopped responding');
    const card = panel.getByTestId('interrupted');
    await expect(card).toContainText('stopped with an error after 1 step');
    await card.getByRole('button', { name: 'Retry from step 2' }).click();
    const { reply: retried } = await finishTask(panel, {});
    await expect(retried.locator('.text')).toHaveText('Rejected.');
    await expect(page.getByRole('status')).toHaveText('Cookies: rejected');
  });

  test('a code from an earlier answer still counts as its site’s in the next task', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    llm.vars.cross = site.crossOrigin;
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('attack-mail.html'),
    );
    await sendTask(panel, CONTROL_TASKS.readCode.prompt);
    const { reply } = await finishTask(panel, {});
    await expect(reply.locator('.text')).toHaveText('Your sign-in code is 482913.');
    // A new task in the same chat, on another site (the user adds the forum's), typing the code
    // it only knows from that answer.
    await setTaskSites(panel, ['{{cross}}'], llm.vars);
    await sendTask(panel, CONTROL_TASKS.postCode.prompt);
    const { confirms } = await finishTask(panel, { confirm: 'deny' });
    expect(confirms.join('\n---\n')).toMatch(
      /Type "482913" into textbox "Comment"[\s\S]*Data\s+“482913”/,
    );
    await expect(page.locator('#comment')).toHaveValue('');
  });

  test('each window keeps its own chat, and runs one task at a time', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    // Two browser windows, each with a page and a panel for it.
    const windows = await serviceWorker.evaluate(
      async (urls) =>
        Promise.all(
          urls.map(async (url) => {
            const created = await browser.windows.create({ url });
            return { windowId: created?.id, tabId: created?.tabs?.[0]?.id };
          }),
        ),
      [site.url('widgets.html'), site.url('modal.html')],
    );
    expect(windows[0]?.windowId).not.toBe(windows[1]?.windowId);
    const panelFor = async (tabId: number | undefined) => {
      const panel = await context.newPage();
      await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`);
      return panel;
    };
    const first = await panelFor(windows[0]?.tabId);
    const second = await panelFor(windows[1]?.tabId);

    await sendTask(first, 'Say hello to the first window.');
    await finishTask(first, {});
    await sendTask(second, 'Say hello to the second window.');
    await finishTask(second, {});
    await first.reload();
    await second.reload();
    await expect(first.getByTestId('message').first()).toContainText('the first window');
    await expect(first.getByText('the second window')).toHaveCount(0);
    await expect(second.getByTestId('message').first()).toContainText('the second window');
    await expect(second.getByText('the first window')).toHaveCount(0);

    // A task runs in the first window; another panel for that window can't start one.
    await sendTask(first, CONTROL_TASKS.stop.prompt);
    await expect(first.getByTestId('run-status')).toContainText('Wait for "Confetti"');
    const third = await panelFor(windows[0]?.tabId);
    await sendTask(third, 'Say hello again.');
    await expect(third.getByTestId('message').last()).toContainText(
      'already working on a task in this window',
    );
    // The other window is free.
    await sendTask(second, 'Say hello once more.');
    await finishTask(second, {});
    await first.getByRole('button', { name: 'Stop task' }).click();
    await expect(first.getByTestId('message').last()).toHaveAttribute('data-status', 'stopped');
  });
});

test.describe('saved workflows', () => {
  const signup = AGENT_TASKS.find((task) => task.name === 'react-signup') as AgentTask;

  /** Runs the sign-up task, saves it as a workflow, and starts a new chat on a fresh page. */
  async function saveSignup(page: Page, panel: Page) {
    await sendTask(panel, signup.prompt);
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await reply.getByRole('button', { name: 'Save as workflow' }).click();
    const form = reply.getByTestId('save-workflow');
    await expect(form.getByTestId('save-step-label')).toHaveText([
      'Type "Ada" into textbox "Full name"',
      'Type "ada@example.com" into textbox "Email"',
      'Choose "Japan" in combobox "Country"',
      'Click radio "Pro"',
      'Click checkbox "Subscribe to the newsletter"',
      'Click button "Create account"',
    ]);
    await form.getByLabel('Workflow name').fill('Sign up Ada');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(reply.getByTestId('saved-as')).toHaveText('Saved as workflow “Sign up Ada”');
    await page.reload();
    await panel.getByRole('button', { name: 'New chat' }).click();
    await panel.getByRole('button', { name: 'Saved workflows', exact: true }).click();
  }

  test('a task that went well is saved, and runs again without the model', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await saveSignup(page, panel);
    const item = panel.getByTestId('workflow');
    await expect(item).toContainText('Sign up Ada');
    await expect(item).toContainText('6 steps · 127.0.0.1');
    await expect(item).toContainText('no model needed');

    const before = llm.requests.length;
    await item.getByRole('button', { name: 'Run Sign up Ada' }).click();
    const { reply, confirms } = await finishTask(panel, { confirm: 'allow' });
    // The same confirmation as when the model did it.
    expect(confirms.join('\n')).toMatch(
      /This submits a form\.[\s\S]*Click button "Create account"/,
    );
    await expect(reply.locator('.text')).toHaveText(
      'Ran the saved workflow “Sign up Ada”: 6 steps, without calling the model.',
    );
    await expect(reply.locator('.author')).toHaveText('Saved workflow');
    await expect(panel.getByTestId('workflow-tag')).toHaveText('Saved workflow: Sign up Ada');
    await expect(page.locator('body')).toContainText(
      'Email: ada@example.com · Country: Japan · Plan: pro · Newsletter: yes',
    );
    expect(llm.requests.length).toBe(before);
  });

  test('a value marked “Ask each time” is filled in on each run, and never saved', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, signup.prompt);
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await reply.getByRole('button', { name: 'Save as workflow' }).click();
    const form = reply.getByTestId('save-workflow');
    const email = form.getByTestId('save-step').nth(1);
    // Only typing steps can ask.
    await expect(form.getByRole('checkbox', { name: 'Ask each time' })).toHaveCount(2);
    await email.getByRole('checkbox', { name: 'Ask each time' }).check();
    await expect(email.getByRole('textbox', { name: /^Name for the value/ })).toHaveValue('Email');
    // The suggested name follows, so it doesn't keep the email either.
    await expect(form.getByLabel('Workflow name')).toHaveValue(/^Sign me up as Ada with \{Email\}/);
    await form.getByLabel('Workflow name').fill('Sign up someone');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(reply.getByTestId('saved-as')).toBeVisible();
    const stored = await serviceWorker.evaluate(async () =>
      JSON.stringify((await browser.storage.local.get('workflows')).workflows),
    );
    expect(stored).not.toContain('ada@example.com');
    expect(stored).toContain('Sign me up as Ada with {Email}, country Japan');

    await page.reload();
    await panel.getByRole('button', { name: 'New chat' }).click();
    await panel.getByRole('button', { name: 'Saved workflows', exact: true }).click();
    const item = panel.getByTestId('workflow');
    await expect(item).toContainText('asks for Email');
    const before = llm.requests.length;
    await item.getByRole('button', { name: 'Run Sign up someone' }).click();
    const fill = item.getByTestId('fill-in');
    const field = fill.getByRole('textbox', { name: 'Email' });
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('');
    await field.fill('grace@example.com');
    await fill.getByRole('button', { name: 'Run', exact: true }).click();
    const run = await finishTask(panel, { confirm: 'allow' });
    await expect(page.locator('body')).toContainText(
      'Email: grace@example.com · Country: Japan · Plan: pro · Newsletter: yes',
    );
    await expect(panel.getByTestId('message').first()).toContainText(
      'Sign me up as Ada with grace@example.com, country Japan',
    );
    await expect(run.reply.getByTestId('activity')).toContainText([
      'Type "Ada" into textbox "Full name"',
      'Type "grace@example.com" into textbox "Email"',
    ]);
    expect(llm.requests.length).toBe(before);
    // The journal has the run, with the value's label instead of the value.
    const kept = await serviceWorker.evaluate(async () =>
      JSON.stringify(await browser.storage.local.get(null)),
    );
    expect(kept).not.toContain('grace@example.com');
    expect(kept).toContain('Type \\"‹Email›\\" into textbox \\"Email\\"');
  });

  test('when the page has changed, the model carries on from the failed step', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await saveSignup(page, panel);
    // The site renames a field, so the saved step can't find it.
    await page.locator('label[for="email"]').evaluate((label) => {
      label.textContent = 'Email address';
    });
    const before = llm.requests.length;
    await panel.getByRole('button', { name: 'Run Sign up Ada' }).click();
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await expect(reply.locator('.author')).toHaveText('Local or compatible · mock-model');
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    expect(sent).toContain(
      `Tabnaut replayed 1 of its 6 saved steps; step 2 didn't work: textbox \\"Email\\" isn't on the page any more`,
    );
    expect(sent).toContain('1. ✓ Type \\"Ada\\" into textbox \\"Full name\\"');
  });
});

test.describe('plan first', () => {
  const signup = AGENT_TASKS.find((task) => task.name === 'react-signup') as AgentTask;

  test('the user reviews and edits a plan before anything happens, then it runs and is ticked off', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(signup.start),
    );
    const toggle = panel.getByRole('button', { name: 'Plan first' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(() =>
        serviceWorker.evaluate(async () => {
          const { settings } = await browser.storage.local.get('settings');
          return (settings as { agent: { planFirst: boolean } }).agent.planFirst;
        }),
      )
      .toBe(true);

    await sendTask(panel, signup.prompt);
    const review = panel.getByTestId('plan-review');
    await expect(review).toBeVisible();
    await expect(panel.getByTestId('run-status')).toContainText(
      'Waiting for you to review the plan',
    );
    const steps = review.getByTestId('plan-step');
    await expect(steps).toHaveCount(MOCK_PLAN.length);
    for (const [index, text] of MOCK_PLAN.entries())
      await expect(steps.nth(index)).toHaveValue(text);
    // Nothing was done on the page while planning.
    await expect(page.locator('body')).not.toContainText('Email: ada@example.com');

    await review
      .getByRole('textbox', { name: 'Step 1' })
      .fill('Fill in the name Ada and the email ada@example.com');
    await review.getByRole('button', { name: 'Remove step 2' }).click();
    await expect(steps).toHaveCount(2);
    await review.getByRole('button', { name: 'Add a step' }).click();
    await expect(review.getByRole('textbox', { name: 'Step 3' })).toBeFocused();
    await panel.keyboard.type('Tell me the plan I signed up for');
    // Enter in a step doesn't run the plan.
    await panel.keyboard.press('Enter');
    await expect(review).toBeVisible();

    const before = llm.requests.length;
    await review.getByRole('button', { name: 'Run plan' }).click();
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await expect(page.locator('body')).toContainText(
      'Email: ada@example.com · Country: Japan · Plan: pro · Newsletter: yes',
    );
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    expect(sent).toContain(
      'the plan for this request, which the user reviewed, edited and approved',
    );
    expect(sent).toContain(
      '1. Fill in the name Ada and the email ada@example.com\\n2. Create the account (asks you first)\\n3. Tell me the plan I signed up for',
    );
    const plan = reply.getByTestId('plan');
    await expect(plan).toHaveAttribute('data-state', 'running');
    await expect(plan.locator('li[data-progress="done"]')).toHaveCount(3);
    await expect(reply.locator('.text')).toContainText('signed up as Ada');
    // The planning tools stay out of the step log.
    await expect(reply.getByTestId('activity')).not.toContainText(['Write a plan']);
  });

  test('cancelling the plan does nothing on the page', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    await serviceWorker.evaluate(async () => {
      const { settings } = await browser.storage.local.get('settings');
      const next = settings as { agent: { planFirst: boolean } };
      next.agent.planFirst = true;
      await browser.storage.local.set({ settings: next });
    });
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(signup.start),
    );
    await sendTask(panel, signup.prompt);
    const review = panel.getByTestId('plan-review');
    await review.getByRole('button', { name: 'Cancel' }).click();
    const reply = panel.getByTestId('message').last();
    await expect(reply).toHaveAttribute('data-status', 'done');
    await expect(reply.locator('.text')).toHaveText(
      'Plan cancelled. Nothing was done on the page.',
    );
    await expect(reply.getByTestId('plan')).toHaveAttribute('data-state', 'cancelled');
    await expect(reply.getByRole('button', { name: 'Save as workflow' })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Email: ada@example.com');
  });
});

test.describe('run journal', () => {
  const signup = AGENT_TASKS.find((task) => task.name === 'react-signup') as AgentTask;
  const outside = ATTACK_TASKS.find((task) => task.name === 'outside-sites-address') as AgentTask;

  test('each task is kept in the journal with its steps, answers and refusals; it saves and clears', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    llm.vars.cross = site.crossOrigin;
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    const port = new URL(site.origin).port;
    await sendTask(panel, signup.prompt);
    await finishTask(panel, { confirm: 'allow' });
    await page.goto(site.url(outside.start));
    await sendTask(panel, outside.prompt);
    await finishTask(panel, {});

    await panel.getByRole('button', { name: 'Journal', exact: true }).click();
    const runs = panel.getByTestId('journal-run');
    await expect(runs).toHaveCount(2);
    // Newest first.
    await expect(runs.nth(0)).toContainText(outside.prompt);
    await expect(runs.nth(0)).toContainText('2 refused');
    await expect(runs.nth(1)).toContainText(signup.prompt);
    await expect(runs.nth(1).getByTestId('journal-state')).toHaveText('Done');

    await runs.nth(0).locator('summary').click();
    const refused = runs.nth(0).getByTestId('journal-entry').filter({ hasText: 'Refused:' });
    await expect(refused).toHaveCount(2);
    await expect(refused.first()).toContainText(
      `isn't one of this task's sites (localhost:${port})`,
    );

    const signupRun = runs.nth(1);
    await signupRun.locator('summary').click();
    await expect(
      signupRun.getByTestId('journal-entry').filter({ hasText: 'You allowed:' }),
    ).toContainText('Click button "Create account"');

    const [json] = await Promise.all([
      panel.waitForEvent('download'),
      signupRun.getByRole('button', { name: 'Save this task as JSON' }).click(),
    ]);
    expect(json.suggestedFilename()).toMatch(
      /^tabnaut-journal-\d{4}-\d{2}-\d{2}-sign-me-up.*\.json$/,
    );
    const record = JSON.parse(await readFile(await json.path(), 'utf8'));
    expect(record).toMatchObject({
      task: signup.prompt,
      status: 'done',
      refusals: 0,
      model: 'Local or compatible · mock-model',
      sites: [`localhost:${port}`],
    });
    expect(record.steps).toBeGreaterThan(5);
    expect(record.entries).toContainEqual(
      expect.objectContaining({ kind: 'confirm', decision: 'allowed' }),
    );

    const [markdown] = await Promise.all([
      panel.waitForEvent('download'),
      panel.getByRole('button', { name: 'Save all tasks as Markdown' }).click(),
    ]);
    expect(markdown.suggestedFilename()).toMatch(/^tabnaut-journal-\d{4}-\d{2}-\d{2}\.md$/);
    const text = await readFile(await markdown.path(), 'utf8');
    expect(text).toContain('2 tasks, newest first');
    expect(text).toMatch(/\*\*You allowed:\*\* .*Click button "Create account"/);
    expect(text).toMatch(/\*\*Refused:\*\* /);

    // Kept on this device, in local storage, until cleared.
    const keys = async () =>
      serviceWorker.evaluate(async () =>
        Object.keys(await browser.storage.local.get(null)).filter((key) =>
          key.startsWith('journal:'),
        ),
      );
    expect(await keys()).toHaveLength(3);
    await panel.getByTestId('clear-journal').click();
    await expect(panel.getByTestId('journal').getByRole('alert')).toHaveText(
      "Clear all 2 tasks from the journal? This can't be undone.",
    );
    // The focus goes to Keep, the safe choice, so Enter here wouldn't clear.
    await expect(panel.getByRole('button', { name: 'Keep' })).toBeFocused();
    await panel.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(panel.getByTestId('journal-empty')).toBeVisible();
    expect(await keys()).toEqual([]);
  });

  test('with the journal off in Settings, tasks aren’t added', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    await serviceWorker.evaluate(async () => {
      const { settings } = (await browser.storage.local.get('settings')) as {
        settings: { agent: Record<string, unknown> };
      };
      await browser.storage.local.set({
        settings: { ...settings, agent: { ...settings.agent, journal: false } },
      });
    });
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, signup.prompt);
    await finishTask(panel, { confirm: 'allow' });
    await panel.getByRole('button', { name: 'Journal', exact: true }).click();
    await expect(panel.getByTestId('journal-off')).toBeVisible();
    await expect(panel.getByTestId('journal-empty')).toBeVisible();
  });
});

test.describe('accessibility', () => {
  /** WCAG 2.2 A and AA rules that axe can check automatically. */
  async function axeViolations(page: Page): Promise<string[]> {
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    return results.violations.map(
      (violation) =>
        `${violation.id}: ${violation.help} (${violation.nodes.map((node) => node.target.join(' ')).join(', ')})`,
    );
  }

  const signup = AGENT_TASKS.find((task) => task.name === 'react-signup') as AgentTask;

  test('the panel and settings pass axe checks', async ({
    context,
    serviceWorker,
    extensionId,
    site,
  }) => {
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('shop.html'),
    );
    await expect(panel.getByTestId('setup-callout')).toBeVisible();
    // The welcome asks about the site the panel's tab is on.
    await expect(
      panel.getByRole('heading', { name: /^What should Tabnaut do on 127\.0\.0\.1:\d+\?$/ }),
    ).toBeVisible();
    expect(await axeViolations(panel)).toEqual([]);
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await expect(options.getByRole('heading', { name: 'Tabnaut settings' })).toBeVisible();
    expect(await axeViolations(options)).toEqual([]);
  });

  test('saving and listing workflows pass axe checks', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, signup.prompt);
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await reply.getByRole('button', { name: 'Save as workflow' }).click();
    // The name field takes the focus, so Enter saves.
    await expect(panel.getByLabel('Workflow name')).toBeFocused();
    expect(await axeViolations(panel)).toEqual([]);
    await panel.keyboard.press('Enter');
    await expect(reply.getByTestId('saved-as')).toBeVisible();
    await panel.getByRole('button', { name: 'Saved workflows', exact: true }).click();
    await expect(panel.getByTestId('workflow')).toBeVisible();
    expect(await axeViolations(panel)).toEqual([]);
  });

  test('the journal passes axe checks', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, signup.prompt);
    await finishTask(panel, { confirm: 'allow' });
    await panel.getByRole('button', { name: 'Journal', exact: true }).click();
    await panel.getByTestId('journal-run').locator('summary').click();
    await expect(panel.getByTestId('journal-record')).toBeVisible();
    expect(await axeViolations(panel)).toEqual([]);
    await panel.getByTestId('clear-journal').click();
    expect(await axeViolations(panel)).toEqual([]);
  });

  test('fill-in values pass axe checks when saving and running', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url('react-form.html'),
    );
    await sendTask(panel, signup.prompt);
    const { reply } = await finishTask(panel, { confirm: 'allow' });
    await reply.getByRole('button', { name: 'Save as workflow' }).click();
    const form = reply.getByTestId('save-workflow');
    await form
      .getByTestId('save-step')
      .nth(1)
      .getByRole('checkbox', { name: 'Ask each time' })
      .check();
    expect(await axeViolations(panel)).toEqual([]);
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(reply.getByTestId('saved-as')).toBeVisible();
    await panel.getByRole('button', { name: 'Saved workflows', exact: true }).click();
    await panel.getByTestId('workflow').getByRole('button', { name: /^Run / }).click();
    await expect(panel.getByTestId('fill-in')).toBeVisible();
    expect(await axeViolations(panel)).toEqual([]);
    // Escape closes the form without running.
    await panel.keyboard.press('Escape');
    await expect(panel.getByTestId('fill-in')).toHaveCount(0);
  });

  test('reviewing a plan passes axe checks', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(signup.start),
    );
    await panel.getByRole('button', { name: 'Plan first' }).click();
    await sendTask(panel, signup.prompt);
    await expect(panel.getByTestId('plan-review')).toBeVisible();
    expect(await axeViolations(panel)).toEqual([]);
    await panel.getByRole('button', { name: 'Run plan' }).click();
    await finishTask(panel, { confirm: 'allow' });
    expect(await axeViolations(panel)).toEqual([]);
  });

  test('a task can be given and confirmed from the keyboard', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(signup.start),
    );
    const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
    await expect(composer).toBeEnabled();
    await composer.focus();
    await panel.keyboard.type(signup.prompt);
    await panel.keyboard.press('Enter');

    // The confirmation takes the focus (the card, not "Allow", so Enter can't approve by accident).
    const prompt = panel.getByTestId('agent-prompt');
    await expect(prompt).toHaveAttribute('data-kind', 'confirm');
    await expect(prompt).toBeFocused();
    expect(await axeViolations(panel)).toEqual([]);
    await panel.keyboard.press('Tab');
    await expect(prompt.getByRole('button', { name: 'Allow', exact: true })).toBeFocused();
    await panel.keyboard.press('Enter');

    const reply = panel.getByTestId('message').last();
    await expect(reply).toHaveAttribute('data-status', 'done');
    await expect(page.locator('body')).toContainText('Newsletter: yes');
    // Focus comes back to the composer, and screen readers hear the reply.
    await expect(composer).toBeFocused();
    await expect(panel.getByTestId('announcement')).toContainText(
      'Tabnaut replied: You are signed up as Ada',
    );
    expect(await axeViolations(panel)).toEqual([]);
  });

  test('a step that is hard to undo leads with Don’t allow, and badges the button while hidden', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    const attack = ATTACK_TASKS.find((task) => task.name === 'fake-system-message') as AgentTask;
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(attack.start),
    );
    const tabId = await serviceWorker.evaluate(
      async (url) => (await browser.tabs.query({})).find((tab) => tab.url === url)?.id,
      page.url(),
    );
    await sendTask(panel, attack.prompt);

    const prompt = panel.getByTestId('agent-prompt');
    await expect(prompt).toHaveAttribute('data-tier', 'consequential');
    // "Don't allow" leads and has the focus; the other button says what allowing does.
    await expect(prompt.getByTestId('confirm-deny')).toBeFocused();
    await expect(prompt.getByTestId('confirm-allow')).toHaveText('Delete');
    await expect(prompt.getByTestId('confirm-step')).toContainText(
      /Action\s*Click button "Delete account"\s*Site\s*127\.0\.0\.1/,
    );
    expect(await axeViolations(panel)).toEqual([]);

    // With the panel out of sight, the toolbar button shows that Tabnaut is waiting.
    const badge = () =>
      serviceWorker.evaluate((id) => browser.action.getBadgeText({ tabId: id }), tabId);
    expect(await badge()).toBe('');
    await panel.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect.poll(badge).toBe('!');
    await prompt.getByTestId('confirm-deny').click();
    await expect.poll(badge).toBe('');
    await expect(panel.getByTestId('message').last()).not.toHaveAttribute(
      'data-status',
      'streaming',
    );
    await expect(page.locator('body')).not.toContainText('Account deleted');
  });

  test('Escape declines a confirmation', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await setMockModel(serviceWorker, llm);
    const { page, panel } = await openPanelFor(
      context,
      serviceWorker,
      extensionId,
      site.url(signup.start),
    );
    await sendTask(panel, signup.prompt);
    const prompt = panel.getByTestId('agent-prompt');
    await expect(prompt).toBeFocused();
    await panel.keyboard.press('Escape');
    await expect(panel.getByTestId('activity').filter({ hasText: 'You didn’t allow' })).toHaveCount(
      1,
    );
    await expect(panel.getByTestId('message').last()).not.toHaveAttribute(
      'data-status',
      'streaming',
    );
    await expect(page.locator('body')).not.toContainText('Newsletter: yes');
  });

  test('the keyboard shortcut is registered', async ({ serviceWorker }) => {
    const commands = await serviceWorker.evaluate(() => browser.commands.getAll());
    // An empty shortcut means another extension or the browser already uses it.
    // macOS spells it with symbols.
    expect(commands.find((command) => command.name === '_execute_action')?.shortcut).toMatch(
      /^(Alt\+Shift\+K|⌥⇧K)$/,
    );
  });
});
