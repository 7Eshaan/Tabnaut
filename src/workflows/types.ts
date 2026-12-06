/**
 * Saved workflows: the steps of a task that went well, kept so the user can
 * run it again. Elements are saved by role and name (`button "Sign in"`), not
 * by ID, because IDs only last as long as the page they came from.
 */
import { z } from 'zod';

/** Tools whose steps are replayed. Reading, notes, questions and `done` are left to the model. */
export const REPLAYED_TOOLS = [
  'click',
  'type',
  'select',
  'scroll',
  'press_key',
  'navigate',
  'back',
  'wait_for',
  'open_tab',
  'switch_tab',
  'close_tab',
  'use_site_tool',
] as const;

export type ReplayedTool = (typeof REPLAYED_TOOLS)[number];

/** Tools that gather information: a task that used them needs the model to finish. */
export const GATHERING_TOOLS = new Set(['note', 'extract']);

export const WORKFLOW_LIMITS = {
  workflows: 50,
  steps: 100,
  name: 80,
  prompt: 4000,
  /** A fill-in value's name, such as "Email". */
  label: 40,
  /** A value filled in for a run. */
  value: 1000,
} as const;

const target = z.object({ name: z.string().min(1).max(400), nth: z.number().int().min(0) });

export const workflowStepSchema = z
  .object({
    tool: z.enum(REPLAYED_TOOLS),
    /** The step's element, when it has one. */
    target: target.optional(),
    /** The tool's other arguments (never the element ID). */
    input: z.record(z.string(), z.unknown()),
    /** As the step log showed it. */
    label: z.string().max(400),
    /**
     * A fill-in value: the text is asked for on each run instead of saved
     * (`input.text` is empty). Steps with the same label share one value.
     */
    ask: z.object({ label: z.string().trim().min(1).max(WORKFLOW_LIMITS.label) }).optional(),
  })
  .refine((step) => !step.ask || (step.tool === 'type' && step.input.text === ''), {
    message: 'Only a typing step can ask for its text, and then saves none',
  });

export const workflowSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  name: z.string().min(1).max(WORKFLOW_LIMITS.name),
  /** The user's original request. */
  prompt: z.string().min(1).max(WORKFLOW_LIMITS.prompt),
  /** Where the task started (without the fragment); replay starts there. */
  startUrl: z.string(),
  steps: z.array(workflowStepSchema).min(1).max(WORKFLOW_LIMITS.steps),
  /**
   * `summary`: the steps are the whole task, so replay needs no model.
   * `model`: the task gathered information or answered a question, so the model
   * finishes it from where the steps leave off.
   */
  finish: z.enum(['summary', 'model']),
  /**
   * The sites a run may use (see `task-sites.ts`). Workflows saved before site
   * sets have none: their start and the addresses their steps open are used.
   */
  sites: z.array(z.string().min(1).max(300)).max(50).optional(),
  createdAt: z.number(),
});

export type WorkflowStep = z.infer<typeof workflowStepSchema>;
export type Workflow = z.infer<typeof workflowSchema>;

/** What a finished task leaves for "Save as workflow" (kept on its reply). */
export interface WorkflowDraft {
  prompt: string;
  startUrl: string;
  steps: WorkflowStep[];
  finish: Workflow['finish'];
  /** The sites the task was limited to, or for a task on any site, the sites it used. */
  sites?: string[];
}
