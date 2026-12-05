<script lang="ts">
import Icon from '@/ui/Icon.svelte';
import type { Workflow } from '@/workflows/types';

let {
  workflows,
  canRun,
  why,
  onrun,
  ondelete,
  onclose,
}: {
  workflows: Workflow[];
  canRun: boolean;
  /** Why workflows can't run right now, if they can't. */
  why: string;
  onrun: (workflow: Workflow) => void;
  ondelete: (id: string) => void;
  onclose: () => void;
} = $props();

/** The workflow waiting for "Delete?" to be confirmed. */
let deleting = $state<string | null>(null);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
</script>

<section class="workflows" aria-label="Saved workflows" data-testid="workflows">
  <header class="top">
    <h2>Saved workflows</h2>
    <button
      class="icon"
      type="button"
      aria-label="Close saved workflows"
      title="Close"
      onclick={onclose}
    >
      <Icon name="cross" />
    </button>
  </header>
  {#if workflows.length === 0}
    <p class="muted">
      None yet. When a task goes well, choose “Save as workflow” under Tabnaut's reply to run it
      again later.
    </p>
  {:else}
    {#if !canRun && why}
      <p class="muted">{why}</p>
    {/if}
    <ul>
      {#each workflows as workflow (workflow.id)}
        <li data-testid="workflow">
          <div class="info">
            <span class="name">{workflow.name}</span>
            <span class="muted">
              {workflow.steps.length} step{workflow.steps.length === 1 ? '' : 's'}
              {#if hostOf(workflow.startUrl)}
                {' · '}{hostOf(workflow.startUrl)}
              {/if}
              {' · '}{workflow.finish === 'model' ? 'then the model answers' : 'no model needed'}
            </span>
          </div>
          {#if deleting === workflow.id}
            <div class="actions">
              <button
                type="button"
                class="danger"
                onclick={() => {
                  deleting = null;
                  ondelete(workflow.id);
                }}
              >
                Delete
              </button>
              <button type="button" onclick={() => (deleting = null)}>Keep</button>
            </div>
          {:else}
            <div class="actions">
              <button
                type="button"
                class="run"
                disabled={!canRun}
                aria-label={`Run ${workflow.name}`}
                onclick={() => onrun(workflow)}
              >
                <Icon name="play" size={14} /> Run
              </button>
              <button
                type="button"
                class="icon"
                aria-label={`Delete ${workflow.name}`}
                title="Delete"
                onclick={() => (deleting = workflow.id)}
              >
                <Icon name="trash" size={15} />
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
.workflows {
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

ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}

li {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-3) var(--s-3) var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.name {
  font-weight: 500;
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  align-items: center;
  gap: var(--s-1);
  flex-shrink: 0;
}

.run {
  min-height: 32px;
  padding: 0 var(--s-3);
}

.danger {
  min-height: 32px;
  padding: 0 var(--s-3);
  color: var(--danger);
  border-color: var(--danger);
}
</style>
