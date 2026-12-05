import { describe, expect, it, vi } from 'vitest';
import { RunControl } from '@/agent/control';
import { GUARD_WARNING, REPEAT_STOP } from '@/agent/guard';
import { runAgent, STUCK_MESSAGE, type StepEvent, stepLimitMessage } from '@/agent/loop';
import { wrapPageContent } from '@/agent/page-content';
import { RESUME_NOTE, SYSTEM_PROMPT, TABS_NOTE, TAKEOVER_NOTE } from '@/agent/prompt';
import type { AgentAction, AgentHost, HostResult } from '@/agent/tools';
import type { ChatMessage } from '@/chat/types';
import { type ScriptedStep, scriptedModel } from './helpers';

const user = (text: string): ChatMessage => ({ id: text, role: 'user', text, status: 'done' });

/** A fake browser: a page whose snapshot text the test controls. */
function fakeHost(overrides: Partial<AgentHost> = {}) {
  const actions: AgentAction[] = [];
  let version = 1;
  const page = () => wrapPageContent('https://a.example/', `Page v${version}\n[1] button "Go"`);
  const host: AgentHost = {
    readPage: async () => ({ text: page(), url: 'https://a.example/' }),
    extract: async (query) => ({ text: `match for ${query}`, url: 'https://a.example/' }),
    act: async (action): Promise<HostResult> => {
      actions.push(action);
      version++;
      return { ok: true, changed: true, text: `Clicked.\n\n${page()}`, url: 'https://a.example/' };
    },
    navigate: async (url) => ({ text: `Opened ${url}`, url }),
    back: async () => ({ text: 'Went back.' }),
    waitFor: async () => ({ text: 'Waited.' }),
    askUser: async () => 'blue',
    listTabs: async () => ({ text: '- Tab 1 (current): "A" https://a.example/' }),
    openTab: async (url) => ({ text: `Opened ${url} in tab 2.`, url, changed: true }),
    switchTab: async (tab) => ({ text: `Switched to tab ${tab}.`, changed: true }),
    closeTab: async (tab) => ({ text: `Closed tab ${tab}.` }),
    useSiteTool: async (name) => ({ text: `Used the site tool "${name}".`, changed: true }),
    ...overrides,
  };
  return { host, actions };
}

function run(steps: ScriptedStep[], host: AgentHost, control = new RunControl(), extra = {}) {
  const model = scriptedModel(steps);
  const events: StepEvent[] = [];
  const checkpoints: number[] = [];
  const narration: string[] = [];
  let streamed = '';
  const promise = runAgent({
    model,
    history: [user('Press Go')],
    host,
    control,
    events: {
      onText: (delta) => {
        streamed += delta;
      },
      onNarration: (text) => narration.push(text),
      onStep: (event) => events.push(event),
      onCheckpoint: (_messages, steps) => {
        checkpoints.push(steps);
      },
    },
    ...extra,
  });
  return { model, events, checkpoints, narration, promise, streamed: () => streamed };
}

const prompts = (model: ReturnType<typeof scriptedModel>) =>
  model.doStreamCalls.map((call) => JSON.stringify(call.prompt));

describe('runAgent', () => {
  it('answers simple questions without tools', async () => {
    const { host } = fakeHost();
    const { model, promise, streamed } = run([{ text: 'Hello there.' }], host);
    expect(await promise).toEqual({ status: 'answered', text: 'Hello there.', steps: 1 });
    expect(streamed()).toBe('Hello there.');
    expect(model.doStreamCalls[0]?.prompt[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
  });

  it('tells the model which tab the request came from, after the user’s words', async () => {
    const { host } = fakeHost();
    const { model, promise } = run([{ text: 'Hello there.' }], host);
    await promise;
    const user = model.doStreamCalls[0]?.prompt.at(-1);
    expect(user?.role).toBe('user');
    const text = JSON.stringify(user?.content);
    expect(text).toContain(TABS_NOTE.slice(0, 40));
    expect(text).toContain('Tab 1 (current): \\"A\\" https://a.example/');
    expect(text.indexOf(TABS_NOTE.slice(0, 20))).toBeGreaterThan(text.indexOf('text'));
  });

  it('leaves the request alone when the tabs can’t be listed', async () => {
    const { host } = fakeHost({ listTabs: async () => ({ ok: false, text: 'All closed.' }) });
    const { model, promise } = run([{ text: 'Hello there.' }], host);
    await promise;
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).not.toContain(TABS_NOTE.slice(0, 40));
  });

  it('reads, acts and finishes with a summary, checkpointing every step', async () => {
    const { host, actions } = fakeHost();
    const { model, events, checkpoints, narration, promise } = run(
      [
        { calls: [{ name: 'read_page', input: { mode: 'elements' } }] },
        { text: 'Clicking Go.', calls: [{ name: 'click', input: { id: 1 } }] },
        { calls: [{ name: 'done', input: { summary: 'Pressed Go.', success: true } }] },
      ],
      host,
    );
    expect(await promise).toEqual({ status: 'done', text: 'Pressed Go.', success: true, steps: 3 });
    expect(actions).toEqual([{ type: 'click', id: 1 }]);
    expect(checkpoints).toEqual([1, 2, 3]);
    expect(narration).toEqual(['Clicking Go.']);
    expect(events.filter((event) => event.type === 'result').map((event) => event.ok)).toEqual([
      true,
      true,
      true,
    ]);
    // `done` ends the task without another model call.
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it('sends only the newest page content to the model', async () => {
    const { host } = fakeHost();
    const { model, promise } = run(
      [
        { calls: [{ name: 'read_page', input: { mode: 'elements' } }] },
        { calls: [{ name: 'click', input: { id: 1 } }] },
      ],
      host,
    );
    await promise;
    const third = prompts(model)[2] ?? '';
    expect(third).toContain('Page v2');
    expect(third).not.toContain('Page v1');
    expect(third).toContain('removed to save space');
  });

  it('reports failed steps to the model and the step log', async () => {
    const { host } = fakeHost({
      act: async () => {
        throw new Error('The tab Tabnaut was working in has been closed.');
      },
    });
    const { model, events, promise } = run(
      [{ calls: [{ name: 'click', input: { id: 1 } }] }],
      host,
    );
    await promise;
    const result = events.find((event) => event.type === 'result');
    expect(result).toMatchObject({ ok: false, output: expect.stringContaining('has been closed') });
    expect(prompts(model)[1]).toContain('has been closed');
  });

  it('warns, then stops, when the same action keeps changing nothing', async () => {
    const { host } = fakeHost({
      act: async () => ({ ok: true, changed: false, text: 'Nothing visible changed.', url: 'u' }),
    });
    const click = { calls: [{ name: 'click', input: { id: 1 } }] };
    const { model, promise } = run(
      Array.from({ length: 10 }, () => click),
      host,
    );
    const outcome = await promise;
    expect(outcome).toEqual({ status: 'stuck', text: STUCK_MESSAGE, steps: REPEAT_STOP });
    expect(prompts(model)[3]).toContain(GUARD_WARNING);
  });

  it('stops at the step limit', async () => {
    const { host } = fakeHost();
    const read = { calls: [{ name: 'read_page', input: { mode: 'elements' } }] };
    const { promise } = run([read, read, read], host, new RunControl(), { maxSteps: 2 });
    expect(await promise).toEqual({ status: 'step-limit', text: stepLimitMessage(2), steps: 2 });
  });

  it('passes the user’s answer back to the model', async () => {
    const { host } = fakeHost();
    const { model, promise } = run(
      [{ calls: [{ name: 'ask_user', input: { question: 'Which colour?' } }] }],
      host,
    );
    await promise;
    expect(prompts(model)[1]).toContain('The user answered: \\"blue\\"');
  });

  it('stops while waiting for the user', async () => {
    const control = new RunControl();
    const { host } = fakeHost({ askUser: () => new Promise<string>(() => {}) });
    const { promise } = run(
      [{ calls: [{ name: 'ask_user', input: { question: 'Which?' } }] }],
      host,
      control,
    );
    setTimeout(() => control.stop(), 20);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('waits while paused and tells the model when the user took over', async () => {
    const control = new RunControl();
    control.takeOver();
    const { host } = fakeHost();
    const { model, promise } = run([{ text: 'Ok.' }], host, control);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(model.doStreamCalls).toHaveLength(0);
    control.resume();
    await promise;
    expect(prompts(model)[0]).toContain(TAKEOVER_NOTE.slice(1, 40));
  });

  it('resumes from a checkpoint with a note that the page may have changed', async () => {
    const { host } = fakeHost();
    const { model, promise } = run([{ text: 'Continuing.' }], host, new RunControl(), {
      resume: { messages: [{ role: 'user', content: 'Press Go' }], steps: 4 },
    });
    expect((await promise).steps).toBe(5);
    expect(prompts(model)[0]).toContain(RESUME_NOTE.slice(1, 40));
  });

  it('types and presses Enter for press_enter', async () => {
    const act = vi.fn(async (_action: AgentAction) => ({ ok: true, changed: true, text: 'ok' }));
    const { host } = fakeHost({ act });
    const { promise } = run(
      [{ calls: [{ name: 'type', input: { id: 3, text: 'cats', press_enter: true } }] }],
      host,
    );
    await promise;
    expect(act.mock.calls.map(([action]) => action)).toEqual([
      { type: 'type', id: 3, text: 'cats', clear: true },
      { type: 'press_key', id: 3, key: 'Enter' },
    ]);
  });

  it('works across tabs, keeps notes when old pages are removed, and returns a table', async () => {
    const opened: string[] = [];
    const switched: number[] = [];
    const { host } = fakeHost({
      openTab: async (url) => {
        opened.push(url);
        return { text: wrapPageContent(url, 'Shop B\nPrice $189'), url, changed: true };
      },
      switchTab: async (tab) => {
        switched.push(tab);
        return { text: wrapPageContent('https://a.example/', 'Shop A'), changed: true };
      },
    });
    const usage: number[] = [];
    const { model, promise } = run(
      [
        { calls: [{ name: 'read_page', input: { mode: 'elements' } }] },
        { calls: [{ name: 'note', input: { text: 'Shop A: $199' } }] },
        { calls: [{ name: 'open_tab', input: { url: 'https://b.example/' } }] },
        { calls: [{ name: 'note', input: { text: 'Shop B: $189' } }] },
        { calls: [{ name: 'switch_tab', input: { tab: 1 } }] },
        {
          calls: [
            {
              name: 'done',
              input: {
                summary: 'Shop B is cheaper.',
                success: true,
                table: {
                  columns: ['Shop', 'Price'],
                  rows: [['A', '$199', 'extra cell'], ['B']],
                },
              },
            },
          ],
        },
      ],
      host,
      new RunControl(),
      {
        events: {
          onText: () => {},
          onUsage: (step: { inputTokens?: number }) => usage.push(step.inputTokens ?? 0),
        },
      },
    );
    const outcome = await promise;
    expect(outcome.table).toEqual({
      columns: ['Shop', 'Price'],
      rows: [
        ['A', '$199'],
        ['B', ''],
      ],
    });
    expect(opened).toEqual(['https://b.example/']);
    expect(switched).toEqual([1]);
    // Every model call is counted.
    expect(usage).toHaveLength(6);
    // Page content from earlier tabs is gone, but both notes are still there.
    const last = prompts(model)[5] ?? '';
    expect(last).not.toContain('Price $189');
    expect(last).toContain('Shop A: $199');
    expect(last).toContain('Shop B: $189');
    expect(last).toContain('Noted (2 notes so far)');
  });
});
