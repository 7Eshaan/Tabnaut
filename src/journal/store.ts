/**
 * The journal lives in `storage.local`, on this device only (never synced or
 * sent): a list of the runs (`journal:index`, newest first) and each run's
 * record under its own key, so a running task rewrites only its own record.
 * Past the limit the oldest runs go. Saving is best effort: a full storage
 * area loses journal entries, never the task.
 */
import {
  JOURNAL_LIMITS,
  type JournalRun,
  type JournalSummary,
  journalRunSchema,
  journalSummarySchema,
  summaryOf,
} from './types';

const PREFIX = 'journal:';
const INDEX = `${PREFIX}index`;

function runKey(id: string): string {
  return `${PREFIX}run:${id}`;
}

/** Panels in other windows write the journal too: one change to the list at a time. */
async function locked<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request('tabnaut-journal', work) : work();
}

/** The runs still valid, newest first. */
export function parseIndex(stored: unknown): JournalSummary[] {
  if (!Array.isArray(stored)) return [];
  const runs: JournalSummary[] = [];
  for (const entry of stored) {
    const parsed = journalSummarySchema.safeParse(entry);
    if (parsed.success) runs.push(parsed.data);
  }
  return runs.sort((a, b) => b.startedAt - a.startedAt);
}

export async function loadIndex(): Promise<JournalSummary[]> {
  const stored = await browser.storage.local.get(INDEX);
  return parseIndex(stored[INDEX]);
}

export async function loadRun(id: string): Promise<JournalRun | null> {
  const key = runKey(id);
  const stored = await browser.storage.local.get(key);
  const parsed = journalRunSchema.safeParse(stored[key]);
  return parsed.success ? parsed.data : null;
}

/** Every run in the journal, newest first (for "Export all"). */
export async function loadAllRuns(): Promise<JournalRun[]> {
  const index = await loadIndex();
  const stored = await browser.storage.local.get(index.map((entry) => runKey(entry.id)));
  return index.flatMap((entry) => {
    const parsed = journalRunSchema.safeParse(stored[runKey(entry.id)]);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Saves a run's record (new or updated), and drops the oldest runs past the limit. */
export async function saveRun(run: JournalRun): Promise<void> {
  const record = journalRunSchema.parse(run);
  await locked(async () => {
    const others = (await loadIndex()).filter((entry) => entry.id !== record.id);
    let index = [summaryOf(record), ...others].sort((a, b) => b.startedAt - a.startedAt);
    let gone = index.slice(JOURNAL_LIMITS.runs);
    index = index.slice(0, JOURNAL_LIMITS.runs);
    // This run went past the limit (newer runs started while it ran): don't bring it back.
    if (!index.some((entry) => entry.id === record.id)) return;
    try {
      await browser.storage.local.set({ [runKey(record.id)]: record, [INDEX]: index });
    } catch {
      // Storage is full: make room by dropping the oldest runs, then try once more.
      const keep = Math.max(1, Math.floor(index.length / 2));
      gone = [...gone, ...index.slice(keep)];
      index = index.slice(0, keep);
      if (!index.some((entry) => entry.id === record.id)) return;
      await browser.storage.local.remove(gone.map((entry) => runKey(entry.id)));
      gone = [];
      await browser.storage.local
        .set({ [runKey(record.id)]: record, [INDEX]: index })
        .catch(() => undefined);
    }
    if (gone.length) await browser.storage.local.remove(gone.map((entry) => runKey(entry.id)));
  });
}

/** Deletes the whole journal. */
export async function clearJournal(): Promise<void> {
  await locked(async () => {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter((key) => key.startsWith(PREFIX));
    if (keys.length) await browser.storage.local.remove(keys);
  });
}

/** Calls `callback` with the list whenever a run is added, updated or cleared. Returns an unsubscribe. */
export function watchJournal(callback: (runs: JournalSummary[]) => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area !== 'local' || !(INDEX in changes)) return;
    callback(parseIndex(changes[INDEX]?.newValue));
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}
