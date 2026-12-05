<script lang="ts">
import { tick } from 'svelte';
import { WORKFLOW_LIMITS, type WorkflowDraft } from '@/workflows/types';

let {
  draft,
  onsave,
  oncancel,
}: {
  draft: WorkflowDraft;
  onsave: (name: string) => void;
  oncancel: () => void;
} = $props();

const suggested = (() => {
  const line = draft.prompt.replace(/\s+/g, ' ').trim();
  return line.length > 48 ? `${line.slice(0, 47)}…` : line;
})();
let name = $state(suggested);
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
  if (trimmed) onsave(trimmed.slice(0, WORKFLOW_LIMITS.name));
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
    {onkeydown}
    required
  >
  <p class="muted">
    {draft.steps.length} step{draft.steps.length === 1 ? '' : 's'} will run again in order, with the
    same checks and questions as this time{draft.finish === 'model'
      ? '. The model then reads the results and answers'
      : ', without the model'}. The text it typed is saved too, on this device only.
  </p>
  <ol class="steps">
    {#each draft.steps as step, index (index)}
      <li>{step.label}</li>
    {/each}
  </ol>
  <div class="actions">
    <button class="primary" type="submit" disabled={!name.trim()}>Save</button>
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
  max-height: 160px;
  overflow: auto;
  font-size: var(--t-small);
  line-height: 1.5;
  border-radius: var(--r-sm);
  background: var(--bg);
}

.steps li + li {
  margin-top: 2px;
}

.actions {
  display: flex;
  gap: var(--s-2);
  margin-top: var(--s-2);
}
</style>
