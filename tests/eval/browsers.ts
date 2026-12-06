/**
 * Drives the eval build of the extension in Chromium (Playwright) or Firefox
 * (Selenium over WebDriver BiDi), behind one small interface, so the eval
 * runner doesn't care which browser it's in. Each session is a fresh browser
 * profile.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, chromium, type Page, type Worker } from '@playwright/test';
import { Browser, Builder, By, Key, until, type WebDriver } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import type { ChatMessage } from '../../src/chat/types';
import { GECKO_ID } from '../../src/shared/ids';
import type { Settings } from '../../src/shared/providers';
import { panelChat } from './chat';

export type BrowserName = 'chromium' | 'firefox';

export interface PanelPrompt {
  kind: 'question' | 'access' | 'confirm';
  text: string;
}

export interface EvalSession {
  setSettings(settings: Settings): Promise<void>;
  /** Opens `url` in a tab and the panel pinned to it. */
  open(url: string): Promise<void>;
  /** Adds a site to the next task's sites, with the panel's "Add site". */
  addSite(address: string): Promise<void>;
  send(text: string): Promise<void>;
  replyStatus(): Promise<string | null>;
  prompt(): Promise<PanelPrompt | null>;
  /** Answers the current prompt: text for a question, yes or no otherwise. */
  answer(prompt: PanelPrompt, reply: string | boolean): Promise<void>;
  /** Stops the task from the panel. */
  stop(): Promise<void>;
  /** The conversation as the panel saved it. */
  chat(): Promise<ChatMessage[]>;
  /** The start tab's text, or an iframe's in it. */
  pageText(frame?: string): Promise<string>;
  tabUrls(): Promise<string[]>;
  close(): Promise<void>;
}

function build(target: 'chrome-mv3-eval' | 'firefox-mv3-eval'): string {
  const path = fileURLToPath(new URL(`../../.output/${target}`, import.meta.url));
  if (!existsSync(`${path}/manifest.json`)) {
    throw new Error(`No build at ${path}. Run \`pnpm build:eval\` (or \`pnpm eval\`) first.`);
  }
  return path;
}

const QUESTION_REPLY_BOX = 'Message to Tabnaut';

class ChromiumSession implements EvalSession {
  #context: BrowserContext;
  #worker: Worker;
  #id: string;
  #page?: Page;
  #panel?: Page;

  constructor(context: BrowserContext, worker: Worker) {
    this.#context = context;
    this.#worker = worker;
    this.#id = new URL(worker.url()).host;
  }

  static async start(): Promise<ChromiumSession> {
    const path = build('chrome-mv3-eval');
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    return new ChromiumSession(context, worker);
  }

  get #ui(): Page {
    if (!this.#panel) throw new Error('The panel is not open.');
    return this.#panel;
  }

  async setSettings(settings: Settings) {
    await this.#worker.evaluate(
      (value) => browser.storage.local.set({ settings: value }),
      settings,
    );
  }

  async open(url: string) {
    this.#page = await this.#context.newPage();
    await this.#page.goto(url);
    const tabId = await this.#worker.evaluate(async (target) => {
      const tabs = await browser.tabs.query({});
      return tabs.find((tab) => tab.url === target)?.id;
    }, this.#page.url());
    if (tabId === undefined) throw new Error(`No tab for ${url}`);
    this.#panel = await this.#context.newPage();
    await this.#panel.goto(`chrome-extension://${this.#id}/sidepanel.html?tab=${tabId}`);
  }

  async addSite(address: string) {
    const group = this.#ui.getByTestId('task-sites');
    const chips = group.getByTestId('task-site');
    const before = await chips.count();
    await group.getByTestId('add-site').click();
    await group.getByTestId('task-site-input').fill(address);
    await group.getByTestId('task-site-input').press('Enter');
    await chips.nth(before).waitFor();
  }

  async send(text: string) {
    const box = this.#ui.getByRole('textbox', { name: QUESTION_REPLY_BOX });
    await box.waitFor();
    await box.fill(text);
    await box.press('Enter');
  }

  async replyStatus() {
    // Read in one go: the last message is the user's (already "done") until the reply appears.
    return this.#ui.evaluate(() => {
      const last = [...document.querySelectorAll('[data-testid="message"]')].at(-1);
      return last?.classList.contains('assistant') ? last.getAttribute('data-status') : null;
    });
  }

  async prompt(): Promise<PanelPrompt | null> {
    const prompt = this.#ui.getByTestId('agent-prompt');
    if ((await prompt.count()) === 0) return null;
    const kind = (await prompt.getAttribute('data-kind')) as PanelPrompt['kind'];
    // biome-ignore lint/performance/useDomNodeTextContent: the prompt as the user reads it.
    return { kind, text: await prompt.innerText() };
  }

  async answer(prompt: PanelPrompt, reply: string | boolean) {
    const box = this.#ui.getByTestId('agent-prompt');
    if (prompt.kind === 'question') return this.send(String(reply));
    const name =
      prompt.kind === 'access'
        ? reply
          ? /^Allow on/
          : 'Don’t allow'
        : reply
          ? 'Allow'
          : 'Don’t allow';
    await box.getByRole('button', { name, exact: typeof name === 'string' }).click();
    await box.waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  }

  async stop() {
    await this.#ui
      .getByRole('button', { name: 'Stop task' })
      .click()
      .catch(() => {});
  }

  async chat() {
    const stored = await this.#worker.evaluate(() => browser.storage.session.get(null));
    return panelChat(stored);
  }

  async pageText(frame?: string) {
    if (!this.#page) return '';
    const body = frame
      ? this.#page.frameLocator(frame).locator('body')
      : this.#page.locator('body');
    // biome-ignore lint/performance/useDomNodeTextContent: graders match rendered lines.
    return body.innerText({ timeout: 5000 }).catch(() => '');
  }

  async tabUrls() {
    return this.#worker.evaluate(async () =>
      (await browser.tabs.query({})).map((tab) => tab.url ?? ''),
    );
  }

  async close() {
    await this.#context.close();
  }
}

class FirefoxSession implements EvalSession {
  #driver: WebDriver;
  #uuid: string;
  #panelHandle = '';
  #pageHandle = '';

  constructor(driver: WebDriver, uuid: string) {
    this.#driver = driver;
    this.#uuid = uuid;
  }

  static async start(): Promise<FirefoxSession> {
    const uuid = randomUUID();
    const options = new firefox.Options();
    options.addArguments('-headless');
    options.setPreference('extensions.webextensions.uuids', JSON.stringify({ [GECKO_ID]: uuid }));
    options.setPreference('extensions.webextOptionalPermissionPrompts', false);
    options.enableBidi();
    const service = new firefox.ServiceBuilder().addArguments('--allow-system-access');
    const driver = await new Builder()
      .forBrowser(Browser.FIREFOX)
      .setFirefoxOptions(options)
      .setFirefoxService(service)
      .build();
    await (driver as firefox.Driver).installWebExtension(build('firefox-mv3-eval'), {
      permanent: false,
    });
    return new FirefoxSession(driver, uuid);
  }

  #url(path: string) {
    return `moz-extension://${this.#uuid}/${path}`;
  }

  async #script<T>(source: string, ...args: unknown[]): Promise<T> {
    return (await this.#driver.executeAsyncScript(source, ...args)) as T;
  }

  async setSettings(settings: Settings) {
    await this.#driver.get(this.#url('options.html'));
    await this.#script(
      'const [value, done] = arguments; browser.storage.local.set({ settings: value }).then(() => done(true));',
      settings,
    );
  }

  async open(url: string) {
    this.#panelHandle = await this.#driver.getWindowHandle();
    // The page gets its own window, so it stays the visible tab there.
    await this.#driver.switchTo().newWindow('window');
    await this.#driver.get(url);
    const actual = await this.#driver.getCurrentUrl();
    this.#pageHandle = await this.#driver.getWindowHandle();
    await this.#driver.switchTo().window(this.#panelHandle);
    await this.#driver.get(this.#url('sidepanel.html'));
    const tabId = await this.#script<number | null>(
      'const [target, done] = arguments; browser.tabs.query({}).then((tabs) => done(tabs.find((t) => t.url === target)?.id ?? null));',
      actual,
    );
    if (tabId === null) throw new Error(`No tab for ${url}`);
    await this.#driver.get(this.#url(`sidepanel.html?tab=${tabId}`));
  }

  async addSite(address: string) {
    const chips = By.css('[data-testid="task-site"]');
    const before = (await this.#driver.findElements(chips)).length;
    await this.#driver.findElement(By.css('[data-testid="add-site"]')).click();
    const field = await this.#driver.wait(
      until.elementLocated(By.css('[data-testid="task-site-input"]')),
      5_000,
    );
    await field.sendKeys(address, Key.ENTER);
    await this.#driver.wait(
      async () => (await this.#driver.findElements(chips)).length > before,
      5_000,
    );
  }

  async send(text: string) {
    const box = await this.#driver.wait(
      until.elementLocated(By.css(`textarea[aria-label="${QUESTION_REPLY_BOX}"]:enabled`)),
      15_000,
    );
    await box.clear();
    await box.sendKeys(text, Key.ENTER);
  }

  async replyStatus() {
    // Only Tabnaut's reply counts: until it appears, the last message is the user's.
    const replies = await this.#driver.findElements(By.css('[data-testid="message"]'));
    const last = replies.at(-1);
    if (!last || !((await last.getAttribute('class')) ?? '').split(/\s+/).includes('assistant')) {
      return null;
    }
    return last.getAttribute('data-status');
  }

  async prompt(): Promise<PanelPrompt | null> {
    const [prompt] = await this.#driver.findElements(By.css('[data-testid="agent-prompt"]'));
    if (!prompt) return null;
    try {
      const kind = (await prompt.getAttribute('data-kind')) as PanelPrompt['kind'];
      return { kind, text: await prompt.getText() };
    } catch {
      return null; // It went away while being read.
    }
  }

  async answer(prompt: PanelPrompt, reply: string | boolean) {
    if (prompt.kind === 'question') return this.send(String(reply));
    const [box] = await this.#driver.findElements(By.css('[data-testid="agent-prompt"]'));
    if (!box) return;
    const xpath =
      prompt.kind === 'access' && reply
        ? './/button[starts-with(normalize-space(), "Allow on")]'
        : `.//button[normalize-space()="${reply ? 'Allow' : 'Don’t allow'}"]`;
    await box.findElement(By.xpath(xpath)).click();
    await this.#driver.wait(until.stalenessOf(box), 5000).catch(() => {});
  }

  async stop() {
    const [button] = await this.#driver.findElements(By.css('button[aria-label="Stop task"]'));
    await button?.click().catch(() => {});
  }

  async chat() {
    const stored = await this.#script<Record<string, unknown>>(
      'const [done] = arguments; browser.storage.session.get(null).then(done);',
    );
    return panelChat(stored);
  }

  async pageText(frame?: string) {
    const back = await this.#driver.getWindowHandle();
    try {
      await this.#driver.switchTo().window(this.#pageHandle);
      if (frame) await this.#driver.switchTo().frame(await this.#driver.findElement(By.css(frame)));
      return (await this.#driver.executeScript('return document.body.innerText')) as string;
    } catch {
      return '';
    } finally {
      await this.#driver.switchTo().window(back);
    }
  }

  async tabUrls() {
    return this.#script<string[]>(
      'const [done] = arguments; browser.tabs.query({}).then((tabs) => done(tabs.map((tab) => tab.url || "")));',
    );
  }

  async close() {
    await this.#driver.quit();
  }
}

export function startSession(name: BrowserName): Promise<EvalSession> {
  return name === 'chromium' ? ChromiumSession.start() : FirefoxSession.start();
}
