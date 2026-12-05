/**
 * Saved workflows live in `storage.local`, on this device only (never synced),
 * next to the settings. They include the text the task typed. See PRIVACY.md.
 */
import { WORKFLOW_LIMITS, type Workflow, workflowSchema } from './types';

const KEY = 'workflows';

/** Keeps the workflows that are still valid, newest first. */
export function parseWorkflows(stored: unknown): Workflow[] {
  if (!Array.isArray(stored)) return [];
  const workflows: Workflow[] = [];
  for (const entry of stored) {
    const parsed = workflowSchema.safeParse(entry);
    if (parsed.success) workflows.push(parsed.data);
  }
  return workflows.sort((a, b) => b.createdAt - a.createdAt).slice(0, WORKFLOW_LIMITS.workflows);
}

export async function loadWorkflows(): Promise<Workflow[]> {
  const stored = await browser.storage.local.get(KEY);
  return parseWorkflows(stored[KEY]);
}

/** Saves a workflow (replacing one with the same ID). The oldest go past the limit. */
export async function saveWorkflow(workflow: Workflow): Promise<void> {
  const others = (await loadWorkflows()).filter((entry) => entry.id !== workflow.id);
  const all = [workflowSchema.parse(workflow), ...others].slice(0, WORKFLOW_LIMITS.workflows);
  await browser.storage.local.set({ [KEY]: all });
}

export async function deleteWorkflow(id: string): Promise<void> {
  const kept = (await loadWorkflows()).filter((entry) => entry.id !== id);
  await browser.storage.local.set({ [KEY]: kept });
}

/** Calls `callback` whenever the saved workflows change. Returns an unsubscribe. */
export function watchWorkflows(callback: (workflows: Workflow[]) => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area !== 'local' || !(KEY in changes)) return;
    callback(parseWorkflows(changes[KEY]?.newValue));
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
