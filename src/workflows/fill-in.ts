/**
 * Fill-in values: a saved workflow can ask for the text of a typing step on
 * each run (an email, a name) instead of typing what it typed the first time.
 * The value is asked for in the panel before the run and isn't saved.
 */
import { WORKFLOW_LIMITS, type Workflow, type WorkflowDraft, type WorkflowStep } from './types';

/** Fill-in values for a run, by label. */
export type FillInValues = Record<string, string>;

/** A label as it's saved: one line, no braces or quotes, within the limit. */
export function cleanLabel(label: string): string {
  return label
    .replace(/[{}"“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, WORKFLOW_LIMITS.label)
    .trim();
}

/** A name for the value a typing step typed, from its element: `textbox "Email"` → `Email`. */
export function suggestLabel(step: WorkflowStep): string {
  const name = step.target?.name ?? '';
  const quoted = /"((?:[^"\\]|\\.)*)"/.exec(name)?.[1];
  return cleanLabel(quoted || name.split(' ')[0] || 'Text') || 'Text';
}

/** Steps that can ask for their text: typing into an element. */
export function canAsk(step: WorkflowStep): boolean {
  return step.tool === 'type' && step.target !== undefined;
}

/** The labels a workflow asks for, in step order, each once. */
export function askLabels(workflow: Pick<Workflow, 'steps'>): string[] {
  const labels: string[] = [];
  for (const step of workflow.steps) {
    if (step.ask && !labels.includes(step.ask.label)) labels.push(step.ask.label);
  }
  return labels;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces whole occurrences of `text` (not inside a longer word) in `within`. */
function replaceWhole(within: string, text: string, by: string): string {
  if (text.length < 3) return within;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(text)}(?![\\p{L}\\p{N}])`, 'gu');
  return within.replace(pattern, () => by);
}

/**
 * Turns the chosen typing steps into fill-in values before saving: their text
 * isn't kept, their log label shows `{Label}`, and where the request has the
 * typed text it gets `{Label}` too. `asks` maps step indexes to labels.
 */
export function withAsks(draft: WorkflowDraft, asks: Record<number, string>): WorkflowDraft {
  let prompt = draft.prompt;
  const steps = draft.steps.map((step, index) => {
    const label = asks[index] === undefined ? '' : cleanLabel(asks[index]);
    if (!label || !canAsk(step)) return step;
    const typed = String(step.input.text ?? '');
    prompt = replaceWhole(prompt, typed, `{${label}}`);
    return {
      ...step,
      input: { ...step.input, text: '' },
      label: `Type {${label}} into ${step.target?.name ?? 'the field'}`,
      ask: { label },
    };
  });
  return { ...draft, prompt: prompt.slice(0, WORKFLOW_LIMITS.prompt), steps };
}

/** `{Label}` in text, for the labels given. */
function fillText(text: string, values: FillInValues): string {
  let filled = text;
  for (const [label, value] of Object.entries(values)) {
    filled = filled.split(`{${label}}`).join(value);
  }
  return filled;
}

/**
 * A workflow ready to run with this run's values: the typing steps that ask
 * type them, and the request and labels show them. Throws if one is missing.
 */
export function withValues(workflow: Workflow, values: FillInValues): Workflow {
  const missing = askLabels(workflow).filter((label) => !values[label]?.trim());
  if (missing.length > 0) throw new Error(`No value for ${missing.join(', ')}`);
  const used: FillInValues = {};
  for (const label of askLabels(workflow)) {
    used[label] = String(values[label]).slice(0, WORKFLOW_LIMITS.value);
  }
  return {
    ...workflow,
    prompt: fillText(workflow.prompt, used),
    steps: workflow.steps.map((step) => {
      if (!step.ask) return step;
      const value = used[step.ask.label] ?? '';
      return {
        ...step,
        input: { ...step.input, text: value },
        label: `Type ${JSON.stringify(value)} into ${step.target?.name ?? 'the field'}`,
      };
    }),
  };
}
