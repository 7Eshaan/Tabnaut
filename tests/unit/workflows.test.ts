import { describe, expect, it, vi } from 'vitest';
import { RunControl } from '@/agent/control';
import type { AgentOutcome, StepEvent } from '@/agent/loop';
import type { AgentAction, HostResult } from '@/agent/tools';
import { WorkflowRecorder, withoutFragment } from '@/workflows/record';
import { type ReplayHost, replaySteps, runWorkflow, workflowNote } from '@/workflows/replay';
import { parseWorkflows } from '@/workflows/store';
import type { Workflow } from '@/workflows/types';

const signup: Workflow = {
  version: 1,
  id: 'w1',
  name: 'Sign up',
  prompt: 'Sign me up as Ada',
  startUrl: 'https://shop.example/signup',
  steps: [
    {
      tool: 'type',
      target: { name: 'textbox "Name"', nth: 0 },
      input: { text: 'Ada' },
      label: 'Type "Ada" into textbox "Name"',
    },
    {
      tool: 'click',
      target: { name: 'button "Create"', nth: 0 },
      input: {},
      label: 'Click button "Create"',
    },
  ],
  finish: 'summary',
  createdAt: 1,
};

/** A page as lines of snapshot text, and a host that acts on it. */
function fakeHost(options: { url?: string; lines?: string[]; result?: Partial<HostResult> } = {}) {
  let url = options.url ?? 'https://shop.example/signup';
  let lines = options.lines ?? ['[3] textbox "Name"', '[5] button "Create"'];
  const acted: AgentAction[] = [];
  const opened: string[] = [];
  const ok = (text: string): HostResult => ({ text, changed: true, ...options.result });
  const host: ReplayHost & { setLines(next: string[]): void } = {
    setLines: (next) => {
      lines = next;
    },
    findTarget: (target) => {
      const matches = lines.filter((line) => line.endsWith(` ${target.name}`));
      const line = matches[target.nth];
      return line ? Number(/\[(\d+)\]/.exec(line)?.[1]) : undefined;
    },
    currentUrl: async () => url,
    readPage: async () => ({ text: lines.join('\n') }),
    extract: async () => ({ text: '' }),
    act: async (action) => {
      acted.push(action);
      return ok(`Did ${action.type}`);
    },
    navigate: async (to) => {
      opened.push(to);
      url = to;
      return ok(`Opened ${to}`);
    },
    back: async () => ok('Went back.'),
    waitFor: async () => ok('Waited.'),
    askUser: async () => '',
    listTabs: async () => ({ text: '- Tab 1' }),
    openTab: async (to) => ok(`Opened ${to} in tab 2`),
    switchTab: async () => ok('Switched.'),
    closeTab: async () => ok('Closed.'),
    useSiteTool: async () => ok('Used.'),
    clickAt: async () => ok('Clicked at the point.'),
    screenshot: async () => ok('Screenshot of the tab.'),
    answerDialog: async () => ok('Answered the dialog.'),
    uploadFile: async () => ok('Uploaded.'),
  };
  return { host, acted, opened };
}

describe('WorkflowRecorder', () => {
  it('keeps the steps that worked, with their elements by name', () => {
    const recorder = new WorkflowRecorder();
    const locate = (id: number) => ({ name: id === 3 ? 'textbox "Name"' : 'button "Go"', nth: 0 });
    recorder.call('1', 'read_page', { mode: 'elements' }, 'Read the page', locate);
    recorder.result('1', true);
    recorder.call('2', 'type', { id: 3, text: 'Ada' }, 'Type "Ada"', locate);
    recorder.result('2', true);
    recorder.call('3', 'click', { id: 9 }, 'Click button "Go"', locate);
    recorder.result('3', false);
    recorder.call('4', 'done', { summary: 'ok', success: true }, 'Finish', locate);
    const draft = recorder.draft('Sign me up', 'https://shop.example/signup#top', false);
    expect(draft).toEqual({
      prompt: 'Sign me up',
      startUrl: 'https://shop.example/signup',
      steps: [
        {
          tool: 'type',
          target: { name: 'textbox "Name"', nth: 0 },
          input: { text: 'Ada' },
          label: 'Type "Ada"',
        },
      ],
      finish: 'summary',
    });
  });

  it('leaves the finish to the model when the task gathered information or answered', () => {
    const recorder = new WorkflowRecorder();
    recorder.call(
      '1',
      'navigate',
      { url: 'https://a.example/' },
      'Open a.example',
      () => undefined,
    );
    recorder.result('1', true);
    expect(recorder.draft('p', '', true)?.finish).toBe('model');
    recorder.call('2', 'note', { text: 'Price €5' }, 'Note', () => undefined);
    recorder.result('2', true);
    expect(recorder.draft('p', '', false)?.finish).toBe('model');
  });

  it('offers nothing when there is nothing to replay, or an element couldn’t be named', () => {
    const empty = new WorkflowRecorder();
    empty.call('1', 'read_page', { mode: 'elements' }, 'Read', () => undefined);
    expect(empty.draft('p', '', false)).toBeNull();
    const broken = new WorkflowRecorder();
    broken.call('1', 'click', { id: 4 }, 'Click', () => undefined);
    broken.result('1', true);
    expect(broken.draft('p', '', false)).toBeNull();
  });

  it('drops the fragment from the start address', () => {
    expect(withoutFragment('https://a.example/x?y=1#z')).toBe('https://a.example/x?y=1');
    expect(withoutFragment('not a url')).toBe('not a url');
  });
});

describe('parseWorkflows', () => {
  it('keeps valid workflows, newest first', () => {
    const newer = { ...signup, id: 'w2', createdAt: 2 };
    const parsed = parseWorkflows([signup, { ...signup, steps: [] }, 'junk', newer]);
    expect(parsed.map((workflow) => workflow.id)).toEqual(['w2', 'w1']);
    expect(parseWorkflows(undefined)).toEqual([]);
  });

  it('refuses steps with tools that aren’t replayed', () => {
    const odd = { ...signup, steps: [{ tool: 'done', input: {}, label: 'Finish' }] };
    expect(parseWorkflows([odd])).toEqual([]);
  });
});

describe('replaySteps', () => {
  it('replays each step on the element found by name, with no model', async () => {
    const { host, acted, opened } = fakeHost();
    const events: StepEvent[] = [];
    const result = await replaySteps({
      workflow: signup,
      host,
      control: new RunControl(),
      onStep: (event) => events.push(event),
    });
    expect(result).toEqual({ status: 'done', done: 2 });
    expect(opened).toEqual([]);
    expect(acted).toEqual([
      { type: 'type', id: 3, text: 'Ada', clear: true },
      { type: 'click', id: 5 },
    ]);
    expect(events.map((event) => [event.type, event.tool])).toEqual([
      ['call', 'type'],
      ['result', 'type'],
      ['call', 'click'],
      ['result', 'click'],
    ]);
  });

  it('opens the start page first when the tab is somewhere else', async () => {
    const { host, opened } = fakeHost({ url: 'https://other.example/' });
    await replaySteps({ workflow: signup, host, control: new RunControl() });
    expect(opened).toEqual(['https://shop.example/signup']);
  });

  it('picks the nth of several elements with the same name', async () => {
    const { host, acted } = fakeHost({
      lines: ['[3] textbox "Name"', '[5] button "Create"', '[8] button "Create"'],
    });
    const second = {
      ...signup,
      steps: [{ ...signup.steps[1], target: { name: 'button "Create"', nth: 1 } }],
    } as Workflow;
    await replaySteps({ workflow: second, host, control: new RunControl() });
    expect(acted).toEqual([{ type: 'click', id: 8 }]);
  });

  it('waits for an element that hasn’t appeared yet', async () => {
    const { host, acted } = fakeHost({ lines: ['[3] textbox "Name"'] });
    let reads = 0;
    host.readPage = async () => {
      reads++;
      if (reads === 2) host.setLines(['[3] textbox "Name"', '[5] button "Create"']);
      return { text: '' };
    };
    const result = await replaySteps({
      workflow: signup,
      host,
      control: new RunControl(),
      pollMs: 1,
    });
    expect(result.status).toBe('done');
    expect(acted.at(-1)).toEqual({ type: 'click', id: 5 });
  });

  it('hands over when an element is gone', async () => {
    const { host } = fakeHost({ lines: ['[3] textbox "Name"'] });
    const result = await replaySteps({
      workflow: signup,
      host,
      control: new RunControl(),
      findWaitMs: 20,
      pollMs: 5,
    });
    expect(result).toMatchObject({
      status: 'lost',
      done: 1,
      reason: `button "Create" isn't on the page any more`,
    });
  });

  it('stops when the user says no or a check refuses', async () => {
    const { host } = fakeHost();
    host.act = async () => ({
      ok: false,
      changed: false,
      text: "The user didn't allow this step: Type. Don't try…",
    });
    const result = await replaySteps({ workflow: signup, host, control: new RunControl() });
    expect(result).toMatchObject({ status: 'blocked', done: 0 });
  });

  it('hands over after the user takes over', async () => {
    const { host } = fakeHost();
    const control = new RunControl();
    control.takeOver();
    setTimeout(() => control.resume(), 5);
    const result = await replaySteps({ workflow: signup, host, control });
    expect(result).toMatchObject({ status: 'lost', done: 0 });
  });
});

describe('runWorkflow', () => {
  const outcome: AgentOutcome = { status: 'done', text: 'Model finished.', steps: 3 };

  it('finishes without the model when the steps are the whole task', async () => {
    const { host } = fakeHost();
    const runModel = vi.fn(async () => outcome);
    const result = await runWorkflow({
      workflow: signup,
      host,
      control: new RunControl(),
      runModel,
    });
    expect(runModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'done',
      success: true,
      text: 'Ran the saved workflow “Sign up”: 2 steps, without calling the model.',
    });
  });

  it('asks the model to finish a task that gathered information', async () => {
    const { host } = fakeHost();
    const runModel = vi.fn(async (_note: string) => outcome);
    const workflow = { ...signup, finish: 'model' } as const;
    await runWorkflow({ workflow, host, control: new RunControl(), runModel });
    expect(runModel.mock.calls[0]?.[0]).toContain('Tabnaut replayed all 2 of its saved steps');
  });

  it('hands a lost replay to the model with what was done', async () => {
    const { host } = fakeHost({ lines: ['[3] textbox "Name"'] });
    const runModel = vi.fn(async (_note: string) => outcome);
    const result = await runWorkflow({
      workflow: signup,
      host,
      control: new RunControl(),
      runModel,
      findWaitMs: 10,
      pollMs: 5,
    });
    expect(result).toBe(outcome);
    const note = runModel.mock.calls[0]?.[0] ?? '';
    expect(note).toContain('Added by Tabnaut, not written by the user');
    expect(note).toContain(`replayed 1 of its 2 saved steps; step 2 didn't work`);
    expect(note).toContain('1. ✓ Type "Ada" into textbox "Name"\n2. ✗ Click button "Create"');
  });

  it('reports a refused step as not completed', async () => {
    const { host } = fakeHost();
    host.act = async () => ({ ok: false, text: 'Refused: Tabnaut never types passwords.' });
    const result = await runWorkflow({
      workflow: signup,
      host,
      control: new RunControl(),
      runModel: async () => outcome,
    });
    expect(result).toMatchObject({
      success: false,
      text: 'Stopped the workflow “Sign up” at step 1: Refused: Tabnaut never types passwords.',
    });
  });

  it('notes element names as coming from pages', () => {
    expect(workflowNote(signup, { status: 'done', done: 2 })).toMatch(
      /Element names in the steps come from web pages/,
    );
  });
});
