<script lang="ts">
import { tick } from 'svelte';
import {
  endedText,
  entryLabel,
  entryWord,
  formatOffset,
  formatWhen,
  journalFileName,
  journalJson,
  journalMarkdown,
} from '@/journal/export';
import { loadAllRuns, loadRun } from '@/journal/store';
import { JOURNAL_LIMITS, type JournalRun, type JournalSummary } from '@/journal/types';
import { saveTextFile } from '@/ui/download';
import Icon from '@/ui/Icon.svelte';

/**
 * The run journal (ADR 0028): the last tasks in this browser, newest first.
 * Each opens to its log, which loads when opened; each can be saved as JSON
 * or Markdown, and the whole journal cleared. It's kept on this device only.
 */
let {
  runs,
  active,
  keeping,
  onclear,
  onclose,
}: {
  runs: JournalSummary[];
  /** The run in progress in this panel, if any. */
  active: string | null;
  /** Whether new tasks are added (the setting). */
  keeping: boolean;
  onclear: () => Promise<void>;
  onclose: () => void;
} = $props();

/** Records of the runs the user opened, by ID. */
let records = $state<Record<string, JournalRun | 'missing'>>({});
let opened = $state<Record<string, boolean>>({});
let clearing = $state(false);
let clearButton = $state<HTMLButtonElement>();
let keepButton = $state<HTMLButtonElement>();
let closeButton = $state<HTMLButtonElement>();

/** Asks before clearing, with the focus on Keep (the button that was clicked goes away). */
async function askClear() {
  clearing = true;
  await tick();
  keepButton?.focus();
}

async function keep() {
  clearing = false;
  await tick();
  clearButton?.focus();
}

async function load(id: string) {
  records[id] = (await loadRun(id)) ?? 'missing';
}

function toggle(event: Event, id: string) {
  opened[id] = (event.currentTarget as HTMLDetailsElement).open;
  if (opened[id]) void load(id);
}

// An open run that changed (the one running) shows its latest record.
$effect(() => {
  for (const run of runs) {
    const record = records[run.id];
    if (opened[run.id] && record && record !== 'missing' && record.updatedAt !== run.updatedAt) {
      void load(run.id);
    }
  }
});

function save(run: JournalRun | null, kind: 'json' | 'md', all: JournalRun[] = []) {
  const what = run ?? all;
  const text = kind === 'json' ? journalJson(what) : journalMarkdown(what);
  saveTextFile(
    text,
    kind === 'json' ? 'application/json' : 'text/markdown',
    journalFileName(run, kind),
  );
}

async function saveAll(kind: 'json' | 'md') {
  save(null, kind, await loadAllRuns());
}

async function clear() {
  clearing = false;
  records = {};
  opened = {};
  await onclear();
  await tick();
  closeButton?.focus();
}

function details(run: JournalSummary): string {
  const parts = [formatWhen(run.startedAt)];
  parts.push(`${run.steps} step${run.steps === 1 ? '' : 's'}`);
  if (run.refusals) parts.push(`${run.refusals} refused`);
  if (run.workflow) parts.push('saved workflow');
  if (run.continued) parts.push('continued');
  return parts.join(' · ');
}
</script>

<section class="journal" aria-labelledby="journal-heading" data-testid="journal">
  <header class="top">
    <h2 id="journal-heading">Journal</h2>
    <button
      class="icon"
      type="button"
      aria-label="Close journal"
      title="Close"
      bind:this={closeButton}
      onclick={onclose}
    >
      <Icon name="cross" />
    </button>
  </header>
  <p class="muted">
    The last {JOURNAL_LIMITS.runs} tasks in this browser: each step, what you allowed or declined,
    what Tabnaut refused, and how it ended. Kept on this device only.
  </p>
  {#if !keeping}
    <p class="muted" data-testid="journal-off">
      The journal is off in Settings, so new tasks aren't added.
    </p>
  {/if}
  {#if runs.length === 0}
    <p class="muted" data-testid="journal-empty">No tasks yet.</p>
  {:else}
    <div class="all">
      {#if clearing}
        <p class="confirm" role="alert">
          {runs.length === 1
            ? 'Clear the one task in the journal?'
            : `Clear all ${runs.length} tasks from the journal?`}
          This can't be undone.
        </p>
        <button type="button" class="danger" onclick={() => void clear()}>Clear</button>
        <button type="button" bind:this={keepButton} onclick={() => void keep()}>Keep</button>
      {:else}
        <span class="muted">Save all:</span>
        <button
          type="button"
          onclick={() => void saveAll('json')}
          aria-label="Save all tasks as JSON"
        >
          <Icon name="download" size={14} /> JSON
        </button>
        <button
          type="button"
          onclick={() => void saveAll('md')}
          aria-label="Save all tasks as Markdown"
        >
          <Icon name="download" size={14} /> Markdown
        </button>
        <button
          type="button"
          class="clear"
          bind:this={clearButton}
          onclick={() => void askClear()}
          data-testid="clear-journal"
        >
          <Icon name="trash" size={14} /> Clear journal
        </button>
      {/if}
    </div>
    <ul>
      {#each runs as run (run.id)}
        {@const record = records[run.id]}
        <li data-testid="journal-run">
          <details ontoggle={(event) => toggle(event, run.id)}>
            <summary>
              <span class="task">{run.task || 'Task'}</span>
              <span class="meta">
                <span class="muted">{details(run)}</span>
                <span
                  class="state"
                  class:warn={run.status !== 'done' || Boolean(run.outcome)}
                  data-testid="journal-state"
                >
                  {endedText(run, run.id === active)}
                </span>
              </span>
            </summary>
            {#if record === 'missing'}
              <p class="muted">This task's record is gone.</p>
            {:else if record}
              <div class="record" data-testid="journal-record">
                <p class="muted">
                  {record.model}
                  {' · '}{record.sites === 'any' ? 'any site' : record.sites.join(', ')}
                </p>
                {#if record.plan}
                  <p class="muted">
                    Plan ({record.plan.state === 'cancelled' ? 'cancelled' : 'approved'}):
                    {record.plan.steps.length} steps
                  </p>
                {/if}
                {#if record.entries.length}
                  <ol class="entries">
                    {#each record.entries as entry, index (index)}
                      <li
                        class:refused={entryWord(entry) === 'Refused'}
                        class:declined={entry.decision === 'declined'}
                        data-testid="journal-entry"
                      >
                        <span class="when">{formatOffset(entry.at)}</span>
                        <span class="what">
                          <span class="word">{entryWord(entry)}:</span>
                          {entryLabel(entry)}
                          {#if entry.detail}
                            <span class="detail">{entry.detail}</span>
                          {/if}
                        </span>
                      </li>
                    {/each}
                  </ol>
                  {#if record.dropped}
                    <p class="muted">… and {record.dropped} more entries, not kept.</p>
                  {/if}
                {/if}
                {#if record.error}
                  <p class="error">{record.error}</p>
                {/if}
                {#if record.answer}
                  <p class="answer">{record.answer}</p>
                {/if}
                <div class="actions">
                  <button
                    type="button"
                    aria-label="Save this task as JSON"
                    onclick={() => save(record, 'json')}
                  >
                    <Icon name="download" size={14} /> JSON
                  </button>
                  <button
                    type="button"
                    aria-label="Save this task as Markdown"
                    onclick={() => save(record, 'md')}
                  >
                    <Icon name="download" size={14} /> Markdown
                  </button>
                </div>
              </div>
            {:else}
              <p class="muted">Loading…</p>
            {/if}
          </details>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
.journal {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-4);
}

.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 36px;
}

h2 {
  margin: 0;
  font-size: var(--t-title);
}

.muted {
  margin: 0;
  font-size: var(--t-small);
  color: var(--muted);
}

.all,
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-1) var(--s-2);
}

.all button,
.actions button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 30px;
  padding: 0 var(--s-2);
  font-size: var(--t-small);
}

.clear {
  margin-left: auto;
}

.confirm {
  flex-basis: 100%;
  margin: 0;
  font-size: var(--t-small);
}

.danger {
  color: var(--danger);
  border-color: var(--danger);
}

ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

ul > li {
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

summary {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--s-3) var(--s-4);
  cursor: pointer;
  list-style: none;
  border-radius: var(--r-md);
}

summary::-webkit-details-marker {
  display: none;
}

.task {
  font-weight: 500;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--s-2);
}

.state {
  font-size: var(--t-small);
  color: var(--ok);
}

.state.warn {
  color: var(--warn);
}

.record {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: 0 var(--s-4) var(--s-3);
  border-top: 1px solid var(--border);
  padding-top: var(--s-3);
}

.entries {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-1);
  font-size: var(--t-small);
}

.entries li {
  display: grid;
  grid-template-columns: 3.5em 1fr;
  gap: var(--s-2);
}

.when {
  color: var(--muted);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

.what {
  overflow-wrap: anywhere;
}

.word {
  font-weight: 500;
}

.refused .word,
.declined .word {
  color: var(--danger);
}

.detail {
  display: block;
  color: var(--muted);
}

.error {
  margin: 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-sm);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--t-small);
}

.answer {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--t-small);
}
</style>
