import type { ResultTable } from '@/agent/tools';
import type { UsageTotal } from '@/llm/pricing';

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
  /** How an agent task ended, when it didn't simply succeed. */
  outcome?: 'failed' | 'step-limit' | 'stuck';
  /** Structured results from a task. */
  table?: ResultTable;
  /** Tokens (and cost) the turn used; `local` when the model ran on the user's machine. */
  usage?: UsageTotal & { local?: boolean };
}

/** Something the assistant did during a turn, shown above its reply. */
export interface ChatActivity {
  id: string;
  /** A step (tool call), the model's commentary, a question for the user, or a saved finding. */
  kind?: 'step' | 'note' | 'question' | 'finding';
  /** Short description, e.g. "Read example.com". */
  label: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
}
