import { randomUUID } from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { Browser, Builder, By, Key, until, type WebDriver } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { GECKO_ID } from '../../src/shared/ids';
import { MOCK_MODELS, type MockLlmServer, startMockLlmServer } from './mock-llm-server';
import { builtExtension } from './paths';

/**
 * Firefox gives each extension a random internal UUID; this preference pins
 * it so tests can open moz-extension:// pages directly.
 */
const EXTENSION_UUID = randomUUID();
const extensionUrl = (path: string) => `moz-extension://${EXTENSION_UUID}/${path}`;

const test = base.extend<{ driver: WebDriver }, { llm: MockLlmServer }>({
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
      await (driver as firefox.Driver).installWebExtension(builtExtension('firefox-mv3'), {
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
  expect(manifest.host_permissions).toBeUndefined();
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
