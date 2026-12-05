import type { ModelMessage } from 'ai';
import type { TaskTabsState } from './task-tabs';

/**
 * A running task is saved to `storage.session` after every step, so closing
 * the panel pauses it instead of losing it: reopening offers to resume from
 * the last complete step. Cleared when the task ends (and when the browser
 * closes).
 */
const KEY = 'agentRun';

export interface AgentCheckpoint {
  /** The tab the task started in. */
  tabId: number;
  /** Every tab the task uses, and which one is current. */
  tabs?: TaskTabsState;
  /** The user's request, shown when offering to resume. */
  task: string;
  messages: ModelMessage[];
  steps: number;
  /** The approved plan, when the task runs with one. */
  plan?: string[];
  /** Plan steps ticked off so far. */
  planProgress?: Record<number, 'done' | 'skipped'>;
  savedAt: number;
}

export async function saveCheckpoint(checkpoint: AgentCheckpoint): Promise<void> {
  await browser.storage.session.set({ [KEY]: checkpoint });
}

export async function loadCheckpoint(): Promise<AgentCheckpoint | null> {
  const stored = (await browser.storage.session.get(KEY))[KEY] as AgentCheckpoint | undefined;
  if (!stored || !Array.isArray(stored.messages) || typeof stored.tabId !== 'number') return null;
  return stored;
}

export async function clearCheckpoint(): Promise<void> {
  await browser.storage.session.remove(KEY);
}
