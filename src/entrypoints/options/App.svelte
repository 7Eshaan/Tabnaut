<script lang="ts">
import { onMount } from 'svelte';
import icon from '@/assets/icon.svg';
import { type CheckResult, checkText, checkTools } from '@/llm/connection-test';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { listModels } from '@/llm/list-models';
import { builtInPrice, PRICES_AS_OF } from '@/llm/pricing';
import { fullControlApi } from '@/page/full-control';
import {
  hasAllSitesAccess,
  hostOf,
  providerAccessPattern,
  removeAllSitesAccess,
  requestAllSitesAccess,
  watchPermissions,
} from '@/page/site-access';
import {
  defaultSettings,
  normaliseBaseURL,
  PROVIDER_IDS,
  PROVIDERS,
  type ProviderId,
  RESOLVE_MESSAGES,
  resolveProvider,
  type Settings,
} from '@/shared/providers';
import { loadSettings, saveSettings } from '@/shared/settings-store';
import Icon from '@/ui/Icon.svelte';

type CheckState =
  | { state: 'idle' }
  | { state: 'running' }
  | { state: 'done'; text: CheckResult; tools?: CheckResult }
  | { state: 'error'; message: string };

let draft = $state<Settings>(defaultSettings());
let selected = $state<ProviderId>('anthropic');
let loaded = $state(false);
let showKey = $state(false);
/** The "Saved" line by each section's heading. */
let modelStatus = $state('');
let agentStatus = $state('');
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let models = $state<string[]>([]);
let modelsMessage = $state('');
let loadingModels = $state(false);
let check = $state<CheckState>({ state: 'idle' });
// Whether Tabnaut may use every site without asking (the `<all_urls>` permission).
let allSites = $state(false);
// The price fields, as typed (empty means "no price of my own").
let priceIn = $state<number | null>(null);
let priceOut = $state<number | null>(null);
// Only builds with the debugger permission (Chrome) offer full control.
const canUseFullControl = fullControlApi() !== null;

const info = $derived(PROVIDERS[selected]);
const config = $derived(draft.providers[selected]);
const modelOptions = $derived([...new Set([...info.suggestedModels, ...models])]);
const knownPrice = $derived(builtInPrice(config.model));

function showPrice(id: ProviderId) {
  const price = draft.providers[id].price;
  priceIn = price?.input ?? null;
  priceOut = price?.output ?? null;
}

/** Both fields filled with sensible numbers, or neither. */
function typedPrice(): { input: number; output: number } | null {
  const valid = (value: number | null) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return valid(priceIn) && valid(priceOut)
    ? { input: priceIn as number, output: priceOut as number }
    : null;
}

onMount(() => {
  void (async () => {
    draft = await loadSettings();
    selected = draft.activeProvider ?? 'anthropic';
    showPrice(selected);
    allSites = await hasAllSitesAccess();
    loaded = true;
  })();
  // The permission can also change in the browser's own extension settings,
  // or from the inspector's screenshot button.
  return watchPermissions(() => {
    void hasAllSitesAccess().then((granted) => (allSites = granted));
  });
});

/**
 * Turns access to all sites on or off. The browser asks the user to confirm
 * turning it on. Call before any `await`: Firefox prompts only during a click.
 */
function setAllSites(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const change = input.checked ? requestAllSitesAccess() : removeAllSitesAccess();
  void change
    .catch(() => false)
    .then(() => hasAllSitesAccess())
    .then((granted) => {
      allSites = granted;
      input.checked = granted;
    });
}

function choose(id: ProviderId) {
  selected = id;
  showPrice(id);
  showKey = false;
  models = [];
  modelsMessage = '';
  check = { state: 'idle' };
  void saveModel();
}

/** Saves a moment after the last keystroke, so typing a key saves once, not per letter. */
function changed() {
  clearTimeout(saveTimer);
  modelStatus = '';
  saveTimer = setTimeout(() => void saveModel(), 400);
}

/**
 * Asks for access to a compatible provider's address on the internet, so
 * requests pass CORS (see `providerAccessPattern`). Call it before any `await`
 * in a click handler: Firefox shows the prompt only during a user gesture.
 * Chrome answers at once, without a prompt, when access is already granted.
 */
function reachProvider(baseURL: string): Promise<boolean> {
  const pattern = providerAccessPattern(selected, baseURL);
  return pattern
    ? browser.permissions.request({ origins: [pattern] }).catch(() => false)
    : Promise.resolve(true);
}

function noAccessMessage(baseURL: string): string {
  return `Tabnaut needs your OK to reach ${hostOf(baseURL)}, since its API doesn't accept requests from extensions otherwise. Try again and choose Allow.`;
}

/**
 * Saves the provider fields as they are. The chosen provider becomes the one
 * Tabnaut uses once it's ready (a key and a model), so looking at another
 * provider doesn't break a working setup.
 */
async function saveModel() {
  clearTimeout(saveTimer);
  const typed = $state.snapshot(draft);
  typed.providers[selected].price = typedPrice();
  // Agent settings save on their own: keep whatever is stored for them.
  const settings = await loadSettings();
  settings.providers = typed.providers;
  const previous = settings.activeProvider;
  const result = resolveProvider(settings, selected);
  if (result.ok) settings.activeProvider = selected;
  await saveSettings(settings);
  draft.activeProvider = settings.activeProvider;
  if (!result.ok) {
    const still =
      previous && previous !== selected && resolveProvider(settings).ok
        ? `Saved. Tabnaut still uses ${PROVIDERS[previous].label} until this one is ready: `
        : 'Saved, but not ready yet: ';
    modelStatus = `${still}${RESOLVE_MESSAGES[result.reason]}`;
    return;
  }
  const pattern = providerAccessPattern(selected, result.provider.baseURL);
  const reachable =
    !pattern || (await browser.permissions.contains({ origins: [pattern] }).catch(() => false));
  modelStatus = reachable
    ? `Saved. Tabnaut will use ${info.label} · ${result.provider.model}.`
    : `Saved. Tabnaut also needs your OK to reach ${hostOf(result.provider.baseURL)}: choose Test connection and allow it.`;
}

async function setFullControl(event: Event) {
  const enabled = (event.currentTarget as HTMLInputElement).checked;
  const settings = await loadSettings();
  settings.agent.fullControl = enabled;
  await saveSettings(settings);
  draft.agent.fullControl = enabled;
  agentStatus = 'Saved';
}

async function setScreenshots(event: Event) {
  const value = (event.currentTarget as HTMLSelectElement).value;
  const choice = value === 'on' || value === 'off' ? value : 'auto';
  const settings = await loadSettings();
  settings.agent.screenshots = choice;
  await saveSettings(settings);
  draft.agent.screenshots = choice;
  agentStatus = 'Saved';
}

async function setJournal(event: Event) {
  const enabled = (event.currentTarget as HTMLInputElement).checked;
  const settings = await loadSettings();
  settings.agent.journal = enabled;
  await saveSettings(settings);
  draft.agent.journal = enabled;
  agentStatus = 'Saved';
}

async function setApproval(event: Event) {
  const value = (event.currentTarget as HTMLInputElement).value === 'every' ? 'every' : 'risky';
  const settings = await loadSettings();
  settings.agent.approval = value;
  await saveSettings(settings);
  draft.agent.approval = value;
  agentStatus = 'Saved';
}

async function loadModels() {
  const baseURL = normaliseBaseURL(config.baseURL || info.defaultBaseURL);
  if (!baseURL) {
    modelsMessage = RESOLVE_MESSAGES['bad-base-url'];
    return;
  }
  const access = reachProvider(baseURL);
  loadingModels = true;
  modelsMessage = '';
  try {
    if (!(await access)) {
      modelsMessage = noAccessMessage(baseURL);
      return;
    }
    models = await listModels({ id: selected, apiKey: config.apiKey.trim(), baseURL });
    modelsMessage = models.length
      ? `${models.length} models available. Start typing to filter.`
      : 'The provider returned no models.';
  } catch (error) {
    modelsMessage = describeError(error, { id: selected, baseURL });
  } finally {
    loadingModels = false;
  }
}

async function testConnection() {
  const result = resolveProvider($state.snapshot(draft), selected);
  if (!result.ok) {
    check = { state: 'error', message: RESOLVE_MESSAGES[result.reason] };
    return;
  }
  const access = reachProvider(result.provider.baseURL);
  check = { state: 'running' };
  try {
    if (!(await access)) {
      check = { state: 'error', message: noAccessMessage(result.provider.baseURL) };
      return;
    }
    void saveModel();
    const model = await createModel(result.provider);
    const text = await checkText(model);
    check = { state: 'done', text };
    const tools = await checkTools(model);
    check = { state: 'done', text, tools };
  } catch (error) {
    check = { state: 'error', message: describeError(error, result.provider) };
  }
}
</script>

<main class="page">
  <header class="title">
    <img src={icon} alt="" width="28" height="28">
    <h1>Tabnaut settings</h1>
  </header>

  {#if loaded}
    <form
      class="card"
      onsubmit={(event) => {
        event.preventDefault();
        void saveModel();
      }}
    >
      <div class="head">
        <h2 id="model-heading">Model</h2>
        <p class="saved" role="status" data-testid="save-message">{modelStatus}</p>
      </div>
      <p class="intro muted">
        Choose the model Tabnaut uses. You bring your own key. Changes save as you go.
      </p>
      <fieldset class="providers">
        <legend class="visually-hidden">Provider</legend>
        {#each PROVIDER_IDS as id (id)}
          <label class="provider" class:selected={selected === id}>
            <input
              type="radio"
              name="provider"
              value={id}
              checked={selected === id}
              onchange={() => choose(id)}
            >
            <span class="provider-name">{PROVIDERS[id].label}</span>
            <span class="muted small">{PROVIDERS[id].blurb}</span>
          </label>
        {/each}
      </fieldset>

      <section class="fields">
        <div class="field">
          <label for="api-key">
            API key
            {#if !info.keyRequired}
              <span class="muted">(optional)</span>
            {/if}
          </label>
          <div class="with-button">
            <input
              id="api-key"
              type={showKey ? 'text' : 'password'}
              autocomplete="off"
              spellcheck="false"
              placeholder={info.keyPlaceholder}
              bind:value={draft.providers[selected].apiKey}
              oninput={changed}
            >
            <button
              type="button"
              class="icon"
              aria-label={showKey ? 'Hide key' : 'Show key'}
              onclick={() => (showKey = !showKey)}
            >
              <Icon name={showKey ? 'eye-off' : 'eye'} />
            </button>
          </div>
          {#if info.keyUrl}
            <p class="hint">
              <a href={info.keyUrl} target="_blank" rel="noreferrer"
                >Get an API key from {info.label}</a
              >
            </p>
          {/if}
        </div>

        <div class="field">
          <label for="base-url">Base URL</label>
          <input
            id="base-url"
            type="url"
            spellcheck="false"
            placeholder={info.defaultBaseURL}
            bind:value={draft.providers[selected].baseURL}
            oninput={changed}
          >
          <p class="hint">
            {#if selected === 'openai-compatible'}
              Ollama: <code>http://localhost:11434/v1</code> · LM Studio:
              <code>http://localhost:1234/v1</code> · OpenRouter:
              <code>https://openrouter.ai/api/v1</code>
            {:else}
              Leave empty to use {info.defaultBaseURL}.
            {/if}
          </p>
        </div>

        <div class="field">
          <label for="model">Model</label>
          <div class="with-button">
            <input
              id="model"
              type="text"
              list="model-options"
              spellcheck="false"
              placeholder={info.suggestedModels[0] ?? 'Load the list or type a model ID'}
              bind:value={draft.providers[selected].model}
              oninput={changed}
            >
            <datalist id="model-options">
              {#each modelOptions as option (option)}
                <option value={option}></option>
              {/each}
            </datalist>
            <button type="button" onclick={loadModels} disabled={loadingModels}>
              {loadingModels ? 'Loading…' : 'Load models'}
            </button>
          </div>
          {#if modelsMessage}
            <p class="hint" role="status">{modelsMessage}</p>
          {/if}
        </div>
      </section>

      <div class="actions">
        <button type="button" onclick={testConnection} disabled={check.state === 'running'}>
          {check.state === 'running' ? 'Testing…' : 'Test connection'}
        </button>
        <span class="muted small">Sends two small requests, which cost a few tokens.</span>
      </div>

      {#if check.state !== 'idle'}
        <section class="checks" aria-live="polite" data-testid="checks">
          <h3>Connection test</h3>
          {#if check.state === 'running'}
            <p class="muted">Sending two small requests to {info.label}…</p>
          {:else if check.state === 'error'}
            <p class="bad" data-testid="check-error">
              <Icon name="cross" size={16} />
              {check.message}
            </p>
          {:else}
            <p class={check.text.ok ? 'good' : 'bad'} data-testid="check-text">
              <Icon name={check.text.ok ? 'check' : 'cross'} size={16} />
              Reply: {check.text.detail}
            </p>
            {#if check.tools}
              <p class={check.tools.ok ? 'good' : 'bad'} data-testid="check-tools">
                <Icon name={check.tools.ok ? 'check' : 'cross'} size={16} />
                Tool calling: {check.tools.detail}
              </p>
            {:else}
              <p class="muted">Checking tool calling…</p>
            {/if}
          {/if}
        </section>
      {/if}

      {#if selected === 'openai-compatible'}
        <aside class="note">
          <strong>Running a local model?</strong> Your server must accept requests from the
          extension. For Ollama, start it with
          <code>OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*"</code>. In LM Studio, turn
          on CORS in the server settings. Local models must support tool calling to run tasks.
        </aside>
      {/if}

      <fieldset class="field price">
        <legend>Price <span class="muted">(optional, for the cost meter)</span></legend>
        <div class="price-row">
          <label>
            Input $
            <input
              id="price-input"
              type="number"
              min="0"
              step="any"
              inputmode="decimal"
              placeholder={knownPrice ? String(knownPrice.input) : ''}
              bind:value={priceIn}
              oninput={changed}
            >
          </label>
          <label>
            Output $
            <input
              id="price-output"
              type="number"
              min="0"
              step="any"
              inputmode="decimal"
              placeholder={knownPrice ? String(knownPrice.output) : ''}
              bind:value={priceOut}
              oninput={changed}
            >
          </label>
          <span class="muted">per million tokens</span>
        </div>
        <p class="hint">
          {#if knownPrice}
            Leave empty to use Tabnaut's price for {config.model.trim()}: ${knownPrice.input} in, ${knownPrice.output}
            out (as of {PRICES_AS_OF}).
          {:else if selected === 'openai-compatible'}
            Local servers are free. For a paid service, enter its price to see the cost of each
            task.
          {:else}
            Enter the model's price to see the cost of each task; otherwise Tabnaut shows tokens
            only.
          {/if}
        </p>
      </fieldset>
    </form>

    <section class="card" data-testid="agent-settings" aria-labelledby="agent-heading">
      <div class="head">
        <h2 id="agent-heading">Agent</h2>
        <p class="saved" role="status" data-testid="agent-saved">{agentStatus}</p>
      </div>
      <fieldset class="approval">
        <legend>Ask before</legend>
        <label>
          <input
            type="radio"
            name="approval"
            value="risky"
            checked={draft.agent.approval === 'risky'}
            onchange={setApproval}
          >
          Risky steps (recommended)
        </label>
        <p class="muted small">
          Submitting forms, buying, sending or posting, deleting, downloading, and passing
          information from one site to another.
        </p>
        <label>
          <input
            type="radio"
            name="approval"
            value="every"
            checked={draft.agent.approval === 'every'}
            onchange={setApproval}
          >
          Every step
        </label>
        <p class="muted small">Tabnaut waits for your OK before each click, keystroke and page.</p>
      </fieldset>
      <label class="toggle">
        <input
          type="checkbox"
          checked={draft.agent.journal}
          aria-describedby="journal-hint"
          onchange={setJournal}
          data-testid="keep-journal"
        >
        Keep a journal of tasks
      </label>
      <p class="muted small" id="journal-hint">
        The last 50 tasks: their steps, what you allowed or declined, what Tabnaut refused, and how
        they ended. Kept on this device only, and never sent anywhere. Open it with the journal
        button in the panel, where you can save or clear it.
      </p>
      {#if canUseFullControl}
        <label class="toggle">
          <input
            type="checkbox"
            checked={draft.agent.fullControl}
            aria-describedby="full-control-hint"
            onchange={setFullControl}
            data-testid="full-control"
          >
          Full control (Chrome)
        </label>
        <p class="muted small" id="full-control-hint">
          Tabnaut works through Chrome's debugger: real clicks, typing, hovering and dragging that
          sites can't tell from yours, the page's own pop-up questions, waiting for pages that load
          as you go, and screenshots. Chrome shows a "started debugging this browser" bar while a
          task runs; cancel it to stop this for the task. Off: Tabnaut uses script events, which
          some sites ignore.
        </p>
      {/if}
      <div class="field">
        <label for="screenshots">Screenshots</label>
        <select
          id="screenshots"
          value={draft.agent.screenshots}
          aria-describedby="screenshots-hint"
          onchange={setScreenshots}
          data-testid="screenshots"
        >
          <option value="auto">When the model can see images</option>
          <option value="on">Always</option>
          <option value="off">Never</option>
        </select>
      </div>
      <p class="muted small" id="screenshots-hint">
        Lets the model look at the page as an image, for things the page's text leaves out such as
        charts, maps and canvas. Screenshots go to your model provider like the page text does.
      </p>
    </section>

    <section class="card" aria-labelledby="sites-heading">
      <div class="head">
        <h2 id="sites-heading">Sites</h2>
      </div>
      <label class="toggle">
        <input
          type="checkbox"
          role="switch"
          checked={allSites}
          aria-checked={allSites}
          aria-describedby="all-sites-hint"
          onchange={setAllSites}
          data-testid="all-sites"
        >
        Allow Tabnaut on all sites
      </label>
      <p class="muted small" id="all-sites-hint" data-testid="all-sites-hint">
        {#if allSites}
          Tabnaut can read any site without asking first. Each task still keeps to the sites it was
          given in the panel, risky steps still ask, information passed from one site to another is
          still checked, and browser and store pages stay off limits.
        {:else}
          Tabnaut asks the first time a task needs each site. Turn this on to skip that question;
          each task still keeps to its own sites, and risky steps still ask.
        {/if}
      </p>
    </section>

    <section class="about" aria-labelledby="about-heading">
      <h2 id="about-heading">About</h2>
      <p>
        Tabnaut {browser.runtime.getManifest().version}. Your key is stored only in this browser's
        local extension storage. It is never synced and is sent only to the provider above. Tabnaut
        has no server and collects no analytics.
      </p>
      <p>
        <a
          href="https://github.com/7Eshaan/Tabnaut/blob/main/PRIVACY.md"
          target="_blank"
          rel="noreferrer"
          >Privacy policy</a
        >
      </p>
    </section>
  {/if}
</main>

<style>
.page {
  max-width: 680px;
  margin: 0 auto;
  padding: var(--s-7) var(--s-5) 64px;
  font-size: var(--t-lead);
}

.title {
  display: flex;
  gap: var(--s-3);
  align-items: center;
  margin-bottom: var(--s-5);
}

.title img {
  border-radius: var(--r-sm);
}

h1 {
  margin: 0;
  font-size: var(--t-h1);
  letter-spacing: -0.02em;
}

h2 {
  font-size: var(--t-title);
  margin: 0;
}

/* A section's heading, with its "Saved" line beside it. */
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--s-1) var(--s-3);
  margin-bottom: var(--s-3);
}

.intro {
  margin: 0 0 var(--s-4);
  font-size: 14px;
}

.card {
  padding: var(--s-6);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.card + .card,
.card + .about {
  margin-top: var(--s-4);
}

.muted {
  color: var(--muted);
}

.small {
  font-size: 14px;
}

legend {
  font-weight: 500;
  margin-bottom: var(--s-3);
  padding: 0;
}

fieldset.providers {
  border: 0;
  padding: 0;
  margin: 0 0 var(--s-5);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--s-3);
}

.provider {
  display: grid;
  grid-template-columns: auto 1fr;
  column-gap: var(--s-3);
  row-gap: 2px;
  padding: var(--s-4);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  cursor: pointer;
  transition:
    border-color var(--m-out) var(--ease),
    background-color var(--m-out) var(--ease);
}

@media (hover: hover) and (pointer: fine) {
  .provider:hover {
    transition-duration: var(--m-in);
    background: var(--bg);
  }
}

.provider.selected {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
  background: var(--surface);
}

.provider input {
  grid-row: span 2;
  margin: 3px 0 0;
}

.provider-name {
  font-weight: 500;
}

.fields {
  display: grid;
  gap: var(--s-5);
}

.field label {
  display: block;
  font-weight: 500;
  margin-bottom: var(--s-2);
}

.fields input {
  min-height: 44px;
}

.with-button {
  display: flex;
  gap: var(--s-2);
}

.with-button button {
  min-height: 44px;
  white-space: nowrap;
}

.with-button button.icon {
  width: 44px;
  height: 44px;
}

fieldset.price {
  border: 0;
  padding: var(--s-5) 0 0;
  margin: var(--s-5) 0 0;
  border-top: 1px solid var(--border);
}

.price-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2) var(--s-4);
}

.field .price-row label {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  margin: 0;
  font-weight: 400;
}

.price-row input {
  width: 8em;
}

.hint {
  margin: var(--s-2) 0 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--muted);
}

code {
  font-size: 13px;
  background: var(--surface-2);
  padding: 2px 5px;
  border-radius: 5px;
  overflow-wrap: anywhere;
}

.note,
.checks {
  margin-top: var(--s-5);
  padding: var(--s-4);
  border-radius: var(--r-md);
  background: var(--bg);
  font-size: 14px;
  line-height: 1.6;
}

.note strong {
  font-weight: 500;
}

.checks h3 {
  margin: 0 0 var(--s-2);
}

.checks p {
  margin: var(--s-1) 0;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2) var(--s-3);
  margin-top: var(--s-5);
}

.actions button {
  min-height: 44px;
  padding: 0 var(--s-5);
}

.saved {
  margin: 0;
  font-size: 14px;
  color: var(--muted);
}

.good,
.bad {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
}

.good :global(svg),
.bad :global(svg) {
  flex: none;
  margin-top: 3px;
}

.good {
  color: var(--ok);
}

.bad {
  color: var(--danger);
}

.approval {
  margin: 0 0 var(--s-4);
  padding: 0;
  border: 0;
}

.approval label,
.toggle {
  display: flex;
  gap: var(--s-3);
  align-items: center;
  margin-top: var(--s-3);
}

.approval .small,
.card > .small {
  margin: var(--s-1) 0 0 28px;
}

.toggle {
  font-weight: 500;
}

h3 {
  font-size: var(--t-lead);
  font-weight: 500;
}

.approval + .toggle {
  margin-top: var(--s-5);
}

.about {
  padding: var(--s-5) var(--s-6);
}

.about h2 {
  font-size: var(--t-lead);
  margin-bottom: var(--s-2);
}

.about p {
  margin: var(--s-1) 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--muted);
}
</style>
