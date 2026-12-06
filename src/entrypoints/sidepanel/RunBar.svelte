<script lang="ts">
import { onDestroy, tick } from 'svelte';
import type { RunState } from '@/agent/control';
import { confirmView } from '@/safety/confirm-view';
import type { ConfirmRequest } from '@/safety/policy';
import { clock } from '@/ui/clock';
import Icon from '@/ui/Icon.svelte';

/** Something the running task is waiting on the user for. */
export type AgentPrompt =
  | { kind: 'access'; host: string; url: string }
  | { kind: 'question'; question: string }
  | { kind: 'confirm'; request: ConfirmRequest }
  | { kind: 'file'; step: string; site: string };

/**
 * Controls for a running task (pause, take over, stop) and whatever the task
 * is waiting on: site access, an answer to a question, the go-ahead for a
 * risky step, or files to upload.
 */
let {
  state: runState,
  status,
  startedAt,
  usage = '',
  prompt,
  onpause,
  onresume,
  ontakeover,
  onstop,
  onallow,
  ondeny,
  onconfirm,
  onfiles,
}: {
  state: RunState;
  /** What the agent is doing now, e.g. `Step 3 · Click button "Save"`. */
  status: string;
  /** When the task started (`Date.now()`), for the elapsed time. */
  startedAt: number;
  /** Tokens (and cost) so far, from the cost meter. */
  usage?: string;
  prompt: AgentPrompt | null;
  onpause: () => void;
  onresume: () => void;
  ontakeover: () => void;
  onstop: () => void;
  /** Must request the permission synchronously (Firefox needs the click). */
  onallow: () => void;
  ondeny: () => void;
  /** The user's answer to a confirmation. */
  onconfirm: (allowed: boolean) => void;
  /** The files the user chose to upload, or null for none. */
  onfiles: (files: File[] | null) => void;
} = $props();

let chosen = $state<File[]>([]);

let box = $state<HTMLElement>();
let refuse = $state<HTMLButtonElement>();

const view = $derived(prompt?.kind === 'confirm' ? confirmView(prompt.request) : null);

// A prompt that needs a decision takes the focus, so keyboard and screen-reader
// users land on it: the box itself, not "Allow", so Enter can't approve by
// accident. For a step that's hard to undo, "Don't allow" takes it.
$effect(() => {
  if (prompt?.kind !== 'access' && prompt?.kind !== 'confirm' && prompt?.kind !== 'file') return;
  if (prompt.kind === 'file') chosen = [];
  const target = view?.tier === 'consequential' ? refuse : box;
  void tick().then(() => target?.focus());
});

let now = $state(Date.now());
const timer = setInterval(() => {
  now = Date.now();
}, 1000);
onDestroy(() => clearInterval(timer));

const label = $derived(
  runState === 'paused'
    ? 'Paused'
    : runState === 'taken-over'
      ? 'You have control. Tabnaut is paused'
      : status || 'Working',
);
</script>

<div class="run" data-testid="run-controls" data-state={runState}>
  {#if prompt?.kind === 'access'}
    <div
      class="prompt"
      role="alertdialog"
      aria-labelledby="access-title"
      tabindex="-1"
      bind:this={box}
      data-testid="agent-prompt"
      data-kind="access"
    >
      <p id="access-title">
        <Icon name="globe" size={15} />
        Tabnaut needs access to <strong>{prompt.host}</strong> to continue.
      </p>
      <div class="actions">
        <button type="button" class="primary" onclick={onallow}>Allow on {prompt.host}</button>
        <button type="button" onclick={ondeny}>Don’t allow</button>
        <span class="hint">Esc: don’t allow</span>
      </div>
    </div>
  {:else if prompt?.kind === 'confirm' && view}
    <div
      class="prompt confirm"
      role="alertdialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-reason"
      tabindex="-1"
      bind:this={box}
      data-testid="agent-prompt"
      data-kind="confirm"
      data-risk={prompt.request.kind}
      data-tier={view.tier}
    >
      <p class="title" id="confirm-title">
        <Icon name={view.tier === 'consequential' ? 'alert' : 'shield'} size={16} />
        Allow this step?
      </p>
      <p class="reason" id="confirm-reason">{prompt.request.reason}</p>
      <dl class="facts" data-testid="confirm-step">
        {#each view.facts as fact, index (index)}
          <dt>{fact.term}</dt>
          <dd>
            {fact.value}{#if fact.note}
              {' '}<em>({fact.note})</em>
            {/if}
          </dd>
        {/each}
      </dl>
      <div class="actions">
        {#if view.tier === 'consequential'}
          <button
            type="button"
            class="primary"
            bind:this={refuse}
            onclick={() => onconfirm(false)}
            data-testid="confirm-deny"
          >
            Don’t allow
          </button>
          <button
            type="button"
            class="go"
            title={view.allow}
            onclick={() => onconfirm(true)}
            data-testid="confirm-allow"
          >
            {view.allow}
          </button>
        {:else}
          <button
            type="button"
            class="primary"
            onclick={() => onconfirm(true)}
            data-testid="confirm-allow"
          >
            Allow
          </button>
          <button type="button" onclick={() => onconfirm(false)} data-testid="confirm-deny">
            Don’t allow
          </button>
        {/if}
        <span class="hint">Esc: don’t allow</span>
      </div>
    </div>
  {:else if prompt?.kind === 'file'}
    <div
      class="prompt"
      role="alertdialog"
      aria-labelledby="file-title"
      tabindex="-1"
      bind:this={box}
      data-testid="agent-prompt"
      data-kind="file"
    >
      <p id="file-title">
        <Icon name="download" size={15} />
        <span>Choose a file to upload to <strong>{prompt.site}</strong>: {prompt.step}</span>
      </p>
      <input
        type="file"
        multiple
        aria-label="File to upload"
        data-testid="upload-input"
        onchange={(event) => (chosen = [...(event.currentTarget.files ?? [])])}
      >
      <div class="actions">
        <button
          type="button"
          class="primary"
          disabled={chosen.length === 0}
          onclick={() => onfiles(chosen)}
          data-testid="upload-send"
        >
          Upload
        </button>
        <button type="button" onclick={() => onfiles(null)}>Don’t upload</button>
        <span class="hint">Only the file you choose goes to the page.</span>
      </div>
    </div>
  {:else if prompt?.kind === 'question'}
    <div class="prompt" role="alert" data-testid="agent-prompt" data-kind="question">
      <p>
        <Icon name="question" size={15} />
        <span>{prompt.question}</span>
      </p>
      <span class="hint">Type your answer below.</span>
    </div>
  {/if}

  <div class="controls">
    <span class="dot" aria-hidden="true"></span>
    <span class="elapsed" title="Time since the task started">{clock(now - startedAt)}</span>
    <span class="status" role="status" data-testid="run-status" title={label}>{label}</span>
    {#if runState === 'running'}
      <button type="button" class="icon" aria-label="Pause" title="Pause" onclick={onpause}>
        <Icon name="pause" size={16} />
      </button>
      <button
        type="button"
        class="icon"
        aria-label="Take over"
        title="Take over: pause and use the page yourself"
        onclick={ontakeover}
      >
        <Icon name="hand" size={16} />
      </button>
    {:else if runState === 'paused'}
      <button type="button" class="icon" aria-label="Resume" title="Resume" onclick={onresume}>
        <Icon name="play" size={16} />
      </button>
      <button
        type="button"
        class="icon"
        aria-label="Take over"
        title="Take over: use the page yourself"
        onclick={ontakeover}
      >
        <Icon name="hand" size={16} />
      </button>
    {:else if runState === 'taken-over'}
      <button type="button" class="handback" onclick={onresume}>Hand back</button>
    {/if}
    <button type="button" class="icon" aria-label="Stop task" title="Stop" onclick={onstop}>
      <Icon name="stop" size={16} />
    </button>
    <!-- On a line of its own, so the step stays readable in a narrow panel. -->
    {#if usage}
      <span
        class="usage"
        data-testid="run-usage"
        title="Tokens used so far, and the estimated cost"
      >
        {usage}
      </span>
    {/if}
  </div>
</div>

<style>
.run {
  display: grid;
  /* Without this the column grows to the step's full (unwrapped) text and
     pushes Pause, Take over and Stop out of a narrow panel. */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--s-3);
  padding-bottom: var(--s-3);
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 2px;
  font-size: var(--t-small);
}

.dot {
  flex: none;
  width: 7px;
  height: 7px;
  margin: 0 var(--s-2) 0 var(--s-1);
  border-radius: 50%;
  background: var(--accent);
}

.run[data-state="paused"] .dot,
.run[data-state="taken-over"] .dot {
  background: var(--muted);
}

.elapsed {
  flex: none;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.elapsed::after {
  content: "·";
  margin: 0 var(--s-2);
}

.status {
  margin-right: auto;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
}

.usage {
  flex-basis: 100%;
  min-width: 0;
  /* Lined up under the elapsed time, past the dot. */
  padding-left: calc(7px + var(--s-1) + var(--s-2));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.handback {
  min-height: 30px;
  padding: 0 var(--s-3);
  font-size: var(--t-small);
}

.prompt {
  padding: var(--s-3) var(--s-4) var(--s-4);
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.prompt p {
  margin: 0;
  display: flex;
  gap: var(--s-2);
  align-items: flex-start;
}

.prompt :global(svg) {
  flex: none;
  margin-top: 3px;
  color: var(--accent);
}

.prompt strong {
  font-weight: 500;
}

/* A routine step keeps the quiet card with Allow as the main button. One
   that's hard to undo gets a red edge and header, and Don't allow leads. */
.confirm[data-tier="consequential"] {
  border-color: var(--danger-edge);
  border-top: 3px solid var(--danger);
}

.confirm[data-tier="consequential"] .title,
.confirm[data-tier="consequential"] :global(svg) {
  color: var(--danger);
}

.prompt p.title {
  align-items: center;
  font-weight: 600;
}

.prompt p.title :global(svg) {
  margin-top: 0;
}

.prompt p.reason {
  display: block;
  margin-top: var(--s-1);
}

.facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--s-1) var(--s-3);
  margin: var(--s-3) 0 0;
  padding-top: var(--s-3);
  border-top: 1px solid var(--border);
  font-size: var(--t-small);
  line-height: 1.5;
}

.facts dt {
  color: var(--muted);
}

.facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.facts em {
  font-style: normal;
  color: var(--danger);
}

button.go {
  color: var(--danger);
  border-color: var(--danger-edge);
}

.hint {
  display: block;
  margin-top: var(--s-2);
  font-size: var(--t-small);
  color: var(--muted);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  margin-top: var(--s-4);
}

/* A button's label stays on one line; a long one ("Send to …") is cut, with the
   whole label in the card's facts. The Escape hint moves under the buttons. */
.actions button {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actions .hint {
  margin: 0 0 0 auto;
  white-space: nowrap;
}

.prompt:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
</style>
