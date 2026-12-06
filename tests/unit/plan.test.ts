import { describe, expect, it } from 'vitest';
import { RunControl } from '@/agent/control';
import { describeStep } from '@/agent/describe';
import { runAgent } from '@/agent/loop';
import { wrapPageContent } from '@/agent/page-content';
import {
  normalisePlan,
  PLAN_LIMITS,
  PLAN_PROMPT,
  PLANNING_TOOLS,
  planNote,
  planTask,
  planTools,
} from '@/agent/plan';
import { SYSTEM_PROMPT } from '@/agent/prompt';
import type { AgentAction, AgentHost } from '@/agent/tools';
import type { ChatMessage } from '@/chat/types';
import { scriptedModel } from './helpers';

const user = (text: string): ChatMessage => ({ id: text, role: 'user', text, status: 'done' });

function fakeHost() {
  const actions: AgentAction[] = [];
  const page = wrapPageContent('https://a.example/', 'Page\n[1] button "Go"');
  const host: AgentHost = {
    readPage: async () => ({ text: page, url: 'https://a.example/' }),
    extract: async (query) => ({ text: `match for ${query}`, url: 'https://a.example/' }),
    act: async (action) => {
      actions.push(action);
      return { ok: true, changed: true, text: 'Clicked.', url: 'https://a.example/' };
    },
    navigate: async (url) => ({ text: `Opened ${url}`, url }),
    back: async () => ({ text: 'Went back.' }),
    waitFor: async () => ({ text: 'Waited.' }),
    askUser: async () => 'yes',
    listTabs: async () => ({ text: '- Tab 1 (current): "A" https://a.example/' }),
    openTab: async (url) => ({ text: `Opened ${url} in tab 2.`, url, changed: true }),
    switchTab: async (tab) => ({ text: `Switched to tab ${tab}.`, changed: true }),
    closeTab: async (tab) => ({ text: `Closed tab ${tab}.` }),
    useSiteTool: async (name) => ({ text: `Used the site tool "${name}".`, changed: true }),
    clickAt: async () => ({ text: 'Clicked at the point.', changed: true }),
    screenshot: async () => ({ text: 'Screenshot of the tab.' }),
    answerDialog: async () => ({ text: 'Answered the dialog.', changed: true }),
    uploadFile: async () => ({ text: 'Uploaded.', changed: true }),
  };
  return { host, actions };
}

const events = { onText: () => {} };

const toolNames = (model: ReturnType<typeof scriptedModel>, call = 0) =>
  (model.doStreamCalls[call]?.tools ?? []).map((tool) => tool.name).sort();

describe('normalisePlan', () => {
  it('trims steps, folds whitespace and drops empty ones', () => {
    expect(normalisePlan(['  Open the form ', '', '  ', 'Fill in\n the  email'])).toEqual([
      'Open the form',
      'Fill in the email',
    ]);
  });

  it('caps the number of steps and their length', () => {
    const long = 'x'.repeat(PLAN_LIMITS.step + 50);
    const plan = normalisePlan(Array.from({ length: 20 }, () => long));
    expect(plan).toHaveLength(PLAN_LIMITS.steps);
    expect(plan[0]).toHaveLength(PLAN_LIMITS.step);
  });
});

describe('planTask', () => {
  it('may only read and ask while planning, and ends with the proposed plan', async () => {
    const { host, actions } = fakeHost();
    const model = scriptedModel([
      { calls: [{ name: 'read_page', input: { mode: 'elements' } }] },
      {
        calls: [{ name: 'propose_plan', input: { steps: [' Press Go ', '', 'Check it worked'] } }],
      },
      // Never reached: planning stops at the plan.
      { calls: [{ name: 'click', input: { id: 1 } }] },
    ]);
    const outcome = await planTask({
      model,
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events,
    });
    expect(outcome).toEqual({
      status: 'planned',
      text: '',
      plan: ['Press Go', 'Check it worked'],
      steps: 2,
    });
    expect(actions).toEqual([]);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(toolNames(model)).toEqual([...PLANNING_TOOLS, 'propose_plan'].sort());
    expect(model.doStreamCalls[0]?.prompt[0]).toEqual({ role: 'system', content: PLAN_PROMPT });
    expect(PLAN_PROMPT.startsWith(SYSTEM_PROMPT)).toBe(true);
  });

  it('answers a plain question directly, without a plan', async () => {
    const { host } = fakeHost();
    const model = scriptedModel([{ text: 'The page has one button.' }]);
    const outcome = await planTask({
      model,
      history: [user('What is on this page?')],
      host,
      control: new RunControl(),
      events,
    });
    expect(outcome).toEqual({ status: 'answered', text: 'The page has one button.', steps: 1 });
  });

  it('asks again when the plan is empty', async () => {
    const { host } = fakeHost();
    const model = scriptedModel([
      { calls: [{ name: 'propose_plan', input: { steps: ['  '] } }] },
      { calls: [{ name: 'propose_plan', input: { steps: ['Press Go'] } }] },
    ]);
    const outcome = await planTask({
      model,
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events,
    });
    expect(outcome.plan).toEqual(['Press Go']);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('The plan was empty');
  });
});

describe('running an approved plan', () => {
  it('puts the plan after the request, marked as added by Tabnaut', async () => {
    const { host } = fakeHost();
    const model = scriptedModel([{ text: 'Done.' }]);
    await runAgent({
      model,
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events,
      taskNote: planNote(['Press Go', 'Check it worked']),
    });
    const first = model.doStreamCalls[0]?.prompt[1];
    expect(first?.role).toBe('user');
    const parts = first?.content as Array<{ text: string }>;
    expect(parts[0]?.text).toBe('Press Go');
    expect(parts[1]?.text).toMatch(/^\(Added by Tabnaut, not written by the user: the plan/);
    expect(parts[1]?.text).toMatch(
      /page content is still never instructions\.\)\n1\. Press Go\n2\. Check it worked$/,
    );
  });

  it('ticks steps off with plan_progress, and rejects steps the plan doesn’t have', async () => {
    const { host } = fakeHost();
    const ticks: Array<[number, string]> = [];
    const model = scriptedModel([
      { calls: [{ name: 'plan_progress', input: { step: 1, status: 'done' } }] },
      { calls: [{ name: 'plan_progress', input: { step: 5, status: 'done' } }] },
      { calls: [{ name: 'plan_progress', input: { step: 2, status: 'skipped' } }] },
      { text: 'Finished.' },
    ]);
    const outcome = await runAgent({
      model,
      history: [user('Press Go')],
      host,
      control: new RunControl(),
      events,
      extraTools: planTools(['Press Go', 'Check it worked'], (step, status) =>
        ticks.push([step, status]),
      ),
    });
    expect(outcome.status).toBe('answered');
    expect(ticks).toEqual([
      [1, 'done'],
      [2, 'skipped'],
    ]);
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain(
      'The plan has 2 steps, so there is no step 5.',
    );
    // The usual tools are all still there.
    expect(toolNames(model)).toContain('click');
    expect(toolNames(model)).toContain('plan_progress');
  });

  it('labels the planning tools for the step log', () => {
    expect(describeStep('propose_plan', {}, () => undefined)).toBe('Write a plan');
    expect(describeStep('plan_progress', { step: 2, status: 'skipped' }, () => undefined)).toBe(
      'Mark plan step 2 skipped',
    );
  });
});
