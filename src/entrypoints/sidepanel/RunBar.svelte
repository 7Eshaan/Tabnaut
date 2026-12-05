<script lang="ts">
import { tick } from 'svelte';
import type { RunState } from '@/agent/control';
import type { ConfirmRequest } from '@/safety/policy';
import Icon from '@/ui/Icon.svelte';

/** Something the running task is waiting on the user for. */
export type AgentPrompt =
  | { kind: 'access'; host: string; url: string }
  | { kind: 'question'; question: string }
  | { kind: 'confirm'; request: ConfirmRequest };

/**
 * Controls for a running task (pause, take over, stop) and whatever the task
 * is waiting on: site access, an answer to a question, or the go-ahead for a
 * risky step.
 */
let {
  state: runState,
  status,
  usage = '',
  prompt,
  onpause,
  onresume,
  ontakeover,
  onstop,
  onallow,
  ondeny,
  onconfirm,
}: {
  state: RunState;
  /** What the agent is doing now, e.g. `Step 3 · Click button "Save"`. */
  status: string;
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
} = $props();

let box = $state<HTMLElement>();

// A prompt that needs a decision takes the focus, so keyboard and screen-reader
// users land on it. The box itself, not "Allow", so Enter can't approve by accident.
$effect(() => {
  if (prompt?.kind === 'access' || prompt?.kind === 'confirm') void tick().then(() => box?.focus());
});

const label = $derived(
  runState === 'paused'
    ? 'Paused'
    : runState === 'taken-over'
      ? 'You have control. Tabnaut is paused'
      : status || 'Working…',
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
  {:else if prompt?.kind === 'confirm'}
    <div
      class="prompt confirm"
      role="alertdialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-step"
      tabindex="-1"
      bind:this={box}
      data-testid="agent-prompt"
      data-kind="confirm"
      data-risk={prompt.request.kind}
    >
      <p id="confirm-title">
        <Icon name="shield" size={15} />
        <span><strong>Allow this step?</strong> {prompt.request.reason}</span>
      </p>
      <p class="step" id="confirm-step" data-testid="confirm-step">
        {prompt.request.step} <span class="site">on {prompt.request.site}</span>
      </p>
      {#if prompt.request.details.length}
        <ul class="details" data-testid="confirm-details">
          {#each prompt.request.details as line, index (index)}
            <li>{line}</li>
          {/each}
        </ul>
      {/if}
      <div class="actions">
        <button type="button" class="primary" onclick={() => onconfirm(true)}>Allow</button>
        <button type="button" onclick={() => onconfirm(false)}>Don’t allow</button>
        <span class="hint">Esc: don’t allow</span>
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
    <span class="status" role="status" data-testid="run-status" title={label}>{label}</span>
    {#if usage}
      <span
        class="usage"
        data-testid="run-usage"
        title="Tokens used so far, and the estimated cost"
      >
        {usage}
      </span>
    {/if}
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
  align-items: center;
  gap: 2px;
  font-size: var(--t-small);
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
  flex: none;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  margin-right: var(--s-1);
}

.run[data-state="running"] .status::before {
  content: "";
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: var(--s-2);
  border-radius: 50%;
  background: var(--accent);
  vertical-align: 1px;
  animation: live 2.4s ease-in-out infinite;
}

@keyframes live {
  50% {
    opacity: 0.35;
  }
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

.confirm {
  background: var(--warn-soft);
  border-color: var(--warn-edge);
}

.confirm :global(svg) {
  color: var(--warn);
}

.prompt strong {
  font-weight: 500;
}

.prompt p.step {
  display: block;
  margin-top: var(--s-3);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-sm);
  background: var(--surface);
  border: 1px solid var(--border);
  font-weight: 500;
  overflow-wrap: anywhere;
}

.site {
  font-weight: 400;
  color: var(--muted);
}

.details {
  margin: var(--s-2) 0 0;
  padding-left: var(--s-5);
  font-size: var(--t-small);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.details li + li {
  margin-top: 2px;
}

.hint {
  display: block;
  margin-top: var(--s-2);
  font-size: var(--t-small);
  color: var(--muted);
}

.actions {
  display: flex;
  gap: var(--s-2);
  margin-top: var(--s-4);
}

.actions .hint {
  margin: 0 0 0 auto;
  align-self: center;
}

.prompt:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .run[data-state="running"] .status::before {
    animation: none;
  }
}
</style>
