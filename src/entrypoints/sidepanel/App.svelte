<script lang="ts">
import { onMount, tick } from 'svelte';
import icon from '@/assets/icon.svg';
import { loadChat, saveChat } from '@/chat/chat-store';
import { pageTools } from '@/chat/page-tools';
import { runTurn, type ToolEvent } from '@/chat/run-turn';
import type { ChatActivity, ChatMessage } from '@/chat/types';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { currentTab, watchCurrentTab } from '@/page/current-tab';
import { PageReadError, PageReader } from '@/page/read-page';
import {
  accessFor,
  hasAllSitesAccess,
  hostOf,
  type PageAccess,
  requestSiteAccess,
  watchPermissions,
} from '@/page/site-access';
import { isPingResponse, type PingRequest, type PingResponse } from '@/shared/messages';
import {
  defaultSettings,
  PROVIDERS,
  RESOLVE_MESSAGES,
  type ResolveResult,
  resolveProvider,
  type Settings,
} from '@/shared/providers';
import { loadSettings, watchSettings } from '@/shared/settings-store';
import Icon from '@/ui/Icon.svelte';
import Inspector from './Inspector.svelte';
import SiteBar from './SiteBar.svelte';

type Status =
  | { state: 'checking' }
  | { state: 'connected'; info: PingResponse }
  | { state: 'error'; message: string };

let status = $state<Status>({ state: 'checking' });
let settings = $state<Settings>(defaultSettings());
let messages = $state<ChatMessage[]>([]);
let input = $state('');
let controller = $state<AbortController | null>(null);
let scroller = $state<HTMLElement>();
let access = $state<PageAccess>({ state: 'no-tab' });
let allSites = $state(false);
let inspecting = $state(false);
const reader = new PageReader();

const resolved: ResolveResult = $derived(resolveProvider(settings));
const busy = $derived(controller !== null);
const canSend = $derived(resolved.ok && !busy && input.trim() !== '');
const browserLabel = { chrome: 'Chrome', firefox: 'Firefox' } as const;

onMount(() => {
  void pingBackground();
  void loadSettings().then((loaded) => (settings = loaded));
  void loadChat().then((loaded) => {
    messages = loaded;
    void scrollToEnd();
  });
  void refreshAccess();
  const stopSettings = watchSettings((changed) => (settings = changed));
  const stopTab = watchCurrentTab(() => void refreshAccess());
  const stopPermissions = watchPermissions(() => void refreshAccess());
  const forget = (tabId: number) => reader.forget(tabId);
  browser.tabs.onRemoved.addListener(forget);
  return () => {
    stopSettings();
    stopTab();
    stopPermissions();
    browser.tabs.onRemoved.removeListener(forget);
  };
});

async function refreshAccess() {
  const [tab, all] = await Promise.all([currentTab(), hasAllSitesAccess()]);
  allSites = all;
  access = await accessFor(
    tab,
    import.meta.env.BROWSER === 'firefox' ? 'firefox' : 'chrome',
    browser.permissions,
  );
}

function allowSite() {
  if (access.state !== 'needs-permission') return;
  // No await before this call: Firefox only prompts during the click.
  void requestSiteAccess(access.url).then(() => refreshAccess());
}

/** Reads the current tab for the chat's read_page tool. */
async function readForTool(mode: 'elements' | 'text') {
  const tab = await currentTab();
  if (tab?.id === undefined) throw new PageReadError('unknown', 'There is no open tab.');
  const state = await accessFor(
    tab,
    import.meta.env.BROWSER === 'firefox' ? 'firefox' : 'chrome',
    browser.permissions,
  );
  access = state;
  if (state.state === 'restricted') throw new PageReadError('restricted', state.reason);
  if (state.state !== 'allowed') {
    throw new PageReadError('no-access', 'Tabnaut doesn’t have access to this site.');
  }
  if (mode === 'text') {
    const read = await reader.readText(tab.id);
    return { url: state.url, text: read.text };
  }
  const read = await reader.snapshot(tab.id);
  return { url: read.page.url, text: read.formatted.text };
}

function activityFor(event: ToolEvent, host: string): ChatActivity {
  const label = event.type === 'call' ? `Reading ${host}…` : `Read ${host}`;
  const activity: ChatActivity = { id: event.id, label, status: 'running' };
  if (event.type === 'result') {
    const output = typeof event.output === 'string' ? event.output : '';
    if (output.startsWith('<page_content')) {
      activity.status = 'done';
      activity.detail = `~${Math.ceil(output.length / 3.5).toLocaleString()} tokens`;
    } else {
      activity.status = 'error';
      activity.label = `Couldn’t read ${host}`;
    }
  } else if (event.type === 'error') {
    activity.status = 'error';
    activity.label = `Couldn’t read ${host}`;
  }
  return activity;
}

async function pingBackground() {
  try {
    const request: PingRequest = { type: 'ping' };
    const response: unknown = await browser.runtime.sendMessage(request);
    status = isPingResponse(response)
      ? { state: 'connected', info: response }
      : { state: 'error', message: 'Unexpected reply from the background script' };
  } catch (error) {
    status = { state: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

async function scrollToEnd() {
  await tick();
  scroller?.scrollTo({ top: scroller.scrollHeight });
}

function openSettings() {
  void browser.runtime.openOptionsPage();
}

function newChat() {
  controller?.abort();
  messages = [];
  void saveChat([]);
}

async function send() {
  if (!resolved.ok || busy) return;
  const text = input.trim();
  if (!text) return;
  const provider = resolved.provider;

  input = '';
  const history = [
    ...messages,
    { id: crypto.randomUUID(), role: 'user', text, status: 'done' } satisfies ChatMessage,
  ];
  const reply: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'assistant',
    text: '',
    status: 'streaming',
    model: `${PROVIDERS[provider.id].label} · ${provider.model}`,
  };
  messages = [...history, reply];
  // Update the reactive copy, not the plain object above.
  const live = messages[messages.length - 1] as ChatMessage;
  void saveChat($state.snapshot(messages));
  void scrollToEnd();

  const turn = new AbortController();
  controller = turn;
  try {
    await runTurn({
      model: await createModel(provider),
      history,
      signal: turn.signal,
      tools: pageTools({
        readElements: () => readForTool('elements'),
        readText: () => readForTool('text'),
      }),
      onText: (delta) => {
        live.text += delta;
        void scrollToEnd();
      },
      onTool: (event) => {
        const host = access.state === 'no-tab' ? 'the page' : hostOf(access.url);
        const next = activityFor(event, host);
        const list = live.activity ?? [];
        const index = list.findIndex((item) => item.id === event.id);
        if (index >= 0) list[index] = next;
        else list.push(next);
        live.activity = list;
        void scrollToEnd();
      },
    });
    live.status = 'done';
  } catch (error) {
    if (turn.signal.aborted) {
      live.status = 'stopped';
    } else {
      live.status = 'error';
      live.error = describeError(error, provider);
    }
  } finally {
    controller = null;
    void saveChat($state.snapshot(messages));
  }
}

function stop() {
  controller?.abort();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}
</script>

<div class="panel">
  <header class="bar">
    <img src={icon} alt="" width="22" height="22">
    <span class="name">Tabnaut</span>
    <button
      class="model"
      type="button"
      onclick={openSettings}
      title={resolved.ok
        ? `${PROVIDERS[resolved.provider.id].label} · ${resolved.provider.model} (change)`
        : 'Choose a model'}
      data-testid="model-chip"
    >
      {resolved.ok ? resolved.provider.model : 'No model set'}
    </button>
    <button
      class="icon"
      class:active={inspecting}
      type="button"
      aria-label="Inspect page"
      aria-pressed={inspecting}
      title="What Tabnaut sees on this page"
      onclick={() => (inspecting = !inspecting)}
    >
      <Icon name="scan" />
    </button>
    <button class="icon" type="button" aria-label="New chat" title="New chat" onclick={newChat}>
      <Icon name="new-chat" />
    </button>
    <button
      class="icon"
      type="button"
      aria-label="Settings"
      title="Settings"
      onclick={openSettings}
    >
      <Icon name="settings" />
    </button>
  </header>

  <main class="scroll" bind:this={scroller}>
    {#if inspecting}
      <Inspector {access} {reader} {allSites} onclose={() => (inspecting = false)} />
    {:else if messages.length === 0}
      <section class="welcome">
        <img class="hero" src={icon} alt="" width="64" height="64">
        <h1>Hello Tabnaut</h1>
        <p>
          Give Tabnaut a goal and it will work through your tabs for you, showing every step and
          asking before anything sensitive.
        </p>
        <p class="small">
          For now Tabnaut can read the page you're on and answer questions about it. Acting on pages
          arrives in the next phase.
        </p>
        {#if !resolved.ok}
          <div class="callout" data-testid="setup-callout">
            <p>{RESOLVE_MESSAGES[resolved.reason]}</p>
            <button class="primary" type="button" onclick={openSettings}>Open settings</button>
          </div>
        {/if}
        <p class="status" data-testid="status" data-state={status.state}>
          {#if status.state === 'checking'}
            Connecting…
          {:else if status.state === 'connected'}
            {browserLabel[status.info.browser]} · v{status.info.version}
          {:else}
            Background script unavailable: {status.message}
          {/if}
        </p>
      </section>
    {:else}
      <ol class="messages" aria-live="polite">
        {#each messages as message (message.id)}
          <li class="message {message.role}" data-status={message.status} data-testid="message">
            {#if message.role === 'assistant' && message.model}
              <span class="author">{message.model}</span>
            {/if}
            {#if message.activity?.length}
              <ul class="activity">
                {#each message.activity as item (item.id)}
                  <li data-status={item.status} data-testid="activity">
                    <Icon
                      name={item.status === 'error'
                        ? 'cross'
                        : item.status === 'done'
                          ? 'check'
                          : 'scan'}
                      size={13}
                    />
                    {item.label}{#if item.detail}
                      <span class="muted"> · {item.detail}</span>
                    {/if}
                  </li>
                {/each}
              </ul>
            {/if}
            {#if message.text}
              <div class="text">{message.text}</div>
            {:else if message.status === 'streaming'}
              <div class="text muted">Thinking…</div>
            {/if}
            {#if message.status === 'stopped'}
              <span class="tag">Stopped</span>
            {:else if message.status === 'error'}
              <p class="error" role="alert">{message.error}</p>
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
  </main>

  <footer class="composer">
    <SiteBar {access} onallow={allowSite} />
    <div class="box">
      <textarea
        rows="2"
        bind:value={input}
        onkeydown={onKeydown}
        placeholder={resolved.ok
          ? 'Ask about this page, or anything'
          : 'Set up a model in Settings first'}
        aria-label="Message to Tabnaut"
        disabled={!resolved.ok}
      ></textarea>
      {#if busy}
        <button class="send" type="button" onclick={stop} aria-label="Stop" title="Stop">
          <Icon name="stop" />
        </button>
      {:else}
        <button
          class="send primary"
          type="button"
          onclick={send}
          disabled={!canSend}
          aria-label="Send"
          title="Send (Enter)"
        >
          <Icon name="send" />
        </button>
      {/if}
    </div>
  </footer>
</div>

<style>
.panel {
  display: flex;
  flex-direction: column;
  height: 100vh;
}

.bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px 8px 14px;
  border-bottom: 1px solid var(--border);
}

.name {
  font-weight: 600;
  margin-right: auto;
}

.model {
  max-width: 50%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  padding: 3px 9px;
  border-radius: 999px;
  color: var(--muted);
}

.scroll {
  flex: 1;
  overflow-y: auto;
}

.welcome {
  min-height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 24px 20px;
  gap: 10px;
}

.hero {
  border-radius: 16px;
}

h1 {
  margin: 0;
  font-size: 21px;
}

.welcome p {
  margin: 0;
  max-width: 34ch;
  color: var(--muted);
}

.small {
  font-size: 12.5px;
}

.callout {
  margin-top: 8px;
  display: grid;
  gap: 10px;
  justify-items: center;
  padding: 14px;
  border-radius: var(--radius);
  background: var(--accent-soft);
}

.callout p {
  color: var(--text);
}

.status {
  margin-top: 12px;
  font-size: 11.5px;
}

.status[data-state="error"] {
  color: var(--danger);
}

.messages {
  list-style: none;
  margin: 0;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.message {
  max-width: 92%;
}

.message.user {
  align-self: flex-end;
  background: var(--accent-soft);
  padding: 8px 12px;
  border-radius: 14px 14px 4px 14px;
}

.message.assistant {
  align-self: flex-start;
}

.author {
  display: block;
  font-size: 11px;
  color: var(--muted);
  margin-bottom: 2px;
}

.text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.message[data-status="streaming"] .text::after {
  content: "▍";
  color: var(--accent);
  animation: blink 1s steps(2) infinite;
}

@keyframes blink {
  50% {
    opacity: 0;
  }
}

.muted {
  color: var(--muted);
}

.activity {
  list-style: none;
  margin: 0 0 4px;
  padding: 0;
  font-size: 12px;
  color: var(--muted);
}

.activity li {
  display: flex;
  align-items: center;
  gap: 5px;
}

.activity li[data-status="done"] :global(svg) {
  color: var(--ok);
}

.activity li[data-status="error"] {
  color: var(--danger);
}

.icon.active {
  color: var(--accent);
  background: var(--accent-soft);
}

.tag {
  display: inline-block;
  margin-top: 4px;
  font-size: 11px;
  color: var(--warn);
}

.error {
  margin: 4px 0 0;
  color: var(--danger);
}

.composer {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--border);
}

.box {
  display: flex;
  gap: 8px;
  align-items: flex-end;
}

textarea {
  resize: none;
  max-height: 160px;
  field-sizing: content;
}

.send {
  display: grid;
  place-items: center;
  padding: 8px;
}
</style>
