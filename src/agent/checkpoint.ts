import type { ModelMessage } from 'ai';
import type { ProvenanceState } from '@/safety/provenance';
import { pruneOldPages } from './prune';
import type { TaskTabsState } from './task-tabs';

/**
 * A task is saved to `storage.session` after every step, so closing the panel
 * pauses it instead of losing it, and a task that stops with an error, at the
 * step limit or going in circles can be retried or continued from where it
 * was. Each window has its own (each has its own panel). Cleared when the task
 * finishes, when the user stops or discards it, and when the browser closes.
 */
const PREFIX = 'agentRun';

/** Most characters a checkpoint may take. `storage.session` holds 10 MB for everything. */
export const CHECKPOINT_LIMIT = 2_000_000;

/** How a task stopped without finishing; what the panel offers next depends on it. */
export type CheckpointEnd = 'error' | 'step-limit' | 'stuck' | 'empty';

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
  /** Where the text the task saw came from, so a resumed task still checks it. */
  provenance?: ProvenanceState;
  /** The sites the task may use (see `task-sites.ts`). Unset in checkpoints from before site sets. */
  sites?: string[] | 'any';
  /** Set when the task stopped without finishing. Unset: the panel closed while it ran. */
  ended?: CheckpointEnd;
  savedAt: number;
}

export function checkpointKey(windowId: number): string {
  return `${PREFIX}:${windowId}`;
}

/**
 * What is worth saving of the conversation: the model only ever sees the
 * newest page, so older ones are dropped, and so are images and files.
 */
export function messagesToSave(messages: readonly ModelMessage[]): ModelMessage[] {
  return pruneOldPages(messages).map((message) => {
    if (message.role !== 'user' || typeof message.content === 'string') return message;
    return {
      ...message,
      content: message.content.filter((part) => part.type !== 'image' && part.type !== 'file'),
    };
  });
}

/**
 * Saves the task. Provenance is cut to fit the limit; if the rest alone is
 * too big, nothing is saved and this returns false. Storage errors are thrown.
 */
export async function saveCheckpoint(
  windowId: number,
  checkpoint: Omit<AgentCheckpoint, 'provenance' | 'savedAt'>,
  provenance?: { save(maxChars?: number): ProvenanceState },
): Promise<boolean> {
  const rest: AgentCheckpoint = {
    ...checkpoint,
    messages: messagesToSave(checkpoint.messages),
    savedAt: Date.now(),
  };
  const size = JSON.stringify(rest).length;
  if (size > CHECKPOINT_LIMIT) return false;
  const saved = provenance
    ? { ...rest, provenance: provenance.save(CHECKPOINT_LIMIT - size) }
    : rest;
  await browser.storage.session.set({ [checkpointKey(windowId)]: saved });
  return true;
}

/** Marks the saved task as stopped (with an error, at the step limit...), keeping its steps. */
export async function markCheckpoint(windowId: number, ended: CheckpointEnd): Promise<void> {
  const stored = await loadCheckpoint(windowId);
  if (stored)
    await browser.storage.session.set({ [checkpointKey(windowId)]: { ...stored, ended } });
}

export async function loadCheckpoint(windowId: number): Promise<AgentCheckpoint | null> {
  const key = checkpointKey(windowId);
  const stored = (await browser.storage.session.get(key))[key] as AgentCheckpoint | undefined;
  if (!stored || !Array.isArray(stored.messages) || typeof stored.tabId !== 'number') return null;
  return stored;
}

export async function clearCheckpoint(windowId: number): Promise<void> {
  await browser.storage.session.remove(checkpointKey(windowId));
}
