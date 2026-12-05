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
  gap: 6px;
  margin-top: 8px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
}

label {
  font-size: 12px;
  font-weight: 600;
}

input {
  font: inherit;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
}

.muted {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.steps {
  margin: 0;
  padding-left: 20px;
  max-height: 140px;
  overflow: auto;
  font-size: 12px;
}

.actions {
  display: flex;
  gap: 6px;
}
</style>
