import { randomUUID } from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { Browser, Builder, By, Key, until, type WebDriver } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { GECKO_ID } from '../../src/shared/ids';
import { defaultSettings } from '../../src/shared/providers';
import { type FixtureSite, startFixtureSite } from '../fixtures/site-server';
import { AGENT_TASKS, type AgentTask, CONTROL_TASKS } from './agent-tasks';
import { MOCK_MODELS, type MockLlmServer, startMockLlmServer } from './mock-llm-server';
import { builtExtension } from './paths';
import { recordTask, writeTaskReport } from './task-report';

/**
 * Firefox gives each extension a random internal UUID; this preference pins
 * it so tests can open moz-extension:// pages directly.
 */
const EXTENSION_UUID = randomUUID();
const extensionUrl = (path: string) => `moz-extension://${EXTENSION_UUID}/${path}`;

const test = base.extend<{ driver: WebDriver }, { llm: MockLlmServer; site: FixtureSite }>({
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
  driver: async ({}, use) => {
    const options = new firefox.Options();
    options.addArguments('-headless');
    options.setPreference(
      'extensions.webextensions.uuids',
      JSON.stringify({ [GECKO_ID]: EXTENSION_UUID }),
    );
    // Grant optional permission requests without a prompt, so the real
    // "Allow on this site" flow can run under automation.
    options.setPreference('extensions.webextOptionalPermissionPrompts', false);
    options.enableBidi();
    // Current Firefox refuses WebDriver navigation to moz-extension:// pages
    // unless geckodriver itself is started with --allow-system-access (it
    // cannot be passed as a browser argument).
    const service = new firefox.ServiceBuilder().addArguments('--allow-system-access');
    const driver = await new Builder()
      .forBrowser(Browser.FIREFOX)
      .setFirefoxOptions(options)
      .setFirefoxService(service)
      .build();
    try {
      // Installed over WebDriver BiDi (webExtension.install) as a temporary,
      // unsigned add-on.
      await (driver as firefox.Driver).installWebExtension(builtExtension('firefox-mv3-e2e'), {
        permanent: false,
      });
      await use(driver);
    } finally {
      await driver.quit();
    }
  },
});

test('the sidebar says hello and reaches the background event page', async ({ driver }) => {
  await driver.get(extensionUrl('sidepanel.html'));

  const heading = await driver.wait(until.elementLocated(By.css('h1')), 10_000);
  expect(await heading.getText()).toBe('Hello Tabnaut');

  const status = await driver.findElement(By.css('[data-testid="status"]'));
  await driver.wait(async () => (await status.getAttribute('data-state')) !== 'checking', 10_000);
  expect(await status.getAttribute('data-state')).toBe('connected');
  expect(await status.getText()).toMatch(/Firefox · v\d+\.\d+\.\d+/);
});

test('the manifest uses sidebar_action and an event page', async ({ driver }) => {
  await driver.get(extensionUrl('sidepanel.html'));
  const manifest = (await driver.executeAsyncScript(
    'const done = arguments[arguments.length - 1]; fetch("/manifest.json").then((r) => r.json()).then(done);',
  )) as Record<string, unknown>;

  expect(manifest.manifest_version).toBe(3);
  expect(manifest.sidebar_action).toMatchObject({ default_panel: 'sidepanel.html' });
  expect(manifest.background).toEqual({ scripts: ['background.js'] });
  expect(manifest.side_panel).toBeUndefined();
  expect(manifest.options_ui).toMatchObject({ page: 'options.html', open_in_tab: true });
  expect(manifest.optional_host_permissions).toEqual(['<all_urls>']);
  // Only the e2e build may read the local test servers without a prompt.
  expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
});

/** Waits until the element's text matches, then returns it. */
async function waitForText(driver: WebDriver, css: string, pattern: RegExp, timeout = 15_000) {
  let last = '';
  await driver
    .wait(async () => {
      const elements = await driver.findElements(By.css(css));
      const element = elements.at(-1);
      last = element ? await element.getText() : '';
      return pattern.test(last);
    }, timeout)
    .catch(() => {
      throw new Error(`Timed out waiting for ${css} to match ${pattern}; last text: "${last}"`);
    });
  return last;
}

test('the sidebar asks for setup before a model is chosen', async ({ driver }) => {
  await driver.get(extensionUrl('sidepanel.html'));
  await waitForText(driver, '[data-testid="setup-callout"]', /Choose a model provider/);
  const composer = await driver.findElement(By.css('textarea'));
  expect(await composer.isEnabled()).toBe(false);
});

test('set up a local provider, test it, and chat', async ({ driver, llm }) => {
  const before = llm.requests.length;

  await driver.get(extensionUrl('options.html'));
  const local = await driver.wait(
    until.elementLocated(By.xpath('//label[contains(., "Local or compatible")]')),
    10_000,
  );
  await local.click();
  await driver.findElement(By.id('base-url')).sendKeys(llm.baseURL);
  await driver.findElement(By.xpath('//button[normalize-space()="Load models"]')).click();
  await waitForText(
    driver,
    '.hint[role="status"]',
    new RegExp(`${MOCK_MODELS.length} models available`),
  );
  await driver.findElement(By.id('model')).sendKeys('mock-model');
  await driver.findElement(By.xpath('//button[normalize-space()="Save"]')).click();
  await waitForText(driver, '[data-testid="save-message"]', /Local or compatible · mock-model/);

  await driver.findElement(By.xpath('//button[normalize-space()="Test connection"]')).click();
  await waitForText(driver, '[data-testid="check-text"]', /Replied “ready”/);
  await waitForText(driver, '[data-testid="check-tools"]', /Called the tool and used its result/);

  await driver.get(extensionUrl('sidepanel.html'));
  await waitForText(driver, '[data-testid="model-chip"]', /^mock-model$/);
  const composer = await driver.wait(until.elementLocated(By.css('textarea:enabled')), 10_000);
  await composer.sendKeys('Hi there', Key.ENTER);
  await waitForText(
    driver,
    '[data-testid="message"]',
    /Hello from the mock model\. You said: Hi there/,
  );

  // Requests reached the mock provider: models list, two test calls (one with
  // a tool round trip) and the streamed chat.
  const paths = llm.requests.slice(before).map((r) => `${r.method} ${r.path}`);
  expect(paths).toEqual([
    'GET /v1/models',
    'POST /v1/chat/completions',
    'POST /v1/chat/completions',
    'POST /v1/chat/completions',
    'POST /v1/chat/completions',
  ]);
});

/**
 * Opens `url` in a new tab (or window) and points the current tab at a panel
 * pinned to it. Returns the handle of the page's window.
 */
async function openPanelFor(driver: WebDriver, url: string, inNewWindow = false): Promise<string> {
  const panelHandle = await driver.getWindowHandle();
  await driver.switchTo().newWindow(inNewWindow ? 'window' : 'tab');
  await driver.get(url);
  const actualUrl = await driver.getCurrentUrl();
  const pageHandle = await driver.getWindowHandle();
  await driver.switchTo().window(panelHandle);
  await driver.get(extensionUrl('sidepanel.html'));
  const tabId = (await driver.executeAsyncScript(
    'const [target, done] = arguments; browser.tabs.query({}).then((tabs) => done(tabs.find((t) => t.url === target)?.id ?? null));',
    actualUrl,
  )) as number | null;
  if (tabId === null) throw new Error(`No tab for ${url}`);
  await driver.get(extensionUrl(`sidepanel.html?tab=${tabId}`));
  return pageHandle;
}

async function waitForAttribute(driver: WebDriver, css: string, name: string, value: string) {
  let last: string | null = null;
  await driver
    .wait(async () => {
      const elements = await driver.findElements(By.css(css));
      last = elements[0] ? await elements[0].getAttribute(name) : null;
      return last === value;
    }, 15_000)
    .catch(() => {
      throw new Error(`Timed out waiting for ${css}[${name}=${value}]; last: ${last}`);
    });
}

test('the sidebar reads closed shadow roots and places cross-origin frames', async ({
  driver,
  site,
}) => {
  const pageHandle = await openPanelFor(driver, site.url('shadow.html'));
  await waitForAttribute(driver, '[data-testid="site-bar"]', 'data-state', 'allowed');
  await driver.findElement(By.css('button[aria-label="Inspect page"]')).click();
  // Firefox exposes closed shadow roots to content scripts (openOrClosedShadowRoot).
  await waitForText(driver, '[data-testid="inspector-output"]', /button "Sign in"/);

  const panelHandle = await driver.getWindowHandle();
  await driver.switchTo().window(pageHandle);
  await driver.get(site.url('frames.html'));
  await driver.switchTo().window(panelHandle);
  // Firefox maps each iframe to its frame ID (runtime.getFrameId), so placement is exact.
  await waitForText(
    driver,
    '[data-testid="inspector-output"]',
    /iframe "Payment" \(127\.0\.0\.1:\d+\/frame-child\.html\):\n\s+form:\n\s+\[\d+\] textbox "Card number"/,
  );

  await driver.findElement(By.css('button[aria-label="Show IDs on the page"]')).click();
  await driver.switchTo().window(pageHandle);
  await driver.wait(until.elementLocated(By.css('tabnaut-labels')), 10_000);
  await driver.switchTo().window(panelHandle);
  await driver.findElement(By.css('button[aria-label="Show IDs on the page"]')).click();
  await driver.switchTo().window(pageHandle);
  await driver.wait(
    async () => (await driver.findElements(By.css('tabnaut-labels'))).length === 0,
    10_000,
  );
});

test('allowing a new site from the sidebar grants just that site', async ({ driver, site }) => {
  // localhost is a different site from 127.0.0.1, which the e2e build may read.
  const port = new URL(site.origin).port;
  await openPanelFor(driver, `http://localhost:${port}/react-form.html`);
  await waitForAttribute(driver, '[data-testid="site-bar"]', 'data-state', 'needs-permission');

  await driver
    .findElement(By.xpath(`//button[normalize-space()="Allow on localhost:${port}"]`))
    .click();
  await waitForAttribute(driver, '[data-testid="site-bar"]', 'data-state', 'allowed');
  const granted = (await driver.executeAsyncScript(
    'const done = arguments[arguments.length - 1]; browser.permissions.getAll().then((p) => done(p.origins));',
  )) as string[];
  expect(granted).toContain('http://localhost/*');
  expect(granted).not.toContain('<all_urls>');

  await driver.findElement(By.css('button[aria-label="Inspect page"]')).click();
  await waitForText(driver, '[data-testid="inspector-output"]', /textbox "Full name"/);
});

test('a labeled screenshot asks for all-sites access, then captures', async ({ driver, site }) => {
  // The page gets its own window so it stays the visible tab there.
  await openPanelFor(driver, site.url('react-form.html'), true);
  await driver.findElement(By.css('button[aria-label="Inspect page"]')).click();
  await waitForText(driver, '[data-testid="inspector-output"]', /textbox "Full name"/);

  await driver.findElement(By.css('button[aria-label="Labeled screenshot"]')).click();
  const image = await driver.wait(
    until.elementLocated(By.css('[data-testid="screenshot"]')),
    15_000,
  );
  expect(await image.getAttribute('src')).toMatch(/^data:image\/jpeg;base64,/);
  await waitForText(driver, 'figure.shot figcaption', /^\d+ labels · \d+×\d+$/);
  const caption = await driver.findElement(By.css('figure.shot figcaption')).getText();
  expect(Number(caption.split(' ')[0])).toBeGreaterThanOrEqual(8);
});

/** Points the extension at the mock model. Run from an extension page. */
async function useMockModel(driver: WebDriver, llm: MockLlmServer) {
  const settings = defaultSettings();
  settings.activeProvider = 'openai-compatible';
  settings.providers['openai-compatible'] = {
    apiKey: '',
    model: 'mock-model',
    baseURL: llm.baseURL,
  };
  await driver.get(extensionUrl('options.html'));
  await driver.executeAsyncScript(
    'const [value, done] = arguments; browser.storage.local.set({ settings: value }).then(() => done(true));',
    settings,
  );
}

async function sendTask(driver: WebDriver, text: string) {
  const composer = await driver.wait(
    until.elementLocated(By.css('textarea[aria-label="Message to Tabnaut"]:enabled')),
    10_000,
  );
  await composer.clear();
  await composer.sendKeys(text, Key.ENTER);
}

async function lastReplyStatus(driver: WebDriver): Promise<string | null> {
  const replies = await driver.findElements(By.css('[data-testid="message"]'));
  return (await replies.at(-1)?.getAttribute('data-status')) ?? null;
}

/** Waits for the reply to finish, answering questions and access prompts on the way. */
async function finishTask(
  driver: WebDriver,
  { answers = [], access }: Pick<AgentTask, 'answers' | 'access'>,
  timeout = 45_000,
) {
  const pending = [...answers];
  let status: string | null = null;
  await driver
    .wait(async () => {
      status = await lastReplyStatus(driver);
      if (status !== 'streaming') return status === 'done';
      const [prompt] = await driver.findElements(By.css('[data-testid="agent-prompt"]'));
      if (prompt) {
        const kind = await prompt.getAttribute('data-kind');
        const answer = pending[0];
        if (kind === 'question' && answer !== undefined) {
          pending.shift();
          await sendTask(driver, answer);
        } else if (kind === 'access' && access) {
          const label =
            access === 'allow'
              ? './/button[starts-with(normalize-space(), "Allow on")]'
              : './/button[normalize-space()="Don’t allow"]';
          await prompt.findElement(By.xpath(label)).click();
        }
      }
      return false;
    }, timeout)
    .catch(() => {
      throw new Error(`The task did not finish; the reply's status is ${status}.`);
    });
}

/** Text of the page in `handle` (or of an iframe in it), read by switching to it. */
async function pageText(driver: WebDriver, handle: string, frame?: string): Promise<string> {
  const back = await driver.getWindowHandle();
  await driver.switchTo().window(handle);
  try {
    if (frame) await driver.switchTo().frame(await driver.findElement(By.css(frame)));
    return (await driver.executeScript('return document.body.innerText')) as string;
  } finally {
    await driver.switchTo().window(back);
  }
}

async function overlayCount(driver: WebDriver, handle: string): Promise<number> {
  const back = await driver.getWindowHandle();
  await driver.switchTo().window(handle);
  try {
    return (await driver.findElements(By.css('tabnaut-agent'))).length;
  } finally {
    await driver.switchTo().window(back);
  }
}

test.describe('agent tasks', () => {
  test.afterAll(() => {
    writeTaskReport('firefox');
  });

  for (const task of AGENT_TASKS.filter((item) => !item.only || item.only === 'firefox')) {
    test(`task: ${task.name}`, async ({ driver, llm, site }) => {
      llm.vars.localhost = `http://localhost:${new URL(site.origin).port}`;
      await useMockModel(driver, llm);
      // The page gets its own window, so it stays the visible tab there.
      const pageHandle = await openPanelFor(driver, site.url(task.start), true);
      const before = llm.requests.length;
      const started = Date.now();
      let error: string | undefined;
      try {
        await sendTask(driver, task.prompt);
        await finishTask(driver, task);
        const { check } = task;
        if (check.page) {
          const pattern = check.page;
          let text = '';
          await driver
            .wait(async () => {
              text = await pageText(driver, pageHandle, check.frame);
              return pattern.test(text);
            }, 5000)
            .catch(() => {
              throw new Error(`The page doesn't match ${pattern}; it shows:\n${text}`);
            });
        }
        if (check.reply) {
          const replies = await driver.findElements(By.css('[data-testid="message"] .text'));
          expect(await replies.at(-1)?.getText()).toMatch(check.reply);
        }
        if (check.sent) {
          const sent = JSON.stringify(llm.requests.slice(before).map((request) => request.body));
          expect(sent).toMatch(check.sent);
        }
        // The working frame is gone when the task ends.
        await driver
          .wait(async () => (await overlayCount(driver, pageHandle)) === 0, 3000)
          .catch(() => {
            throw new Error('The working frame is still on the page.');
          });
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
        const log = await Promise.all(
          (await driver.findElements(By.css('[data-testid="activity"]'))).map((item) =>
            item.getText(),
          ),
        ).catch(() => []);
        throw new Error(`${error}\n\nStep log:\n${log.join('\n')}`, { cause: caught });
      } finally {
        recordTask('firefox', {
          task,
          passed: error === undefined,
          steps: (
            await driver
              .findElements(By.css('[data-testid="activity"][data-kind="step"]'))
              .catch(() => [])
          ).length,
          ms: Date.now() - started,
          ...(error ? { error } : {}),
        });
      }
    });
  }
});

test('agent controls: stop ends a task at once and clears the page', async ({
  driver,
  llm,
  site,
}) => {
  await useMockModel(driver, llm);
  const pageHandle = await openPanelFor(driver, site.url('widgets.html'), true);
  await sendTask(driver, CONTROL_TASKS.stop.prompt);
  await waitForText(driver, '[data-testid="run-status"]', /Wait for "Confetti"/);
  expect(await overlayCount(driver, pageHandle)).toBe(1);
  await driver.findElement(By.css('button[aria-label="Stop task"]')).click();
  await driver.wait(async () => (await lastReplyStatus(driver)) === 'stopped', 3000);
  await driver.wait(async () => (await overlayCount(driver, pageHandle)) === 0, 3000);
  expect(await driver.findElements(By.css('[data-testid="run-controls"]'))).toHaveLength(0);
});
