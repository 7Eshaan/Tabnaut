import { type BrowserContext, test as base, chromium, expect, type Worker } from '@playwright/test';
import { MOCK_MODELS, type MockLlmServer, startMockLlmServer } from './mock-llm-server';
import { builtExtension } from './paths';

const test = base.extend<
  { context: BrowserContext; serviceWorker: Worker; extensionId: string },
  { llm: MockLlmServer }
>({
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
    const extensionPath = builtExtension('chrome-mv3');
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
    expect(manifest.host_permissions).toBeUndefined();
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
