<script lang="ts">
import { onDestroy } from 'svelte';
import { currentTab } from '@/page/current-tab';
import type { PageReadError, PageReader } from '@/page/read-page';
import { captureTab, type LabeledScreenshot, labelScreenshot } from '@/page/screenshot';
import { type PageAccess, requestAllSitesAccess } from '@/page/site-access';
import { DEFAULT_SNAPSHOT_BUDGET } from '@/perception/format';
import type { PageSnapshot } from '@/perception/merge';
import Icon from '@/ui/Icon.svelte';

/**
 * Shows exactly what the model would see of the current page: the element
 * snapshot, the readable text, labels on the page and a labeled screenshot.
 */
let {
  access,
  reader,
  allSites,
  onclose,
}: {
  access: PageAccess;
  reader: PageReader;
  allSites: boolean;
  onclose: () => void;
} = $props();

type Mode = 'elements' | 'text';

let mode = $state<Mode>('elements');
let output = $state('');
let stats = $state('');
let error = $state('');
let busy = $state(false);
let labels = $state(false);
let page = $state.raw<PageSnapshot | null>(null);
let shot = $state<LabeledScreenshot | null>(null);
let shotError = $state('');
let labeledTab: number | null = null;

const tabId = $derived(access.state === 'allowed' ? access.tabId : null);

// Re-read on every tab update (switch, navigation, load complete) and mode
// change: `access` is a new object each time the panel checks the tab.
$effect(() => {
  void access;
  if (tabId !== null) void refresh(tabId, mode);
  else {
    output = '';
    stats = '';
    page = null;
  }
});

onDestroy(() => {
  if (labeledTab !== null) void reader.hideLabels(labeledTab);
});

async function refresh(id: number, current: Mode) {
  busy = true;
  error = '';
  shot = null;
  try {
    if (current === 'elements') {
      const read = await reader.snapshot(id);
      page = read.page;
      output = read.formatted.text;
      const { controls, texts, tokens } = read.formatted;
      stats = [
        `${controls.shown}/${controls.total} controls`,
        `${texts.shown}/${texts.total} text`,
        `~${tokens.toLocaleString()} of ${DEFAULT_SNAPSHOT_BUDGET.toLocaleString()} tokens`,
        `${read.page.frames} frame${read.page.frames === 1 ? '' : 's'}`,
        `${read.page.elapsedMs} ms`,
      ].join(' · ');
      if (labels) await showLabels(id);
    } else {
      const read = await reader.readText(id);
      output = read.text;
      stats = [
        read.readable.isArticle ? 'Article text' : 'Whole page text (not an article)',
        `~${read.tokens.toLocaleString()} tokens`,
        read.cut ? 'cut to fit' : '',
      ]
        .filter(Boolean)
        .join(' · ');
    }
  } catch (caught) {
    error = (caught as PageReadError).message ?? String(caught);
    output = '';
    stats = '';
  } finally {
    busy = false;
  }
}

async function showLabels(id: number) {
  if (!page) return;
  await reader.showLabels(id, page);
  labeledTab = id;
}

async function toggleLabels() {
  labels = !labels;
  if (tabId === null) return;
  if (labels) {
    if (mode !== 'elements') mode = 'elements';
    else await showLabels(tabId);
  } else {
    await reader.hideLabels(tabId);
    labeledTab = null;
  }
}

function screenshot() {
  shotError = '';
  // Ask first, while the click still counts as a user gesture.
  const granted = allSites ? Promise.resolve(true) : requestAllSitesAccess();
  void granted.then(async (ok) => {
    if (!ok) {
      shotError = 'Screenshots need access to all sites. Nothing was captured.';
      return;
    }
    if (tabId === null) return;
    busy = true;
    try {
      const tab = await currentTab();
      if (!tab?.active || tab.windowId === undefined) {
        throw new Error('Switch to the tab first: only the visible tab can be captured.');
      }
      const read = await reader.snapshot(tabId);
      page = read.page;
      shot = await labelScreenshot(await captureTab(tab.windowId), read.page);
    } catch (caught) {
      shotError = caught instanceof Error ? caught.message : String(caught);
    } finally {
      busy = false;
    }
  });
}
</script>

<section class="inspector" aria-label="Page inspector" data-testid="inspector">
  <header class="top">
    <h2>What Tabnaut sees</h2>
    <button class="icon" type="button" aria-label="Close inspector" title="Close" onclick={onclose}>
      <Icon name="cross" />
    </button>
  </header>

  {#if access.state === 'allowed'}
    <div class="tools">
      <div class="segmented" role="radiogroup" aria-label="View">
        <label class:on={mode === 'elements'}>
          <input type="radio" name="mode" value="elements" bind:group={mode}>
          Elements
        </label>
        <label class:on={mode === 'text'}>
          <input type="radio" name="mode" value="text" bind:group={mode}>
          Text
        </label>
      </div>
      <button
        type="button"
        class="icon"
        aria-label="Read again"
        title="Read again"
        disabled={busy}
        onclick={() => tabId !== null && refresh(tabId, mode)}
      >
        <Icon name="refresh" size={16} />
      </button>
      <button
        type="button"
        class="icon"
        class:active={labels}
        aria-pressed={labels}
        aria-label="Show IDs on the page"
        title="Show IDs on the page"
        onclick={toggleLabels}
      >
        <Icon name="tag" size={16} />
      </button>
      <button
        type="button"
        class="icon"
        aria-label="Labeled screenshot"
        title={allSites
          ? 'Labeled screenshot'
          : 'Labeled screenshot (asks for access to all sites)'}
        disabled={busy}
        onclick={screenshot}
      >
        <Icon name="camera" size={16} />
      </button>
    </div>

    {#if stats}
      <p class="stats" data-testid="inspector-stats">{stats}</p>
    {/if}
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    {#if shotError}
      <p class="error" role="alert">{shotError}</p>
    {/if}
    {#if shot}
      <figure class="shot">
        <img
          src={shot.dataUrl}
          alt="Screenshot of the page with numbered element labels"
          width={shot.width}
          height={shot.height}
          data-testid="screenshot"
        >
        <figcaption>{shot.labels} labels · {shot.width}×{shot.height}</figcaption>
      </figure>
    {/if}
    <pre
      class="output"
      data-testid="inspector-output"
      aria-busy={busy}
    >{output || (busy ? 'Reading…' : '')}</pre>
  {:else if access.state === 'needs-permission'}
    <p class="muted">Allow Tabnaut on {access.host} (below) to see what it reads.</p>
  {:else if access.state === 'restricted'}
    <p class="muted">{access.reason}</p>
  {:else}
    <p class="muted">Open a web page to inspect it.</p>
  {/if}
</section>

<style>
.inspector {
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: var(--s-4);
  min-height: 100%;
  box-sizing: border-box;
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

.tools {
  display: flex;
  align-items: center;
  gap: 2px;
}

.segmented {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: var(--r-sm);
  background: var(--surface-2);
  margin-right: auto;
}

.segmented label {
  padding: 4px var(--s-3);
  border-radius: 6px;
  font-size: var(--t-small);
  color: var(--muted);
  cursor: pointer;
  transition:
    background-color var(--m-out) var(--ease),
    color var(--m-out) var(--ease);
}

.segmented label.on {
  background: var(--surface);
  color: var(--text);
  font-weight: 500;
  box-shadow: 0 0 0 1px var(--border);
}

.segmented input {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}

.segmented label:has(input:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.stats {
  margin: 0;
  font-size: var(--t-small);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.output {
  flex: 1;
  margin: 0;
  padding: var(--s-3);
  font: 12.5px / 1.55 var(--mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  box-shadow: var(--card-edge);
}

.shot {
  margin: 0;
}

.shot img {
  width: 100%;
  height: auto;
  border-radius: var(--r-sm);
  border: 1px solid var(--border);
}

.shot figcaption {
  margin-top: var(--s-1);
  font-size: var(--t-small);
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

.muted {
  color: var(--muted);
  margin: 0;
}
</style>
