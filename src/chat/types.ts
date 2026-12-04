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
}

/** Something the assistant did during a turn, shown above its reply. */
export interface ChatActivity {
  id: string;
  /** A step (tool call), the model's commentary, or a question for the user. */
  kind?: 'step' | 'note' | 'question';
  /** Short description, e.g. "Read example.com". */
  label: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
}
