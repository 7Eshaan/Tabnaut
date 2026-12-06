<script lang="ts">
import { tick } from 'svelte';
import { MAX_TASK_SITES, parseSite, type SiteSet } from '@/safety/task-sites';
import Icon from '@/ui/Icon.svelte';

/**
 * The sites a task may use, as chips above the composer: the site it starts
 * on, then any the user adds. Anything else is refused in code (ADR 0027).
 * Sites can be added while a task runs (it may ask for one); removing them,
 * or choosing any site, waits until it ends.
 */
let {
  sites,
  start,
  busy,
  onadd,
  onremove,
  onany,
}: {
  sites: SiteSet;
  /** The site the task starts on: always in the set, so it has no remove button. */
  start: string | null;
  busy: boolean;
  onadd: (site: string) => void;
  onremove: (site: string) => void;
  onany: (any: boolean) => void;
} = $props();

let adding = $state(false);
let value = $state('');
let error = $state('');
let field = $state<HTMLInputElement>();
let addButton = $state<HTMLButtonElement>();

async function openForm() {
  adding = true;
  value = '';
  error = '';
  await tick();
  field?.focus();
}

async function closeForm() {
  adding = false;
  error = '';
  await tick();
  addButton?.focus();
}

function submit(event: SubmitEvent) {
  event.preventDefault();
  const site = parseSite(value);
  if (!site) {
    error = 'Enter a site, such as docs.example.com or localhost:3000.';
    return;
  }
  if (sites !== 'any' && !sites.includes(site) && sites.length >= MAX_TASK_SITES) {
    error = `A task can use up to ${MAX_TASK_SITES} sites.`;
    return;
  }
  onadd(site);
  void closeForm();
}

function onkeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  // Escape closes the form; it doesn't decline a prompt or stop the task.
  event.preventDefault();
  event.stopPropagation();
  void closeForm();
}
</script>

<!-- A fieldset's legend can't sit in line with the chips; a labelled group reads the same. -->
<!-- biome-ignore lint/a11y/useSemanticElements: see above -->
<div
  class="sites"
  role="group"
  aria-labelledby="task-sites-label"
  data-testid="task-sites"
  data-any={sites === 'any'}
>
  <span class="label" id="task-sites-label">{busy ? 'This task can use' : 'Tasks can use'}</span>
  {#if sites === 'any'}
    <span class="chip any">Any site you allow</span>
    {#if !busy}
      <button type="button" class="link" onclick={() => onany(false)} data-testid="limit-sites">
        Limit to sites
      </button>
    {/if}
  {:else}
    {#each sites as site (site)}
      <span class="chip" data-testid="task-site">
        {site}
        {#if site !== start && !busy}
          <button
            type="button"
            class="remove"
            aria-label={`Remove ${site}`}
            title="Remove"
            onclick={() => onremove(site)}
          >
            <Icon name="cross" size={12} />
          </button>
        {/if}
      </span>
    {:else}
      <span class="none">no sites yet</span>
    {/each}
    {#if adding}
      <form class="add" onsubmit={submit}>
        <input
          bind:this={field}
          bind:value
          {onkeydown}
          aria-label="Site to add"
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? 'task-site-error' : undefined}
          placeholder="docs.example.com"
          autocomplete="off"
          spellcheck="false"
          data-testid="task-site-input"
        >
        <button type="submit">Add</button>
      </form>
    {:else}
      <button
        type="button"
        class="link"
        bind:this={addButton}
        onclick={openForm}
        data-testid="add-site"
      >
        <Icon name="plus" size={12} /> Add site
      </button>
    {/if}
    {#if !busy && !adding}
      <button
        type="button"
        class="link"
        title="Let this task use any site you allow Tabnaut on"
        onclick={() => onany(true)}
        data-testid="any-site"
      >
        Any site
      </button>
    {/if}
  {/if}
  {#if error}
    <p class="error" id="task-site-error" role="alert">{error}</p>
  {/if}
</div>

<style>
.sites {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-1) var(--s-2);
  padding: 0 var(--s-1) var(--s-2);
  font-size: var(--t-small);
  color: var(--muted);
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  min-height: 24px;
  padding: 0 var(--s-2);
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text);
  font-family: var(--mono);
  overflow-wrap: anywhere;
}

.chip.any {
  font-family: inherit;
}

.remove {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  margin-right: -6px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  color: var(--muted);
}

.remove:hover {
  color: var(--text);
  background: var(--surface-2);
}

.link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 0 var(--s-1);
  border: 0;
  background: none;
  color: var(--accent);
  font-size: var(--t-small);
}

.link:hover {
  text-decoration: underline;
}

.add {
  display: inline-flex;
  gap: var(--s-1);
}

.add input {
  width: 16ch;
  min-height: 26px;
  padding: 0 var(--s-2);
  font-size: var(--t-small);
}

.add button {
  min-height: 26px;
  padding: 0 var(--s-2);
  font-size: var(--t-small);
}

.none {
  font-style: normal;
}

.error {
  flex-basis: 100%;
  margin: 0;
  color: var(--danger);
}
</style>
