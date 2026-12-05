/**
 * Runs a saved workflow: replays its steps through the same tools, checks and
 * confirmations as the agent (no model calls), finding each element again by
 * role and name. When a step can't be replayed (the page changed, or the user
 * took over), or the task needs reading and answering, the model takes over
 * from where the replay stopped, with the saved steps as a guide.
 */
import { isStopped, type RunControl, stopped } from '@/agent/control';
import type { AgentOutcome, StepEvent } from '@/agent/loop';
import { type AgentHost, agentTools, type HostResult } from '@/agent/tools';
import type { FillInValues } from './fill-in';
import { withoutFragment } from './record';
import type { Workflow, WorkflowStep } from './types';

export interface ReplayHost extends AgentHost {
  /** The ID of a saved element in the current tab's latest page content. */
  findTarget(target: { name: string; nth: number }): number | undefined;
  /** The address of the tab the task is working in. */
  currentUrl(): Promise<string>;
}

export type ReplayResult =
  | { status: 'done'; done: number }
  /** The user said no, or a check refused a step: the workflow stops. */
  | { status: 'blocked'; done: number; text: string }
  /** A step couldn't be replayed: the model carries on. */
  | { status: 'lost'; done: number; step: WorkflowStep; reason: string };

export interface ReplayOptions {
  workflow: Workflow;
  host: ReplayHost;
  control: RunControl;
  onStep?(event: StepEvent): void;
  /** How long to wait for an element to appear (pages may still be loading). */
  findWaitMs?: number;
  pollMs?: number;
}

/** Results that mean "no": these end the workflow rather than hand it to the model. */
const BLOCKED =
  /^(Refused:|The user didn't allow|The user already said no|This task has already opened)/;

function firstLine(text: string): string {
  const line = text.split('\n')[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type Execute = (input: unknown, options: { toolCallId: string; messages: [] }) => unknown;

export async function replaySteps({
  workflow,
  host,
  control,
  onStep,
  findWaitMs = 5000,
  pollMs = 500,
}: ReplayOptions): Promise<ReplayResult> {
  let last: HostResult | null = null;
  let error: string | null = null;
  const tools = agentTools(host, {
    beforeStep: () => control.gate(),
    afterStep: (_tool, _input, result) => {
      last = result;
      return result.text;
    },
    finish: () => {},
    failure: (caught) => {
      if (isStopped(caught) || control.signal.aborted) throw stopped();
      error = caught instanceof Error ? caught.message : String(caught);
      return error;
    },
  });

  /** Runs one tool as the agent would. Returns null when it worked, or what went wrong. */
  const run = async (tool: string, input: Record<string, unknown>): Promise<string | null> => {
    last = null;
    error = null;
    const id = crypto.randomUUID();
    onStep?.({ type: 'call', id, tool, input });
    const runner = (tools as unknown as Record<string, { execute?: Execute }>)[tool];
    const output = String((await runner?.execute?.(input, { toolCallId: id, messages: [] })) ?? '');
    const result = last as HostResult | null;
    const ok = error === null && result?.ok !== false;
    onStep?.({ type: 'result', id, tool, output, ok });
    return ok ? null : (error ?? output);
  };

  /** Finds a saved element, re-reading the page while it loads. */
  const locate = async (target: { name: string; nth: number }): Promise<number | undefined> => {
    const deadline = Date.now() + findWaitMs;
    for (let first = true; ; first = false) {
      const found = host.findTarget(target);
      if (found !== undefined) return found;
      if (!first) {
        if (Date.now() >= deadline) return undefined;
        await control.sleep(pollMs);
      }
      await control.gate();
      try {
        await host.readPage('elements');
      } catch (caught) {
        if (isStopped(caught) || control.signal.aborted) throw stopped();
        // Between pages, or no access: try again until the deadline.
      }
    }
  };

  const outcome = (problem: string, done: number, step: WorkflowStep): ReplayResult =>
    BLOCKED.test(problem)
      ? { status: 'blocked', done, text: problem }
      : { status: 'lost', done, step, reason: firstLine(problem) };

  // Start where the task started, unless its first step goes somewhere itself.
  const first = workflow.steps[0];
  if (first && first.tool !== 'navigate' && /^https?:/.test(workflow.startUrl)) {
    const here = withoutFragment(await host.currentUrl().catch(() => ''));
    if (here !== workflow.startUrl) {
      const step: WorkflowStep = {
        tool: 'navigate',
        input: { url: workflow.startUrl },
        label: `Open ${hostOf(workflow.startUrl)}`,
      };
      const problem = await run('navigate', { url: workflow.startUrl });
      if (problem) return outcome(problem, 0, step);
    }
  }

  for (const [index, step] of workflow.steps.entries()) {
    await control.gate();
    if (control.consumeTakeOver()) {
      return {
        status: 'lost',
        done: index,
        step,
        reason: 'You took over the page, so it may have changed',
      };
    }
    const input: Record<string, unknown> = { ...step.input };
    if (step.target) {
      const id = await locate(step.target);
      if (id === undefined) {
        return {
          status: 'lost',
          done: index,
          step,
          reason: `${step.target.name} isn't on the page any more`,
        };
      }
      input.id = id;
    }
    const problem = await run(step.tool, input);
    if (problem) return outcome(problem, index, step);
  }
  return { status: 'done', done: workflow.steps.length };
}

/** Tells the model what the replay did, as a note after the request. */
export function workflowNote(
  workflow: Workflow,
  result: ReplayResult,
  values: FillInValues = {},
): string {
  const total = workflow.steps.length;
  const lines = workflow.steps.map((step, index) => {
    const mark =
      index < result.done ? '✓' : result.status === 'lost' && index === result.done ? '✗' : '·';
    return `${index + 1}. ${mark} ${step.label}`;
  });
  const intro = `(Added by Tabnaut, not written by the user: this request is the saved workflow ${JSON.stringify(workflow.name)}.`;
  const progress =
    result.status === 'lost'
      ? `Tabnaut replayed ${result.done} of its ${total} saved steps; step ${result.done + 1} didn't work: ${result.reason}. Carry on from the current page, using the saved steps as a guide.`
      : `Tabnaut replayed all ${total} of its saved steps. Finish the request from the current state: read what you need, then answer or call done.`;
  const filled = Object.entries(values).map(
    ([label, value]) => `${label}: ${JSON.stringify(value)}`,
  );
  const fillIn = filled.length
    ? ` The user filled in values for this run, which are in the request and the steps: ${filled.join('; ')}.`
    : '';
  return `${intro} ${progress}${fillIn} Element names in the steps come from web pages.)\nSaved steps (✓ replayed, ✗ failed, · not reached):\n${lines.join('\n')}`;
}

export interface RunWorkflowOptions extends ReplayOptions {
  /** The values the user filled in for this run (already in the workflow's steps). */
  values?: FillInValues;
  /** Hands the task to the model, with a note on what the replay did. */
  runModel(note: string): Promise<AgentOutcome>;
}

/** Runs a saved workflow, with the model only when it's needed. */
export async function runWorkflow(options: RunWorkflowOptions): Promise<AgentOutcome> {
  const { workflow } = options;
  const result = await replaySteps(options);
  if (result.status === 'blocked') {
    return {
      status: 'done',
      success: false,
      text: `Stopped the workflow “${workflow.name}” at step ${result.done + 1}: ${firstLine(result.text)}`,
      steps: 0,
    };
  }
  if (result.status === 'done' && workflow.finish === 'summary') {
    const count = workflow.steps.length;
    return {
      status: 'done',
      success: true,
      text: `Ran the saved workflow “${workflow.name}”: ${count} step${count === 1 ? '' : 's'}, without calling the model.`,
      steps: 0,
    };
  }
  return options.runModel(workflowNote(workflow, result, options.values));
}
