<script lang="ts">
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
  state,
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

const label = $derived(
  state === 'paused'
    ? 'Paused'
    : state === 'taken-over'
      ? 'You have control. Tabnaut is paused'
      : status || 'Working…',
);
</script>

<div class="run" data-testid="run-controls" data-state={state}>
  {#if prompt?.kind === 'access'}
    <div class="prompt" role="alert" data-testid="agent-prompt" data-kind="access">
      <p>
        <Icon name="globe" size={15} />
        Tabnaut needs access to <strong>{prompt.host}</strong> to continue.
      </p>
      <div class="actions">
        <button type="button" class="primary" onclick={onallow}>Allow on {prompt.host}</button>
        <button type="button" onclick={ondeny}>Don’t allow</button>
      </div>
    </div>
  {:else if prompt?.kind === 'confirm'}
    <div
      class="prompt confirm"
      role="alertdialog"
      aria-labelledby="confirm-title"
      data-testid="agent-prompt"
      data-kind="confirm"
      data-risk={prompt.request.kind}
    >
      <p id="confirm-title">
        <Icon name="shield" size={15} />
        <span><strong>Allow this step?</strong> {prompt.request.reason}</span>
      </p>
      <p class="step" data-testid="confirm-step">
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
    <span class="status" data-testid="run-status" title={label}>{label}</span>
    {#if usage}
      <span
        class="usage"
        data-testid="run-usage"
        title="Tokens used so far, and the estimated cost"
      >
        {usage}
      </span>
    {/if}
    {#if state === 'running'}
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
    {:else if state === 'paused'}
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
    {:else if state === 'taken-over'}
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
  gap: 8px;
  padding-bottom: 8px;
}

.controls {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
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
  margin-right: 4px;
}

.run[data-state="running"] .status::before {
  content: "";
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  50% {
    opacity: 0.3;
  }
}

.handback {
  font-size: 12px;
  padding: 3px 10px;
  border-color: var(--accent);
  color: var(--accent);
}

.prompt {
  padding: 10px 12px;
  border-radius: var(--radius);
  background: var(--accent-soft);
  font-size: 13px;
}

.prompt p {
  margin: 0;
  display: flex;
  gap: 6px;
  align-items: flex-start;
}

.prompt :global(svg) {
  flex: none;
  margin-top: 2px;
}

.confirm {
  background: var(--warn-soft);
  border: 1px solid var(--warn);
}

.prompt p.step {
  margin-top: 6px;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.site {
  font-weight: 400;
  color: var(--muted);
}

.details {
  margin: 6px 0 0;
  padding-left: 20px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.hint {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  color: var(--muted);
}

.actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.actions button {
  font-size: 12.5px;
  padding: 4px 12px;
}
</style>
