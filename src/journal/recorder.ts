/**
 * Keeps one run's journal record up to date from the reply the panel shows
 * (its step log, plan, answer and usage), plus what the log doesn't keep: when
 * each entry happened, which entries were confirmations or site access
 * requests, and fuller step results. Writes are spaced out while the task
 * runs, and made at once when it ends.
 *
 * Fill-in values (the text a saved workflow asks for on each run) are never
 * written: wherever one appears, the record has its label instead, as ‹Email›.
 */
import type { ChatMessage } from '@/chat/types';
import type { SiteSet } from '@/safety/task-sites';
import { saveRun } from './store';
import { JOURNAL_LIMITS, type JournalEntry, type JournalRun } from './types';

export interface JournalRunInfo {
  task: string;
  /** The sites the task may use (the user can add some while it runs). */
  sites: () => SiteSet;
  /** The saved workflow the run runs. */
  workflow?: string;
  /** The run picks up an earlier one that stopped short. */
  continued?: boolean;
  /** Fill-in values for this run, by label: never written. */
  values?: Readonly<Record<string, string>>;
}

/** How long to wait after a change before writing, so a busy run writes a few times a second at most. */
const WRITE_DELAY_MS = 400;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces each value, wherever it stands on its own (not inside a longer word
 * or number), with its label: `‹Email›`. Also its escaped form, as quoted in
 * step labels.
 */
export function redactor(values: Readonly<Record<string, string>> = {}): (text: string) => string {
  const rules: Array<[RegExp, string]> = [];
  // Longest first, so a value that contains another is replaced whole.
  const entries = Object.entries(values)
    .filter(([, value]) => value.trim().length > 0)
    .sort(([, a], [, b]) => b.length - a.length);
  for (const [label, value] of entries) {
    const forms = new Set([value, value.trim(), JSON.stringify(value).slice(1, -1)]);
    for (const form of forms) {
      if (!form) continue;
      rules.push([
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(form)}(?![\\p{L}\\p{N}])`, 'gu'),
        `‹${label}›`,
      ]);
    }
  }
  return (text) => rules.reduce((out, [pattern, by]) => out.replace(pattern, () => by), text);
}

function clip(text: string, max: number = JOURNAL_LIMITS.text): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A step result's first paragraph; page reads keep the log's short form (site and size). */
function resultText(output: string): string | null {
  if (output.startsWith('<page_content')) return null;
  return (output.split('\n\n')[0] ?? '').trim() || null;
}

export class JournalRecorder {
  readonly id = crypto.randomUUID();
  readonly #info: JournalRunInfo;
  readonly #read: () => ChatMessage;
  readonly #save: (run: JournalRun) => Promise<void>;
  readonly #redact: (text: string) => string;
  readonly #startedAt = Date.now();
  /** When each log entry first appeared, from the start of the run. */
  readonly #seen = new Map<string, number>();
  readonly #kinds = new Map<string, 'confirm' | 'access'>();
  readonly #results = new Map<string, string>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #writing: Promise<void> = Promise.resolve();
  #ended = false;

  constructor(
    info: JournalRunInfo,
    /** The reply the run fills in. */
    read: () => ChatMessage,
    save: (run: JournalRun) => Promise<void> = saveRun,
  ) {
    this.#info = info;
    this.#read = read;
    this.#save = save;
    this.#redact = redactor(info.values);
  }

  /** The run started: write its record, so the journal lists it at once. */
  start(): Promise<void> {
    return this.#write();
  }

  /** A log entry was added or changed. */
  saw(id: string): void {
    if (!this.#seen.has(id)) this.#seen.set(id, Date.now() - this.#startedAt);
    this.changed();
  }

  /** Marks a log entry as a confirmation or a request for site access. */
  mark(id: string, kind: 'confirm' | 'access'): void {
    this.#kinds.set(id, kind);
    this.saw(id);
  }

  /** A step's full result (the log keeps a short one). */
  result(id: string, output: string): void {
    const text = resultText(output);
    if (text) this.#results.set(id, text);
  }

  /** Something in the run changed: write it soon. */
  changed(): void {
    if (this.#ended || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#write();
    }, WRITE_DELAY_MS);
  }

  /** The run ended: write its final record. */
  async end(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#ended = true;
    await this.#write();
  }

  /** Writes one at a time, in order; a failed write doesn't stop later ones. */
  #write(): Promise<void> {
    const run = this.record();
    this.#writing = this.#writing.then(() => this.#save(run)).catch(() => undefined);
    return this.#writing;
  }

  /** The run as it stands, ready to save. */
  record(): JournalRun {
    const reply = this.#read();
    const text = (value: string, max?: number) => clip(this.#redact(value), max);
    const entries: JournalEntry[] = [];
    let steps = 0;
    let refusals = 0;
    for (const item of reply.activity ?? []) {
      const kind = this.#kinds.get(item.id) ?? item.kind ?? 'step';
      if (kind === 'step') steps += 1;
      const detail = this.#results.get(item.id) ?? item.detail;
      if (kind === 'step' && item.status === 'error' && detail?.startsWith('Refused')) {
        refusals += 1;
      }
      const decided = item.status === 'done' || item.status === 'error';
      entries.push({
        at: this.#seen.get(item.id) ?? 0,
        kind,
        ...(item.tool ? { tool: item.tool.slice(0, 80) } : {}),
        label: text(kind === 'finding' && item.note ? item.note : item.label),
        status: item.status,
        ...(detail ? { detail: text(detail) } : {}),
        ...((kind === 'confirm' || kind === 'access') && decided
          ? { decision: item.status === 'done' ? 'allowed' : 'declined' }
          : {}),
      });
    }
    const now = Date.now();
    const status = reply.status === 'streaming' ? 'running' : reply.status;
    const usage = reply.usage;
    const sites = this.#info.sites();
    const run: JournalRun = {
      version: 1,
      id: this.id,
      task: text(this.#info.task, JOURNAL_LIMITS.task),
      startedAt: this.#startedAt,
      updatedAt: now,
      ...(status === 'running' ? {} : { endedAt: now }),
      status,
      ...(reply.outcome ? { outcome: reply.outcome } : {}),
      steps,
      refusals,
      model: clip(reply.model ?? '', 300),
      ...(this.#info.workflow ? { workflow: clip(this.#info.workflow, 300) } : {}),
      ...(this.#info.continued ? { continued: true } : {}),
      sites: sites === 'any' ? 'any' : sites.slice(0, 50),
      ...(reply.plan
        ? {
            plan: {
              steps: reply.plan.steps.slice(0, 50).map((step) => text(step)),
              state: reply.plan.state,
              ...(reply.plan.progress
                ? {
                    progress: Object.fromEntries(
                      Object.entries(reply.plan.progress).map(([step, state]) => [step, state]),
                    ),
                  }
                : {}),
            },
          }
        : {}),
      entries: entries.slice(0, JOURNAL_LIMITS.entries),
      ...(entries.length > JOURNAL_LIMITS.entries
        ? { dropped: entries.length - JOURNAL_LIMITS.entries }
        : {}),
      ...(status !== 'running' && reply.text.trim()
        ? { answer: text(reply.text.trim(), JOURNAL_LIMITS.answer) }
        : {}),
      ...(reply.table
        ? {
            table: {
              columns: reply.table.columns.slice(0, 50).map((column) => text(column, 200)),
              rows: reply.table.rows.length,
            },
          }
        : {}),
      ...(reply.error ? { error: text(reply.error) } : {}),
      ...(usage && (usage.input || usage.output)
        ? {
            usage: {
              input: usage.input,
              output: usage.output,
              cost: usage.cost,
              ...(usage.local ? { local: true } : {}),
            },
          }
        : {}),
    };
    return run;
  }
}
