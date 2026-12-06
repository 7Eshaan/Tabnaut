import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { BrowserHostOptions } from '@/agent/browser-host';
import { type AgentCheckpoint, loadCheckpoint } from '@/agent/checkpoint';
import type { HostResult } from '@/agent/tools';
import type { ChatActivity, ChatMessage } from '@/chat/types';
import { loadIndex, loadRun } from '@/journal/store';
import type { PageActor } from '@/page/act-page';
import type { PageReader } from '@/page/read-page';
import type { SiteTools } from '@/page/site-tools';
import {
  idleView,
  outcomeOf,
  type RunOptions,
  type RunPanel,
  type RunPrompt,
  replyAnnouncement,
  resumeState,
  runTask,
  tabsOf,
} from '@/run/run-task';
import { defaultSettings, type Settings } from '@/shared/providers';
import { type ScriptedStep, scriptedModel } from './helpers';

const fakes = vi.hoisted(() => ({
  /** The model the next run gets. */
  model: null as unknown,
  /** The page host the last run made. */
  host: null as null | { options: BrowserHostOptions; ended: boolean },
}));

vi.mock('@/llm/create-model', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/llm/create-model')>()),
  createModel: async () => fakes.model,
}));

// The page host, without a browser: clicking asks to confirm the step, and
// opening a page asks for access to its site, as the real host does for a
// risky step or a site without permission.
vi.mock('@/agent/browser-host', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/agent/browser-host')>();
  class FakeHost {
    ended = false;
    readonly tabs = { tabs: [{ label: 1, id: 7, opened: false }], current: 1 };
    readonly visitedSites: string[] = [];
    constructor(readonly options: BrowserHostOptions) {
      fakes.host = this;
    }
    lineFor() {
      return undefined;
    }
    targetOf() {
      return undefined;
    }
    async setPaused() {}
    async end() {
      this.ended = true;
    }
    async readPage(): Promise<HostResult> {
      return { text: 'Page', url: 'https://shop.example/' };
    }
    async extract(): Promise<HostResult> {
      return { text: 'Nothing found.', url: 'https://shop.example/' };
    }
    async back(): Promise<HostResult> {
      return { text: 'Went back.' };
    }
    async waitFor(): Promise<HostResult> {
      return { text: 'Waited.' };
    }
    async listTabs(): Promise<HostResult> {
      return { text: '- Tab 1 (current): "Shop" https://shop.example/' };
    }
    async openTab(url: string): Promise<HostResult> {
      return { text: `Opened ${url} in tab 2.`, url };
    }
    async switchTab(tab: number): Promise<HostResult> {
      return { text: `Switched to tab ${tab}.` };
    }
    async closeTab(tab: number): Promise<HostResult> {
      return { text: `Closed tab ${tab}.` };
    }
    async useSiteTool(name: string): Promise<HostResult> {
      return { text: `Used the site tool "${name}".` };
    }
    async act(): Promise<HostResult> {
      const allowed = await this.options.control.race(
        this.options.confirm({
          step: 'Click button "Place order"',
          site: 'shop.example',
          kind: 'purchase',
          reason: 'This places an order.',
          details: [],
        }),
      );
      return allowed
        ? { ok: true, changed: true, text: 'Clicked.' }
        : { ok: false, text: "The user didn't allow this step." };
    }
    async navigate(url: string): Promise<HostResult> {
      const host = new URL(url).host;
      const granted = await this.options.control.race(
        this.options.requestAccess({ state: 'needs-permission', tabId: 7, url, host }),
      );
      return granted
        ? { text: `Opened ${url}`, url }
        : { ok: false, text: `No access to ${host}.` };
    }
    askUser(question: string) {
      return this.options.control.race(this.options.askUser(question));
    }
  }
  return { ...original, BrowserHost: FakeHost };
});

beforeEach(() => {
  fakeBrowser.reset();
  fakes.host = null;
});

const user = (text: string): ChatMessage => ({ id: text, role: 'user', text, status: 'done' });

/** A panel that keeps what the run shows it. */
function testPanel(windowId: number | null = null, settings: Settings = defaultSettings()) {
  const messages: ChatMessage[] = [];
  const ended: Array<AgentCheckpoint | null> = [];
  const announced: string[] = [];
  const reset = vi.fn();
  const panel: RunPanel = {
    provider: { id: 'google', apiKey: 'test-key', model: 'test-model', baseURL: 'https://m.test' },
    settings: () => settings,
    windowId,
    browserName: 'chrome',
    reader: { reset } as unknown as PageReader,
    actor: { release: async () => {} } as unknown as PageActor,
    siteTools: {} as SiteTools,
    addReply: (reply) => {
      messages.push(reply);
      return reply;
    },
    persist: () => {},
    scroll: () => {},
    announce: (text) => announced.push(text),
    ended: (kept) => ended.push(kept),
  };
  return { panel, messages, ended, announced, reset };
}

/** Starts a task; the test answers what it asks through `view.prompt`. */
function start(
  steps: ScriptedStep[] | MockLanguageModelV4,
  setup = testPanel(),
  options: Partial<RunOptions> = {},
) {
  fakes.model = Array.isArray(steps) ? scriptedModel(steps) : steps;
  const view = idleView();
  const done = runTask(
    {
      history: [user('Order the blue mug')],
      task: 'Order the blue mug',
      tabId: 7,
      sites: ['shop.example'],
      ...options,
    },
    setup.panel,
    view,
  );
  const reply = () => setup.messages[0] as ChatMessage;
  const logged = (kind: ChatActivity['kind']) =>
    reply().activity?.find((item) => item.kind === kind);
  return { view, done, reply, logged, ...setup };
}

/** Waits for the run to ask for something, and returns it. */
async function prompted<K extends RunPrompt['kind']>(
  view: { prompt: RunPrompt | null },
  kind: K,
): Promise<Extract<RunPrompt, { kind: K }>> {
  await vi.waitFor(() => expect(view.prompt?.kind).toBe(kind));
  return view.prompt as Extract<RunPrompt, { kind: K }>;
}

describe('runTask', () => {
  it('shows the task while it runs, and puts everything away when it ends', async () => {
    const run = start([{ calls: [{ name: 'ask_user', input: { question: 'Which size?' } }] }]);
    const question = await prompted(run.view, 'question');
    expect(question.question).toBe('Which size?');
    expect(run.view.control).not.toBeNull();
    expect(run.view.sites).toEqual(['shop.example']);
    expect(run.view.journal).toEqual(expect.any(String));
    expect(run.view.startedAt).toBeGreaterThan(0);
    expect(run.logged('question')).toMatchObject({ label: 'Which size?', status: 'running' });
    // A new task starts from fresh element IDs.
    expect(run.reset).toHaveBeenCalledOnce();

    question.resolve('Large');
    await run.done;
    expect(run.logged('question')).toMatchObject({ status: 'done', detail: 'You: Large' });
    expect(run.reply()).toMatchObject({ status: 'done', text: 'All done.' });
    expect(run.view).toMatchObject({
      control: null,
      prompt: null,
      planReview: null,
      sites: null,
      journal: null,
      status: '',
      usage: '',
    });
    expect(run.announced.at(-1)).toBe('Tabnaut replied: All done.');
    expect(run.ended).toEqual([null]);
    expect(fakes.host?.ended).toBe(true);
  });

  it('asks before a risky step, and logs the answer in the chat and the journal', async () => {
    const run = start([{ calls: [{ name: 'click', input: { id: 3 } }] }]);
    const confirm = await prompted(run.view, 'confirm');
    expect(confirm.request.step).toBe('Click button "Place order"');
    expect(run.logged('note')).toMatchObject({
      label: 'Asked you: Click button "Place order"',
      status: 'running',
    });
    const journal = run.view.journal as string;

    confirm.resolve(true);
    await run.done;
    expect(run.logged('note')).toMatchObject({
      label: 'You allowed: Click button "Place order"',
      status: 'done',
    });
    await vi.waitFor(async () => expect((await loadIndex())[0]?.status).toBe('done'));
    const record = await loadRun(journal);
    expect(record?.task).toBe('Order the blue mug');
    expect(record?.entries.find((entry) => entry.kind === 'confirm')).toMatchObject({
      label: 'You allowed: Click button "Place order"',
      decision: 'allowed',
    });
  });

  it('asks for access to a site, and notes when the user says no', async () => {
    const run = start([{ calls: [{ name: 'navigate', input: { url: 'https://b.example/' } }] }]);
    const access = await prompted(run.view, 'access');
    expect(access.host).toBe('b.example');
    expect(run.logged('note')).toMatchObject({ label: 'Waiting for access to b.example' });

    access.resolve(false);
    await run.done;
    expect(run.logged('note')).toMatchObject({
      label: 'Not allowed on b.example',
      status: 'error',
    });
  });

  it('keeps no journal when it is turned off', async () => {
    const settings = defaultSettings();
    settings.agent.journal = false;
    const run = start([{ text: 'Hello.' }], testPanel(null, settings));
    await run.done;
    expect(run.reply().text).toBe('Hello.');
    expect(await loadIndex()).toEqual([]);
  });

  it('stopped while it waits on the user: nothing is left waiting or running', async () => {
    const run = start([{ calls: [{ name: 'click', input: { id: 3 } }] }]);
    await prompted(run.view, 'confirm');
    run.view.control?.stop();
    await run.done;
    expect(run.reply().status).toBe('stopped');
    expect(run.view.prompt).toBeNull();
    expect(run.view.control).toBeNull();
    expect(run.logged('note')?.status).toBe('stopped');
    expect(run.announced.at(-1)).toBe('Tabnaut stopped.');
  });

  it('waits for the user to review a plan, and does nothing if they cancel it', async () => {
    const settings = defaultSettings();
    settings.agent.planFirst = true;
    const run = start(
      [{ calls: [{ name: 'propose_plan', input: { steps: ['Find the mug', 'Order it'] } }] }],
      testPanel(null, settings),
    );
    await vi.waitFor(() => expect(run.view.planReview).not.toBeNull());
    expect(run.reply().plan).toMatchObject({
      steps: ['Find the mug', 'Order it'],
      state: 'review',
    });
    expect(run.view.status).toBe('Waiting for you to review the plan');

    run.view.planReview?.resolve(null);
    await run.done;
    expect(run.reply().plan?.state).toBe('cancelled');
    expect(run.reply().text).toBe('Plan cancelled. Nothing was done on the page.');
    expect(run.view.planReview).toBeNull();
  });

  it('keeps the checkpoint of a task that failed, to retry it', async () => {
    const broken = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error('The model broke.');
      },
    });
    const run = start(broken, testPanel(4));
    await run.done;
    expect(run.reply().status).toBe('error');
    expect(run.reply().error).toBeTruthy();
    const [kept] = run.ended;
    expect(kept).toMatchObject({ task: 'Order the blue mug', tabId: 7, ended: 'error' });
    expect(kept && tabsOf(kept)).toEqual([7]);
    expect(kept && resumeState(kept).sites).toEqual(['shop.example']);
    expect(await loadCheckpoint(4)).not.toBeNull();
  });

  it('clears what an earlier task left once one ends well', async () => {
    const failed = start(
      new MockLanguageModelV4({
        doStream: async () => {
          throw new Error('The model broke.');
        },
      }),
      testPanel(5),
    );
    await failed.done;
    expect(await loadCheckpoint(5)).not.toBeNull();
    const next = start([{ text: 'Done.' }], testPanel(5));
    await next.done;
    expect(next.ended).toEqual([null]);
    expect(await loadCheckpoint(5)).toBeNull();
  });
});

describe('outcomeOf', () => {
  it('names the site a page was read from, with its size, instead of the page', () => {
    const page = `<page_content url="https://shop.example/mugs">\n${'x'.repeat(700)}\n</page_content>`;
    expect(outcomeOf(page)).toBe('shop.example · ~218 tokens');
  });

  it('keeps the first paragraph, cut short when it is long', () => {
    expect(outcomeOf('Clicked.\n\n<page_content url="https://a.example/">…')).toBe('Clicked.');
    const long = outcomeOf('y'.repeat(400));
    expect(long).toHaveLength(160);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('replyAnnouncement', () => {
  const reply = (fields: Partial<ChatMessage>): ChatMessage => ({
    id: 'r',
    role: 'assistant',
    text: '',
    status: 'done',
    ...fields,
  });

  it('reads the start of the answer, without the markdown', () => {
    expect(replyAnnouncement(reply({ text: 'The **blue** mug costs $12.' }))).toBe(
      'Tabnaut replied: The blue mug costs $12.',
    );
    expect(replyAnnouncement(reply({ text: 'z'.repeat(500) }))).toBe(
      `Tabnaut replied: ${'z'.repeat(300)}…`,
    );
  });

  it('says what went wrong, or that it stopped', () => {
    expect(replyAnnouncement(reply({ status: 'error', error: 'No key.' }))).toBe(
      'Tabnaut stopped with an error: No key.',
    );
    expect(replyAnnouncement(reply({ status: 'stopped' }))).toBe('Tabnaut stopped.');
  });
});

describe('resumeState', () => {
  it('takes only what the checkpoint has', () => {
    const checkpoint: AgentCheckpoint = {
      tabId: 3,
      task: 'Find a mug',
      messages: [],
      steps: 2,
      savedAt: 1,
    };
    expect(resumeState(checkpoint)).toEqual({ messages: [], steps: 2 });
    expect(tabsOf(checkpoint)).toEqual([3]);
  });
});
