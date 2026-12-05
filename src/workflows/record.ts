/**
 * Records a task's steps as it runs, for "Save as workflow". Only steps that
 * worked are kept, each with its element saved by role and name.
 */
import {
  GATHERING_TOOLS,
  REPLAYED_TOOLS,
  type ReplayedTool,
  WORKFLOW_LIMITS,
  type WorkflowDraft,
  type WorkflowStep,
} from './types';

const REPLAYED = new Set<string>(REPLAYED_TOOLS);

export type Locate = (id: number) => { name: string; nth: number } | undefined;

export class WorkflowRecorder {
  readonly #pending = new Map<string, WorkflowStep>();
  readonly #steps: WorkflowStep[] = [];
  #gathered = false;
  /** A step couldn't be saved (an element without a name), so the task can't be replayed. */
  #broken = false;

  /** A tool call started. `label` is the step log's label for it. */
  call(id: string, tool: string, input: Record<string, unknown>, label: string, locate: Locate) {
    if (GATHERING_TOOLS.has(tool)) this.#gathered = true;
    if (tool === 'read_page' && input.mode === 'text') this.#gathered = true;
    if (!REPLAYED.has(tool)) return;
    const { id: element, ...rest } = input;
    const step: WorkflowStep = { tool: tool as ReplayedTool, input: rest, label };
    if (typeof element === 'number') {
      const target = locate(element);
      if (!target) {
        this.#broken = true;
        return;
      }
      step.target = target;
    }
    this.#pending.set(id, step);
  }

  /** A tool call finished; a step that worked is kept. */
  result(id: string, ok: boolean) {
    const step = this.#pending.get(id);
    this.#pending.delete(id);
    if (step && ok) this.#steps.push(step);
  }

  /**
   * What to offer to save, once the task has ended well: null when there's
   * nothing to replay. `answered` is true when the task ended with an answer
   * (or a table) rather than just a summary of what was done.
   */
  draft(prompt: string, startUrl: string, answered: boolean): WorkflowDraft | null {
    if (this.#broken || this.#steps.length === 0) return null;
    if (this.#steps.length > WORKFLOW_LIMITS.steps) return null;
    return {
      prompt: prompt.slice(0, WORKFLOW_LIMITS.prompt),
      startUrl: withoutFragment(startUrl),
      steps: [...this.#steps],
      finish: this.#gathered || answered ? 'model' : 'summary',
    };
  }
}

export function withoutFragment(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}
