<script lang="ts">
import { onMount } from 'svelte';
import icon from '@/assets/icon.svg';
import { type CheckResult, checkText, checkTools } from '@/llm/connection-test';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { listModels } from '@/llm/list-models';
import { builtInPrice, PRICES_AS_OF } from '@/llm/pricing';
import {
  hasAllSitesAccess,
  hostOf,
  providerAccessPattern,
  removeAllSitesAccess,
  requestAllSitesAccess,
  watchPermissions,
} from '@/page/site-access';
import { debuggerApi } from '@/page/trusted-input';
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
let saveMessage = $state('');
let models = $state<string[]>([]);
let modelsMessage = $state('');
let loadingModels = $state(false);
let check = $state<CheckState>({ state: 'idle' });
// Whether Tabnaut may use every site without asking (the `<all_urls>` permission).
let allSites = $state(false);
// The price fields, as typed (empty means "no price of my own").
let priceIn = $state<number | null>(null);
let priceOut = $state<number | null>(null);
// Only builds that include the debugger permission can offer trusted input.
const canUseTrustedInput = debuggerApi() !== null;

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
  saveMessage = '';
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

async function save(event: SubmitEvent) {
  event.preventDefault();
  const settings = $state.snapshot(draft);
  settings.activeProvider = selected;
  settings.providers[selected].price = typedPrice();
  const result = resolveProvider(settings);
  const access = result.ok ? reachProvider(result.provider.baseURL) : Promise.resolve(true);
  await saveSettings(settings);
  draft = settings;
  if (result.ok && !(await access)) {
    saveMessage = `Saved, but not ready yet: ${noAccessMessage(result.provider.baseURL)}`;
    return;
  }
  saveMessage = result.ok
    ? `Saved. Tabnaut will use ${info.label} · ${result.provider.model}.`
    : `Saved, but not ready yet: ${RESOLVE_MESSAGES[result.reason]}`;
}

async function setTrustedInput(event: Event) {
  const enabled = (event.currentTarget as HTMLInputElement).checked;
  const settings = await loadSettings();
  settings.agent.trustedInput = enabled;
  await saveSettings(settings);
  draft.agent.trustedInput = enabled;
}

async function setApproval(event: Event) {
  const value = (event.currentTarget as HTMLInputElement).value === 'every' ? 'every' : 'risky';
  const settings = await loadSettings();
  settings.agent.approval = value;
  await saveSettings(settings);
  draft.agent.approval = value;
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
    <img src={icon} alt="" width="44" height="44">
    <div>
      <h1>Tabnaut settings</h1>
      <p class="muted">Choose the model Tabnaut uses. You bring your own key.</p>
    </div>
  </header>

  {#if loaded}
    <form class="card" onsubmit={save}>
      <fieldset class="providers">
        <legend>Model provider</legend>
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
              <a href={info.keyUrl} target="_blank" rel="noreferrer">Get a {info.label} API key</a>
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
              >
            </label>
            <span class="muted">per million tokens</span>
          </div>
          <p class="hint">
            {#if knownPrice}
              Leave empty to use Tabnaut's price for {config.model.trim()}: ${knownPrice.input} in,
              ${knownPrice.output}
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
      </section>

      {#if selected === 'openai-compatible'}
        <aside class="note">
          <strong>Running a local model?</strong> Your server must accept requests from the
          extension. For Ollama, start it with
          <code>OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*"</code>. In LM Studio, turn
          on CORS in the server settings. Local models need tool-calling support to work as an agent
          later.
        </aside>
      {/if}

      <div class="actions">
        <button type="submit" class="primary">Save</button>
        <button type="button" onclick={testConnection} disabled={check.state === 'running'}>
          {check.state === 'running' ? 'Testing…' : 'Test connection'}
        </button>
      </div>
      {#if saveMessage}
        <p class="saved" role="status" data-testid="save-message">{saveMessage}</p>
      {/if}

      {#if check.state !== 'idle'}
        <section class="checks" aria-live="polite" data-testid="checks">
          <h2>Connection test</h2>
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
    </form>

    <section class="card agent" data-testid="agent-settings">
      <h2>Agent</h2>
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
      <h3>Site access</h3>
      <label class="toggle">
        <input
          type="checkbox"
          role="switch"
          checked={allSites}
          aria-checked={allSites}
          onchange={setAllSites}
          data-testid="all-sites"
        >
        Allow Tabnaut on all sites
      </label>
      <p class="muted small" data-testid="all-sites-hint">
        {#if allSites}
          Tabnaut can read and use any site without asking first. It still asks before risky steps,
          still checks information passed from one site to another, and still can't use browser or
          store pages. Turn this off to go back to allowing sites one at a time.
        {:else}
          Off: Tabnaut asks the first time it needs each site. On: it never asks, which also lets it
          read any page you open it on. Risky steps still wait for your OK.
        {/if}
      </p>
      {#if canUseTrustedInput}
        <label class="toggle">
          <input type="checkbox" checked={draft.agent.trustedInput} onchange={setTrustedInput}>
          Use trusted input (Chrome)
        </label>
        <p class="muted small">
          Clicks and key presses go through Chrome's debugger, so they look exactly like your own.
          Helps on sites that ignore script events. Chrome shows a "started debugging this browser"
          bar while Tabnaut works.
        </p>
      {/if}
    </section>

    <aside class="privacy">
      <h2>Privacy</h2>
      <p>
        Your key is stored only in this browser's local extension storage. It is never synced and is
        sent only to the provider above. Tabnaut has no server and collects no analytics. The test
        above costs a few tokens.
      </p>
      <p>
        <a
          href="https://github.com/7Eshaan/Tabnaut/blob/main/PRIVACY.md"
          target="_blank"
          rel="noreferrer"
          >Privacy policy</a
        >
      </p>
    </aside>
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
  gap: var(--s-4);
  align-items: center;
  margin-bottom: var(--s-6);
}

.title img {
  border-radius: var(--r-md);
}

h1 {
  margin: 0;
  font-size: 30px;
  letter-spacing: -0.03em;
}

.title p {
  margin: var(--s-1) 0 0;
}

h2 {
  font-size: var(--t-title);
  margin: 0 0 var(--s-3);
}

.card {
  padding: var(--s-6);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.card + .card,
.card + .privacy {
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
  margin: 0 0 var(--s-6);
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
  padding: 0;
  margin: 0;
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

.checks h2 {
  font-size: var(--t-lead);
  margin-bottom: var(--s-2);
}

.checks p {
  margin: var(--s-1) 0;
}

.actions {
  display: flex;
  gap: var(--s-2);
  margin-top: var(--s-6);
}

.actions button {
  min-height: 44px;
  padding: 0 var(--s-5);
}

.saved {
  margin: var(--s-3) 0 0;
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
.agent > .small {
  margin: var(--s-1) 0 0 28px;
}

.toggle {
  font-weight: 500;
}

h3 {
  margin: var(--s-6) 0 0;
  font-size: var(--t-lead);
  font-weight: 500;
}

.agent > h3 + .toggle {
  margin-top: var(--s-3);
}

.toggle + .small + .toggle {
  margin-top: var(--s-5);
}

.privacy {
  padding: var(--s-5) var(--s-6);
}

.privacy h2 {
  font-size: var(--t-lead);
  margin-bottom: var(--s-2);
}

.privacy p {
  margin: var(--s-1) 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--muted);
}
</style>
