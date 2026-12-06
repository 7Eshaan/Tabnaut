import type { ResultTable } from '@/agent/tools';
import type { UsageTotal } from '@/llm/pricing';
import type { WorkflowDraft } from '@/workflows/types';

export type ChatRole = 'user' | 'assistant';

export type ChatStatus = 'streaming' | 'done' | 'stopped' | 'error';

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  status: ChatStatus;
  /** Shown instead of (or after) the text when status is 'error'. */
  error?: string;
  /** Which model wrote an assistant message, e.g. "anthropic · claude-opus-5-5". */
  model?: string;
  /** Tool use during an assistant turn: the step log. */
  activity?: ChatActivity[];
  /** How long the task ran, for the step log's summary once it ends. */
  ms?: number;
  /** How an agent task ended, when it didn't simply succeed. */
  outcome?: 'failed' | 'step-limit' | 'stuck' | 'empty';
  /** Structured results from a task. */
  table?: ResultTable;
  /** Tokens (and cost) the turn used; `local` when the model ran on the user's machine. */
  usage?: UsageTotal & { local?: boolean };
  /** A task that went well: its steps, ready for "Save as workflow". */
  draft?: WorkflowDraft;
  /** The name it was saved under. */
  savedAs?: string;
  /** User messages: the saved workflow this request ran. */
  workflow?: string;
  /** A plan written before the task acted: under review, then followed. */
  plan?: ChatPlan;
  /**
   * Pieces of the reply that sites showed the task (emails, numbers, phrases),
   * by origin. Later tasks in the chat still know where that data came from.
   */
  sources?: Record<string, string[]>;
}

export interface ChatPlan {
  steps: string[];
  /** Waiting for the user, being followed, or turned down. */
  state: 'review' | 'running' | 'cancelled';
  /** Steps the model ticked off, by step number from 1. */
  progress?: Record<number, 'done' | 'skipped'>;
}

/** Something the assistant did during a turn, shown above its reply. */
export interface ChatActivity {
  id: string;
  /**
   * A step (tool call), the model's narration before the steps it explains,
   * Tabnaut's own note, a question for the user, or a saved finding.
   */
  kind?: 'step' | 'narration' | 'note' | 'question' | 'finding';
  /** The tool a step used, for its icon. */
  tool?: string;
  /** Short description, e.g. "Read example.com". */
  label: string;
  /** 'stopped': the task ended (stopped, or failed) before this finished. */
  status: 'running' | 'done' | 'error' | 'stopped';
  detail?: string;
  /** A saved finding's full text (the label is cut short). */
  note?: string;
}
