import {
  type BrowserContext,
  test as base,
  chromium,
  expect,
  type Page,
  type Worker,
} from '@playwright/test';
import { defaultSettings } from '../../src/shared/providers';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { AGENT_TASKS, CONTROL_TASKS } from './agent-tasks';
import { MOCK_MODELS, type MockLlmServer, startMockLlmServer } from './mock-llm-server';
import { builtExtension } from './paths';
import { recordTask, writeTaskReport } from './task-report';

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

    await expect(page.getByRole('heading', { name: 'Hello Tabnaut' })).toBeVisible();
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
    await options.getByRole('button', { name: 'Save' }).click();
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
async function useMockModel(serviceWorker: Worker, llm: MockLlmServer, trustedInput = false) {
  const settings = defaultSettings();
  settings.activeProvider = 'openai-compatible';
  settings.providers['openai-compatible'] = {
    apiKey: '',
    model: 'mock-model',
    baseURL: llm.baseURL,
  };
  settings.agent.trustedInput = trustedInput;
  await serviceWorker.evaluate((value) => browser.storage.local.set({ settings: value }), settings);
}

async function sendTask(panel: Page, prompt: string) {
  const composer = panel.getByRole('textbox', { name: 'Message to Tabnaut' });
  await expect(composer).toBeEnabled();
  await composer.fill(prompt);
  await composer.press('Enter');
}

/** Waits for the reply to finish, answering questions and access prompts on the way. */
async function finishTask(
  panel: Page,
  { answers = [], access }: { answers?: string[]; access?: 'allow' | 'deny' },
  timeout = 45_000,
) {
  const reply = panel.getByTestId('message').last();
  const pending = [...answers];
  await expect
    .poll(
      async () => {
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
          }
        }
        return status;
      },
      { timeout, intervals: [200] },
    )
    .toBe('done');
  return reply;
}

test.describe('agent tasks', () => {
  test.afterAll(() => {
    writeTaskReport('chromium');
  });

  for (const task of AGENT_TASKS.filter((item) => !item.only || item.only === 'chromium')) {
    test(`task: ${task.name}`, async ({ context, serviceWorker, extensionId, llm, site }) => {
      llm.vars.localhost = `http://localhost:${new URL(site.origin).port}`;
      await useMockModel(serviceWorker, llm, task.trustedInput);
      const { page, panel } = await openPanelFor(
        context,
        serviceWorker,
        extensionId,
        site.url(task.start),
      );
      const before = llm.requests.length;
      const started = Date.now();
      let error: string | undefined;
      try {
        await sendTask(panel, task.prompt);
        const reply = await finishTask(panel, task);
        const { check } = task;
        if (check.page) {
          const body = check.frame
            ? page.frameLocator(check.frame).locator('body')
            : page.locator('body');
          // biome-ignore lint/performance/useDomNodeTextContent: checks match rendered lines, which only innerText gives.
          await expect.poll(() => body.innerText()).toMatch(check.page);
        }
        if (check.reply) await expect(reply.locator('.text')).toHaveText(check.reply);
        if (check.sent) {
          const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
          expect(sent).toMatch(check.sent);
        }
        // The working frame is gone when the task ends.
        await expect(page.locator('tabnaut-agent')).toHaveCount(0);
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        // Show what the agent did and saw, to tell a broken action from a broken check.
        const log = await panel.getByTestId('activity').allInnerTexts();
        throw new Error(`${error}\n\nStep log:\n${log.join('\n')}`, { cause: caught });
      } finally {
        recordTask('chromium', {
          task,
          passed: error === undefined,
          steps: await panel.locator('[data-testid="activity"][data-kind="step"]').count(),
          ms: Date.now() - started,
          ...(error ? { error } : {}),
        });
      }
    });
  }
});

test.describe('agent controls', () => {
  test('stop ends a task at once and clears the page', async ({
    context,
    serviceWorker,
    extensionId,
    llm,
    site,
  }) => {
    await useMockModel(serviceWorker, llm);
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
    await useMockModel(serviceWorker, llm);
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
    await useMockModel(serviceWorker, llm);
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
    const reply = await finishTask(panel, { answers: ['Yes'] });
    await expect(reply.locator('.text')).toHaveText('Finished.');
    const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
    expect(sent).toContain('The task was interrupted');
    await expect(panel.getByTestId('interrupted')).toHaveCount(0);
  });
});
