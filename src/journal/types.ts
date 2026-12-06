/**
 * The run journal: a record of each task, kept in `storage.local` on this
 * device only and never sent anywhere. Each entry is one run of a task: its
 * steps and what came of them, the confirmations and the user's answers,
 * refusals, and how it ended. See ADR 0028 and PRIVACY.md.
 */
import { z } from 'zod';

export const JOURNAL_LIMITS = {
  /** Runs kept; the oldest go first. */
  runs: 50,
  /** Entries kept per run (a run has at most 30 steps, plus notes and questions). */
  entries: 300,
  /** Characters kept of a label or a result. */
  text: 500,
  /** Characters kept of the request. */
  task: 2000,
  /** Characters kept of the answer. */
  answer: 4000,
} as const;

const text = (max: number = JOURNAL_LIMITS.text) => z.string().max(max);

export const journalEntrySchema = z.object({
  /** Milliseconds from the start of the run. */
  at: z.number().int().min(0),
  /**
   * A step (tool call), the model's narration, Tabnaut's note, a question for
   * the user, a saved finding, a confirmation, or a request for site access.
   */
  kind: z.enum(['step', 'narration', 'note', 'question', 'finding', 'confirm', 'access']),
  tool: z.string().max(80).optional(),
  label: text(),
  /** 'error' for a step: it failed or was refused. 'stopped': the run ended first. */
  status: z.enum(['running', 'done', 'error', 'stopped']),
  /** What came of it: a step's result or refusal, the user's answer to a question. */
  detail: text().optional(),
  /** What the user chose, for a confirmation or a request for site access. */
  decision: z.enum(['allowed', 'declined']).optional(),
});
export type JournalEntry = z.infer<typeof journalEntrySchema>;

/** How a run ended; 'running' while it runs, and if the panel closed before it ended. */
export const journalStatus = z.enum(['running', 'done', 'stopped', 'error']);
export type JournalStatus = z.infer<typeof journalStatus>;

export const journalSummarySchema = z.object({
  id: z.string().min(1).max(100),
  task: text(JOURNAL_LIMITS.task),
  startedAt: z.number(),
  updatedAt: z.number(),
  endedAt: z.number().optional(),
  status: journalStatus,
  /** How a finished run went, when it didn't simply succeed (as in the chat). */
  outcome: z.enum(['failed', 'step-limit', 'stuck', 'empty']).optional(),
  steps: z.number().int().min(0),
  refusals: z.number().int().min(0),
  model: z.string().max(300),
  /** The saved workflow this run ran. */
  workflow: z.string().max(300).optional(),
  /** This run picked up an earlier one that stopped short. */
  continued: z.boolean().optional(),
});
export type JournalSummary = z.infer<typeof journalSummarySchema>;

export const journalRunSchema = journalSummarySchema.extend({
  version: z.literal(1),
  /** The sites the task could use. */
  sites: z.union([z.array(z.string().max(300)).max(50), z.literal('any')]),
  plan: z
    .object({
      steps: z.array(text()).max(50),
      state: z.enum(['review', 'running', 'cancelled']),
      progress: z.record(z.string(), z.enum(['done', 'skipped'])).optional(),
    })
    .optional(),
  entries: z.array(journalEntrySchema).max(JOURNAL_LIMITS.entries),
  /** Entries left out past the limit. */
  dropped: z.number().int().min(0).optional(),
  answer: text(JOURNAL_LIMITS.answer).optional(),
  /** A result table: its columns and how many rows (the rows stay in the chat). */
  table: z.object({ columns: z.array(text(200)).max(50), rows: z.number() }).optional(),
  error: text().optional(),
  usage: z
    .object({
      input: z.number(),
      output: z.number(),
      cost: z.number().nullable(),
      local: z.boolean().optional(),
    })
    .optional(),
});
export type JournalRun = z.infer<typeof journalRunSchema>;

/** A run's line in the journal's list. */
export function summaryOf(run: JournalRun): JournalSummary {
  return journalSummarySchema.parse(run);
}
