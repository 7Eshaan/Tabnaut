import { describe, expect, it, vi } from 'vitest';
import { RunControl } from '@/agent/control';
import type { AgentOutcome } from '@/agent/loop';
import type { AgentAction, HostResult } from '@/agent/tools';
import {
  askLabels,
  canAsk,
  cleanLabel,
  suggestLabel,
  withAsks,
  withValues,
} from '@/workflows/fill-in';
import { type ReplayHost, replaySteps, runWorkflow, workflowNote } from '@/workflows/replay';
import { parseWorkflows } from '@/workflows/store';
import { type Workflow, type WorkflowDraft, workflowSchema } from '@/workflows/types';

const draft: WorkflowDraft = {
  prompt: 'Sign me up as Ada with ada@example.com, and email ada@example.com the receipt.',
  startUrl: 'https://shop.example/signup',
  steps: [
    {
      tool: 'type',
      target: { name: 'textbox "Full name"', nth: 0 },
      input: { text: 'Ada' },
      label: 'Type "Ada" into textbox "Full name"',
    },
    {
      tool: 'type',
      target: { name: 'textbox "Email"', nth: 0 },
      input: { text: 'ada@example.com' },
      label: 'Type "ada@example.com" into textbox "Email"',
    },
    {
      tool: 'type',
      target: { name: 'textbox "Confirm email"', nth: 0 },
      input: { text: 'ada@example.com' },
      label: 'Type "ada@example.com" into textbox "Confirm email"',
    },
    {
      tool: 'click',
      target: { name: 'button "Create"', nth: 0 },
      input: {},
      label: 'Click button "Create"',
    },
  ],
  finish: 'summary',
};

const saved = (asks: Record<number, string>): Workflow =>
  workflowSchema.parse({
    version: 1,
    id: 'w1',
    name: 'Sign up',
    ...withAsks(draft, asks),
    createdAt: 1,
  });

function fakeHost() {
  const lines = [
    '[3] textbox "Full name"',
    '[4] textbox "Email"',
    '[5] textbox "Confirm email"',
    '[6] button "Create"',
  ];
  const acted: AgentAction[] = [];
  const ok = (text: string): HostResult => ({ text, changed: true });
  const host: ReplayHost = {
    findTarget: (target) => {
      const line = lines.filter((entry) => entry.endsWith(` ${target.name}`))[target.nth];
      return line ? Number(/\[(\d+)\]/.exec(line)?.[1]) : undefined;
    },
    currentUrl: async () => 'https://shop.example/signup',
    readPage: async () => ({ text: lines.join('\n') }),
    extract: async () => ({ text: '' }),
    act: async (action) => {
      acted.push(action);
      return ok(`Did ${action.type}`);
    },
    navigate: async (to) => ok(`Opened ${to}`),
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
  return { host, acted };
}

describe('labels', () => {
  it('suggests the element’s name, and cleans what the user types', () => {
    expect(suggestLabel(draft.steps[1] as Workflow['steps'][number])).toBe('Email');
    expect(
      suggestLabel({ tool: 'type', target: { name: 'searchbox', nth: 0 }, input: {}, label: '' }),
    ).toBe('searchbox');
    expect(cleanLabel('  Your {"email"}\n address  ')).toBe('Your email address');
    expect(cleanLabel('x'.repeat(60))).toHaveLength(40);
  });

  it('only typing into an element can ask', () => {
    expect(draft.steps.map((step) => canAsk(step))).toEqual([true, true, true, false]);
  });
});

describe('saving with fill-in values', () => {
  it('saves no typed text for the steps that ask, and puts the label in the request', () => {
    const workflow = saved({ 1: 'Email', 2: 'Email' });
    expect(workflow.steps[1]).toEqual({
      tool: 'type',
      target: { name: 'textbox "Email"', nth: 0 },
      input: { text: '' },
      label: 'Type {Email} into textbox "Email"',
      ask: { label: 'Email' },
    });
    expect(workflow.steps[0]?.input.text).toBe('Ada');
    expect(workflow.prompt).toBe('Sign me up as Ada with {Email}, and email {Email} the receipt.');
    expect(JSON.stringify(workflow)).not.toContain('ada@example.com');
    // Steps with the same label share one value.
    expect(askLabels(workflow)).toEqual(['Email']);
  });

  it('leaves short or partial matches in the request alone', () => {
    const named = withAsks(
      {
        ...draft,
        prompt: 'Sign Adam up as Ada',
      },
      { 0: 'Name' },
    );
    expect(named.prompt).toBe('Sign Adam up as {Name}');
    const short = withAsks(
      {
        ...draft,
        prompt: 'Use 7 and 17',
        steps: [{ ...(draft.steps[0] as Workflow['steps'][number]), input: { text: '7' } }],
      },
      { 0: 'Number' },
    );
    expect(short.prompt).toBe('Use 7 and 17');
  });

  it('rejects a saved step that asks but kept its text, or isn’t typing', () => {
    const workflow = saved({ 1: 'Email' });
    const kept = structuredClone(workflow);
    (kept.steps[1] as Workflow['steps'][number]).input.text = 'ada@example.com';
    const click = structuredClone(workflow);
    (click.steps[3] as Workflow['steps'][number]).ask = { label: 'Button' };
    expect(parseWorkflows([kept, click, workflow]).map((entry) => entry.id)).toEqual(['w1']);
    expect(parseWorkflows([kept, click])).toEqual([]);
  });
});

describe('running with fill-in values', () => {
  it('types this run’s values, shared between steps with the same label', async () => {
    const workflow = withValues(saved({ 0: 'Name', 1: 'Email', 2: 'Email' }), {
      Name: 'Grace',
      Email: 'grace@example.com',
    });
    expect(workflow.prompt).toBe(
      'Sign me up as Grace with grace@example.com, and email grace@example.com the receipt.',
    );
    expect(workflow.steps[1]?.label).toBe('Type "grace@example.com" into textbox "Email"');
    const { host, acted } = fakeHost();
    const result = await replaySteps({ workflow, host, control: new RunControl() });
    expect(result).toEqual({ status: 'done', done: 4 });
    expect(acted.filter((action) => action.type === 'type')).toEqual([
      { type: 'type', id: 3, text: 'Grace', clear: true },
      { type: 'type', id: 4, text: 'grace@example.com', clear: true },
      { type: 'type', id: 5, text: 'grace@example.com', clear: true },
    ]);
  });

  it('won’t run without every value', () => {
    expect(() => withValues(saved({ 1: 'Email' }), {})).toThrow('No value for Email');
    expect(() => withValues(saved({ 1: 'Email' }), { Email: '  ' })).toThrow();
  });

  it('tells the model the values when it has to finish', async () => {
    const values = { Email: 'grace@example.com' };
    const workflow = { ...withValues(saved({ 1: 'Email' }), values), finish: 'model' as const };
    const { host } = fakeHost();
    const runModel = vi.fn(
      async (_note: string): Promise<AgentOutcome> => ({
        status: 'answered',
        text: 'ok',
        steps: 1,
      }),
    );
    await runWorkflow({ workflow, host, control: new RunControl(), runModel, values });
    const note = runModel.mock.calls[0]?.[0] ?? '';
    expect(note).toContain(
      'The user filled in values for this run, which are in the request and the steps: Email: "grace@example.com".',
    );
    expect(note).toContain('2. ✓ Type "grace@example.com" into textbox "Email"');
    expect(workflowNote(workflow, { status: 'done', done: 4 })).not.toContain('filled in');
  });
});
