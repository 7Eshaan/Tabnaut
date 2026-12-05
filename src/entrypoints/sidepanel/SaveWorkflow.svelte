<script lang="ts">
import { tick } from 'svelte';
import { canAsk, cleanLabel, suggestLabel, withAsks } from '@/workflows/fill-in';
import { WORKFLOW_LIMITS, type WorkflowDraft } from '@/workflows/types';

let {
  draft,
  onsave,
  oncancel,
}: {
  draft: WorkflowDraft;
  /** `asks`: the typing steps to ask for on each run, by index, with their labels. */
  onsave: (name: string, asks: Record<number, string>) => void;
  oncancel: () => void;
} = $props();

function suggest(prompt: string): string {
  const line = prompt.replace(/\s+/g, ' ').trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
}
let name = $state((() => suggest(draft.prompt))());
/** The user changed the name, so it no longer follows the request. */
let named = false;
// Typing steps the user wants asked for on each run, and what to call each value.
let asking = $state<Record<number, boolean>>({});
let labels = $state<Record<number, string>>(
  (() =>
    Object.fromEntries(
      draft.steps.flatMap((step, index) => (canAsk(step) ? [[index, suggestLabel(step)]] : [])),
    ))(),
);
const asks = $derived(
  Object.fromEntries(
    Object.entries(labels)
      .filter(([index]) => asking[Number(index)])
      .map(([index, label]) => [Number(index), cleanLabel(label)]),
  ) as Record<number, string>,
);
const valid = $derived(Object.values(asks).every(Boolean));

// Until the user names it, the name follows the request, with `{Label}` for values asked for.
$effect(() => {
  const suggestion = suggest(withAsks(draft, asks).prompt);
  if (!named) name = suggestion;
});
let field = $state<HTMLInputElement>();

$effect(() => {
  void tick().then(() => {
    field?.focus();
    field?.select();
  });
});

function submit(event: SubmitEvent) {
  event.preventDefault();
  const trimmed = name.trim();
  if (trimmed && valid) onsave(trimmed.slice(0, WORKFLOW_LIMITS.name), asks);
}

function onkeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    oncancel();
  }
}
</script>

<form class="save" onsubmit={submit} data-testid="save-workflow" aria-label="Save as workflow">
  <label for="workflow-name">Workflow name</label>
  <input
    id="workflow-name"
    bind:this={field}
    bind:value={name}
    maxlength={WORKFLOW_LIMITS.name}
    oninput={() => (named = true)}
    {onkeydown}
    required
  >
  <p class="muted">
    {draft.steps.length} step{draft.steps.length === 1 ? '' : 's'} will run again in order, with the
    same checks and questions as this time{draft.finish === 'model'
      ? '. The model then reads the results and answers'
      : ', without the model'}. The text it typed is saved too, on this device only, unless you
    choose <em>Ask each time</em>: then you fill it in when you run it, and it isn't saved.
  </p>
  <ol class="steps">
    {#each draft.steps as step, index (index)}
      <li data-testid="save-step">
        <span data-testid="save-step-label"
          >{asks[index]
            ? `Type {${asks[index]}} into ${step.target?.name ?? 'the field'}`
            : step.label}</span
        >
        {#if canAsk(step)}
          <span class="ask">
            <label>
              <input type="checkbox" bind:checked={asking[index]}>
              Ask each time
            </label>
            {#if asking[index]}
              <label class="ask-label">
                <span>Name</span>
                <input
                  bind:value={labels[index]}
                  maxlength={WORKFLOW_LIMITS.label}
                  required
                  aria-label="Name for the value in step {index + 1}"
                >
              </label>
            {/if}
          </span>
        {/if}
      </li>
    {/each}
  </ol>
  <div class="actions">
    <button class="primary" type="submit" disabled={!name.trim() || !valid}>Save</button>
    <button type="button" onclick={oncancel}>Cancel</button>
  </div>
</form>

<style>
.save {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  margin-top: var(--s-3);
  padding: var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

label {
  font-weight: 500;
}

.muted {
  margin: 0;
  font-size: var(--t-small);
  color: var(--muted);
}

.steps {
  margin: var(--s-1) 0 0;
  padding: var(--s-2) var(--s-3) var(--s-2) var(--s-6);
  max-height: 240px;
  overflow: auto;
  font-size: var(--t-small);
  line-height: 1.5;
  border-radius: var(--r-sm);
  background: var(--bg);
}

.steps li + li {
  margin-top: var(--s-1);
}

.ask {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-1) var(--s-3);
  margin: var(--s-1) 0 var(--s-1);
}

.ask label {
  display: inline-flex;
  align-items: center;
  gap: var(--s-2);
  font-weight: 400;
  color: var(--muted);
}

.ask-label {
  flex: 1;
  min-width: 140px;
}

.ask-label input {
  min-height: 32px;
  padding: var(--s-1) var(--s-2);
}

.actions {
  display: flex;
  gap: var(--s-2);
  margin-top: var(--s-2);
}
</style>
