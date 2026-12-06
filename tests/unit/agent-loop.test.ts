import { describe, expect, it, vi } from 'vitest';
import { RunControl } from '@/agent/control';
import { GUARD_WARNING, REPEAT_STOP } from '@/agent/guard';
import {
  emptyMessage,
  NOTES_HEADING,
  runAgent,
  STUCK_MESSAGE,
  type StepEvent,
  stepLimitMessage,
  toModelMessages,
} from '@/agent/loop';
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
    clickAt: async () => ({ text: 'Clicked at the point.', changed: true }),
    screenshot: async () => ({ text: 'Screenshot of the tab.' }),
    answerDialog: async () => ({ text: 'Answered the dialog.', changed: true }),
    uploadFile: async () => ({ text: 'Uploaded.', changed: true }),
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
    // Saved before the first step too, so a failure on it can be retried.
    expect(checkpoints).toEqual([0, 1, 2, 3]);
    expect(narration).toEqual(['Clicking Go.']);
    expect(events.filter((event) => event.type === 'result').map((event) => event.ok)).toEqual([
      true,
      true,
      true,
    ]);
    // `done` ends the task without another model call.
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it('marks cache breakpoints for Anthropic: the system prompt and the message before the newest page', async () => {
    const steps: ScriptedStep[] = [
      { calls: [{ name: 'read_page', input: { mode: 'elements' } }] },
      { calls: [{ name: 'click', input: { id: 1 } }] },
      { calls: [{ name: 'done', input: { summary: 'Pressed Go.', success: true } }] },
    ];
    const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } };
    const marked = (prompt: Array<{ role: string; providerOptions?: unknown }>) =>
      prompt.flatMap((message, index) =>
        JSON.stringify(message.providerOptions ?? {}).includes('ephemeral')
          ? [`${index}:${message.role}`]
          : [],
      );

    const { host } = fakeHost();
    const model = scriptedModel(steps, 'anthropic.messages');
    await runAgent({
      model,
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events: { onText: () => {} },
    });
    const [first, second, third] = model.doStreamCalls.map((call) => call.prompt);
    expect(first?.[0]).toMatchObject({
      role: 'system',
      content: SYSTEM_PROMPT,
      providerOptions: cache,
    });
    // No page yet: the last message (the user's) is marked.
    expect(marked(first ?? [])).toEqual(['0:system', '1:user']);
    // Step 2: the page came back in the tool result at 3, so the call before it (2) is marked.
    expect(second?.[3]?.role).toBe('tool');
    expect(marked(second ?? [])).toEqual(['0:system', '2:assistant']);
    // Step 3: that page is pruned; the newest is the click's, at 5.
    expect(marked(third ?? [])).toEqual(['0:system', '4:assistant']);

    // Other providers get the plain system prompt and no markers.
    const plain = scriptedModel(steps);
    await runAgent({
      model: plain,
      history: [user('Press Go')],
      host: fakeHost().host,
      control: new RunControl(),
      events: { onText: () => {} },
    });
    for (const call of plain.doStreamCalls) expect(marked(call.prompt)).toEqual([]);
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
      resume: {
        messages: [{ role: 'user', content: 'Press Go' }],
        steps: 4,
        next: { note: RESUME_NOTE },
      },
    });
    expect((await promise).steps).toBe(5);
    expect(prompts(model)[0]).toContain(RESUME_NOTE.slice(1, 40));
  });

  it('continues a stopped task with the user’s own message, and a fresh step budget', async () => {
    const { host } = fakeHost();
    const read = { calls: [{ name: 'read_page', input: { mode: 'elements' } }] };
    const { model, promise } = run([read, { text: 'Carrying on.' }], host, new RunControl(), {
      maxSteps: 2,
      resume: {
        messages: [{ role: 'user', content: 'Press Go' }],
        steps: 30,
        next: { user: 'continue, but skip the newsletter' },
      },
    });
    expect(await promise).toMatchObject({ status: 'answered', steps: 32 });
    const first = prompts(model)[0] ?? '';
    expect(first).toContain('continue, but skip the newsletter');
    expect(first).toContain(TABS_NOTE.slice(0, 40));
  });

  it('skips the rest of a reply once a step changes what the model was looking at', async () => {
    const { host, actions } = fakeHost({
      act: async (action) => {
        actions.push(action);
        return { ok: true, changed: true, moved: true, text: 'A dialog opened.' };
      },
    });
    const { events, promise } = run(
      [
        {
          calls: [
            { name: 'click', input: { id: 1 } },
            { name: 'click', input: { id: 2 } },
            { name: 'read_page', input: { mode: 'elements' } },
          ],
        },
        { text: 'Ok.' },
      ],
      host,
    );
    await promise;
    // The second click was chosen for the old view; reading is always fine.
    expect(actions).toEqual([{ type: 'click', id: 1 }]);
    const results = events.filter((event) => event.type === 'result');
    expect(results.map((event) => [event.tool, event.ok])).toEqual([
      ['click', true],
      ['click', false],
      ['read_page', true],
    ]);
    expect(results[1]?.type === 'result' && results[1].output).toMatch(/^Skipped: an earlier step/);
  });

  it('still fills several fields from one reply, since typing leaves the page in place', async () => {
    const { host, actions } = fakeHost();
    const { promise } = run(
      [
        {
          calls: [
            { name: 'type', input: { id: 1, text: 'Ada' } },
            { name: 'type', input: { id: 2, text: 'ada@example.com' } },
          ],
        },
        { text: 'Filled in.' },
      ],
      host,
    );
    await promise;
    expect(actions).toHaveLength(2);
  });

  it('runs nothing after done', async () => {
    const { host, actions } = fakeHost();
    const { promise } = run(
      [
        {
          calls: [
            { name: 'done', input: { summary: 'Finished.', success: true } },
            { name: 'click', input: { id: 1 } },
          ],
        },
      ],
      host,
    );
    expect(await promise).toMatchObject({ status: 'done', text: 'Finished.' });
    expect(actions).toEqual([]);
  });

  it('carries on when the checkpoint can’t be saved, and says so', async () => {
    const { host } = fakeHost();
    const failures: unknown[] = [];
    const outcome = await runAgent({
      model: scriptedModel([{ text: 'Done anyway.' }]),
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events: {
        onText: () => {},
        onCheckpoint: () => Promise.reject(new Error('QUOTA_BYTES quota exceeded')),
        onCheckpointError: (error) => failures.push(error),
      },
    });
    expect(outcome).toMatchObject({ status: 'answered', text: 'Done anyway.' });
    expect(failures.length).toBeGreaterThan(0);
  });

  it('says so when the model answers with nothing', async () => {
    const { host } = fakeHost();
    const { promise } = run([{}], host);
    expect(await promise).toEqual({ status: 'empty', text: emptyMessage('stop'), steps: 1 });
    expect(emptyMessage('length')).toMatch(/output limit/);
  });

  it('ends the task when every tab it used is gone', async () => {
    const gone = Object.assign(new Error('All of the task’s tabs were closed.'), { endsRun: true });
    const { host } = fakeHost({
      act: async () => {
        throw gone;
      },
    });
    const { promise } = run([{ calls: [{ name: 'click', input: { id: 1 } }] }], host);
    await expect(promise).rejects.toBe(gone);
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

describe('toModelMessages', () => {
  it('keeps a past task’s notes with its reply, so a follow-up still has them', () => {
    const history: ChatMessage[] = [
      user('Find the cheapest tent'),
      {
        id: 'r',
        role: 'assistant',
        text: 'The Trail 2 is cheapest.',
        status: 'done',
        activity: [
          { id: 'a', kind: 'step', label: 'Read shop.example', status: 'done' },
          {
            id: 'b',
            kind: 'finding',
            label: 'Note: Trail 2, $89…',
            note: 'Trail 2, $89 at shop.example (Tent page)',
            status: 'done',
          },
        ],
      },
    ];
    const [, reply] = toModelMessages(history);
    expect(reply?.content).toBe(
      `The Trail 2 is cheapest.\n\n(${NOTES_HEADING})\n- Trail 2, $89 at shop.example (Tent page)`,
    );
  });
});
