<script lang="ts">
import { onMount, tick } from 'svelte';
import { BrowserHost } from '@/agent/browser-host';
import {
  type AgentCheckpoint,
  clearCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
} from '@/agent/checkpoint';
import { RunControl, type RunState } from '@/agent/control';
import { describeStep } from '@/agent/describe';
import { MAX_STEPS, runAgent, type StepEvent } from '@/agent/loop';
import icon from '@/assets/icon.svg';
import { loadChat, saveChat } from '@/chat/chat-store';
import type { ChatActivity, ChatMessage } from '@/chat/types';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { addUsage, formatUsage, NO_USAGE, pricingFor } from '@/llm/pricing';
import { PageActor } from '@/page/act-page';
import { currentTab, watchCurrentTab } from '@/page/current-tab';
import { PageReader } from '@/page/read-page';
import {
  accessFor,
  hasAllSitesAccess,
  type PageAccess,
  requestSiteAccess,
  watchPermissions,
} from '@/page/site-access';
import { SiteTools } from '@/page/site-tools';
import { DebuggerInput, debuggerApi } from '@/page/trusted-input';
import type { ConfirmRequest } from '@/safety/policy';
import { Provenance } from '@/safety/provenance';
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
import { WorkflowRecorder } from '@/workflows/record';
import { runWorkflow } from '@/workflows/replay';
import { deleteWorkflow, loadWorkflows, saveWorkflow, watchWorkflows } from '@/workflows/store';
import type { Workflow } from '@/workflows/types';
import Inspector from './Inspector.svelte';
import ResultTable from './ResultTable.svelte';
import RunBar, { type AgentPrompt } from './RunBar.svelte';
import SaveWorkflow from './SaveWorkflow.svelte';
import SiteBar from './SiteBar.svelte';
import Workflows from './Workflows.svelte';

type Status =
  | { state: 'checking' }
  | { state: 'connected'; info: PingResponse }
  | { state: 'error'; message: string };

/** A prompt plus how to answer it. */
type PendingPrompt =
  | { kind: 'access'; host: string; url: string; resolve: (granted: boolean) => void }
  | { kind: 'question'; question: string; resolve: (answer: string) => void; activity: string }
  | {
      kind: 'confirm';
      request: ConfirmRequest;
      resolve: (allowed: boolean) => void;
      activity: string;
    };

const browserName = import.meta.env.BROWSER === 'firefox' ? 'firefox' : 'chrome';

let status = $state<Status>({ state: 'checking' });
let settings = $state<Settings>(defaultSettings());
let messages = $state<ChatMessage[]>([]);
let input = $state('');
let scroller = $state<HTMLElement>();
let access = $state<PageAccess>({ state: 'no-tab' });
let allSites = $state(false);
let inspecting = $state(false);
let showWorkflows = $state(false);
let workflows = $state<Workflow[]>([]);
/** The reply whose "Save as workflow" form is open. */
let saving = $state<string | null>(null);
let control = $state<RunControl | null>(null);
let runState = $state<RunState>('running');
let runStatus = $state('');
let runUsage = $state('');
let pending = $state<PendingPrompt | null>(null);
let interrupted = $state<AgentCheckpoint | null>(null);
let composer = $state<HTMLTextAreaElement>();
/** Read out by screen readers when it changes (a reply finished, a task ended). */
let announcement = $state('');

const reader = new PageReader();
const debuggerAccess = debuggerApi();
const trustedInput = debuggerAccess ? new DebuggerInput(debuggerAccess) : null;
const actor = new PageActor(reader, () => (settings.agent.trustedInput ? trustedInput : null));
const siteTools = new SiteTools(reader);

const resolved: ResolveResult = $derived(resolveProvider(settings));
const busy = $derived(control !== null);
const answering = $derived(pending?.kind === 'question');
const canSend = $derived(input.trim() !== '' && (answering || (resolved.ok && !busy)));
const prompt: AgentPrompt | null = $derived(
  pending === null
    ? null
    : pending.kind === 'access'
      ? { kind: 'access', host: pending.host, url: pending.url }
      : pending.kind === 'confirm'
        ? { kind: 'confirm', request: pending.request }
        : { kind: 'question', question: pending.question },
);
const browserLabel = { chrome: 'Chrome', firefox: 'Firefox' } as const;

onMount(() => {
  void pingBackground();
  void loadSettings().then((loaded) => (settings = loaded));
  void loadChat().then((loaded) => {
    messages = loaded;
    void scrollToEnd();
  });
  void loadCheckpoint().then((checkpoint) => {
    if (!control) interrupted = checkpoint;
  });
  void refreshAccess();
  void loadWorkflows().then((loaded) => (workflows = loaded));
  const stopWorkflows = watchWorkflows((changed) => (workflows = changed));
  const stopSettings = watchSettings((changed) => (settings = changed));
  const stopTab = watchCurrentTab(() => void refreshAccess());
  const stopPermissions = watchPermissions(() => void refreshAccess());
  const forget = (tabId: number) => reader.forget(tabId);
  browser.tabs.onRemoved.addListener(forget);
  return () => {
    stopWorkflows();
    stopSettings();
    stopTab();
    stopPermissions();
    browser.tabs.onRemoved.removeListener(forget);
  };
});

async function refreshAccess() {
  const [tab, all] = await Promise.all([currentTab(), hasAllSitesAccess()]);
  allSites = all;
  access = await accessFor(tab, browserName, browser.permissions);
}

function allowSite() {
  if (access.state !== 'needs-permission') return;
  // No await before this call: Firefox only prompts during the click.
  void requestSiteAccess(access.url).then(() => refreshAccess());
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
  control?.stop();
  messages = [];
  interrupted = null;
  void saveChat([]);
  void clearCheckpoint();
}

/** The first paragraph of a tool result: what happened, without the page. */
function outcomeOf(output: string): string {
  const first = output.split('\n\n')[0] ?? '';
  if (first.startsWith('<page_content')) {
    // Name the site that was read, so the log shows where the content came from.
    const url = /^<page_content url="([^"]*)"/.exec(first)?.[1] ?? '';
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      // No usable URL; show the size alone.
    }
    const size = `~${Math.ceil(output.length / 3.5).toLocaleString()} tokens`;
    return host ? `${host} · ${size}` : size;
  }
  return first.length > 160 ? `${first.slice(0, 159)}…` : first;
}

function updateActivity(live: ChatMessage, event: StepEvent, host: BrowserHost) {
  const list = live.activity ?? [];
  const index = list.findIndex((item) => item.id === event.id);
  const previous = index >= 0 ? list[index] : undefined;
  let item: ChatActivity;
  if (event.type === 'call') {
    const label = describeStep(event.tool, event.input, (id) => host.lineFor(id));
    item = {
      id: event.id,
      kind: event.tool === 'note' ? 'finding' : 'step',
      label,
      status: 'running',
    };
    if (event.tool !== 'done' && event.tool !== 'ask_user') {
      const steps = list.filter((entry) => entry.kind === 'step').length + 1;
      runStatus = `Step ${steps} · ${label}`;
    }
  } else if (event.type === 'result') {
    item = {
      id: event.id,
      kind: previous?.kind ?? 'step',
      label: previous?.label ?? event.tool,
      status: event.ok ? 'done' : 'error',
      detail: event.tool === 'done' ? undefined : outcomeOf(event.output),
    };
    if (event.tool === 'ask_user') item = { ...item, ...(previous ?? {}), status: 'done' };
  } else {
    item = {
      id: event.id,
      label: previous?.label ?? event.tool,
      status: 'error',
      detail: event.error instanceof Error ? event.error.message : String(event.error),
    };
  }
  if (event.tool === 'done') return;
  if (index >= 0) list[index] = item;
  else list.push(item);
  live.activity = list;
  void scrollToEnd();
}

function addActivity(live: ChatMessage, item: ChatActivity) {
  live.activity = [...(live.activity ?? []), item];
  void scrollToEnd();
}

interface StartOptions {
  history: ChatMessage[];
  task: string;
  tabId: number;
  /** The tab's address when the task was sent (where a saved workflow starts). */
  startUrl?: string;
  resume?: { messages: AgentCheckpoint['messages']; steps: number; tabs?: AgentCheckpoint['tabs'] };
  /** Run this saved workflow instead of asking the model from the start. */
  workflow?: Workflow;
}

async function startRun({ history, task, tabId, startUrl = '', resume, workflow }: StartOptions) {
  if (!resolved.ok || control) return;
  const provider = resolved.provider;
  const modelLabel = `${PROVIDERS[provider.id].label} · ${provider.model}`;
  const reply: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'assistant',
    text: '',
    status: 'streaming',
    model: workflow ? 'Saved workflow' : modelLabel,
    activity: [],
  };
  // The cost meter: the user's price for this model, a built-in one, or free for local servers.
  const pricing = pricingFor(provider, settings.providers[provider.id].price);
  const local = pricing.kind === 'local';
  reply.usage = { ...NO_USAGE, ...(local ? { local } : {}) };
  messages = [...messages, reply];
  // Update the reactive copy, not the plain object above.
  const live = messages[messages.length - 1] as ChatMessage;
  void saveChat($state.snapshot(messages));
  void scrollToEnd();

  const run = new RunControl();
  control = run;
  runState = 'running';
  runStatus = '';
  runUsage = '';
  interrupted = null;

  // Where text came from: the user's own messages may go anywhere.
  const provenance = new Provenance();
  for (const message of history) if (message.role === 'user') provenance.addUser(message.text);

  // A new task's steps are recorded, so it can be saved as a workflow if it goes well.
  const recorder = resume || workflow ? null : new WorkflowRecorder();

  const host = new BrowserHost({
    tabId,
    ...(resume?.tabs ? { tabs: resume.tabs } : {}),
    browserName,
    reader,
    actor,
    siteTools,
    control: run,
    requestAccess: ({ host: siteHost, url }) => {
      addActivity(live, {
        id: crypto.randomUUID(),
        kind: 'note',
        label: `Waiting for access to ${siteHost}`,
        status: 'running',
      });
      return new Promise<boolean>((resolve) => {
        pending = {
          kind: 'access',
          host: siteHost,
          url,
          resolve: (granted) => {
            const list = live.activity ?? [];
            const last = list[list.length - 1];
            if (last) {
              last.status = granted ? 'done' : 'error';
              last.label = granted ? `Allowed on ${siteHost}` : `Not allowed on ${siteHost}`;
            }
            resolve(granted);
          },
        };
      });
    },
    approval: () => settings.agent.approval,
    provenance,
    confirm: (request) => {
      const activity = crypto.randomUUID();
      addActivity(live, {
        id: activity,
        kind: 'note',
        label: `Asked you: ${request.step}`,
        status: 'running',
      });
      return new Promise<boolean>((resolve) => {
        pending = { kind: 'confirm', request, resolve, activity };
      });
    },
    askUser: (question) => {
      const activity = crypto.randomUUID();
      addActivity(live, { id: activity, kind: 'question', label: question, status: 'running' });
      return new Promise<string>((resolve) => {
        pending = { kind: 'question', question, resolve, activity };
      });
    },
  });
  const stopWatching = run.onChange((state) => {
    runState = state;
    if (state !== 'stopped') void host.setPaused(state !== 'running');
  });

  const onStep = (event: StepEvent) => {
    updateActivity(live, event, host);
    if (!recorder) return;
    if (event.type === 'call') {
      const label = describeStep(event.tool, event.input, (id) => host.lineFor(id));
      recorder.call(event.id, event.tool, event.input, label, (id) => host.targetOf(id));
    } else {
      recorder.result(event.id, event.type === 'result' && event.ok);
    }
  };

  const agent = async (taskNote?: string) => {
    live.model = modelLabel;
    return runAgent({
      model: await createModel(provider),
      history,
      host,
      control: run,
      ...(resume ? { resume: { messages: resume.messages, steps: resume.steps } } : {}),
      ...(taskNote ? { taskNote } : {}),
      events: {
        onText: (delta) => {
          live.text += delta;
          void scrollToEnd();
        },
        onNarration: (text) => {
          if (live.text.endsWith(text)) live.text = live.text.slice(0, -text.length).trimEnd();
          addActivity(live, {
            id: crypto.randomUUID(),
            kind: 'note',
            label: text.trim(),
            status: 'done',
          });
        },
        onStep,
        onCheckpoint: (saved, steps) =>
          saveCheckpoint({
            tabId,
            tabs: host.tabs,
            task,
            messages: saved,
            steps,
            savedAt: Date.now(),
          }),
        onUsage: (usage) => {
          const total = addUsage(live.usage ?? NO_USAGE, usage, pricing);
          live.usage = { ...total, ...(local ? { local } : {}) };
          runUsage = formatUsage(total, local);
        },
      },
    });
  };

  try {
    const outcome = workflow
      ? await runWorkflow({ workflow, host, control: run, onStep, runModel: agent })
      : await agent();
    live.text = outcome.text;
    if (outcome.table) live.table = outcome.table;
    live.status = 'done';
    if (outcome.status === 'step-limit' || outcome.status === 'stuck')
      live.outcome = outcome.status;
    else if (outcome.success === false) live.outcome = 'failed';
    if (recorder && !live.outcome) {
      const answered = outcome.status === 'answered' || Boolean(outcome.table);
      const draft = recorder.draft(task, startUrl, answered);
      if (draft) live.draft = draft;
    }
  } catch (error) {
    if (run.signal.aborted) {
      live.status = 'stopped';
    } else {
      live.status = 'error';
      live.error = describeError(error, provider);
    }
  } finally {
    stopWatching();
    control = null;
    pending = null;
    runStatus = '';
    runUsage = '';
    announcement = replyAnnouncement(live);
    // The composer was disabled during the run, so focus fell to the page: bring it back.
    void tick().then(() => {
      if (!document.activeElement || document.activeElement === document.body) composer?.focus();
    });
    await clearCheckpoint();
    await host.end();
    for (const tab of host.tabs.tabs) await trustedInput?.release(tab.id);
    void saveChat($state.snapshot(messages));
  }
}

async function send() {
  const text = input.trim();
  if (!text) return;
  if (pending?.kind === 'question') {
    const question = pending;
    pending = null;
    input = '';
    const live = messages[messages.length - 1];
    const item = live?.activity?.find((entry) => entry.id === question.activity);
    if (item) {
      item.status = 'done';
      item.detail = `You: ${text}`;
    }
    question.resolve(text);
    return;
  }
  if (!resolved.ok || busy) return;

  input = '';
  const tab = await currentTab();
  const history = [
    ...messages,
    { id: crypto.randomUUID(), role: 'user', text, status: 'done' } satisfies ChatMessage,
  ];
  messages = history;
  await startRun({ history, task: text, tabId: tab?.id ?? -1, startUrl: tab?.url ?? '' });
}

/** Runs a saved workflow in the current tab, as a new request in the chat. */
async function runSaved(workflow: Workflow) {
  if (!resolved.ok || busy) return;
  showWorkflows = false;
  const tab = await currentTab();
  const history = [
    ...messages,
    {
      id: crypto.randomUUID(),
      role: 'user',
      text: workflow.prompt,
      status: 'done',
      workflow: workflow.name,
    } satisfies ChatMessage,
  ];
  messages = history;
  await startRun({ history, task: workflow.prompt, tabId: tab?.id ?? -1, workflow });
}

async function saveDraft(message: ChatMessage, name: string) {
  const draft = message.draft;
  if (!draft) return;
  await saveWorkflow({
    version: 1,
    id: crypto.randomUUID(),
    name,
    ...$state.snapshot(draft),
    createdAt: Date.now(),
  });
  message.savedAs = name;
  saving = null;
  announcement = `Saved the workflow ${name}.`;
  void saveChat($state.snapshot(messages));
}

function toggleWorkflows() {
  showWorkflows = !showWorkflows;
  if (showWorkflows) inspecting = false;
}

function resumeInterrupted() {
  const checkpoint = interrupted;
  if (!checkpoint) return;
  void startRun({
    history: messages,
    task: checkpoint.task,
    tabId: checkpoint.tabId,
    resume: {
      messages: checkpoint.messages,
      steps: checkpoint.steps,
      ...(checkpoint.tabs ? { tabs: checkpoint.tabs } : {}),
    },
  });
}

function discardInterrupted() {
  interrupted = null;
  void clearCheckpoint();
}

function allowForTask() {
  if (pending?.kind !== 'access') return;
  const request = pending;
  // No await before this call: Firefox only prompts during the click.
  void requestSiteAccess(request.url).then((granted) => {
    pending = null;
    request.resolve(granted);
    void refreshAccess();
  });
}

function denyForTask() {
  if (pending?.kind !== 'access') return;
  const request = pending;
  pending = null;
  request.resolve(false);
}

function answerConfirm(allowed: boolean) {
  if (pending?.kind !== 'confirm') return;
  const request = pending;
  pending = null;
  const live = messages[messages.length - 1];
  const item = live?.activity?.find((entry) => entry.id === request.activity);
  if (item) {
    item.status = allowed ? 'done' : 'error';
    item.label = `${allowed ? 'You allowed' : 'You didn’t allow'}: ${request.request.step}`;
  }
  request.resolve(allowed);
}

function stop() {
  control?.stop();
}

/** What a screen reader hears when a run ends: the reply's start, or what went wrong. */
function replyAnnouncement(message: ChatMessage): string {
  if (message.status === 'error') return `Tabnaut stopped with an error: ${message.error ?? ''}`;
  if (message.status === 'stopped') return 'Tabnaut stopped.';
  const text = message.text.length > 300 ? `${message.text.slice(0, 300)}…` : message.text;
  return `Tabnaut replied: ${text}`;
}

// A question waits for an answer in the composer, so put the cursor there.
$effect(() => {
  if (answering) void tick().then(() => composer?.focus());
});

/** Escape declines what the task is waiting on, or stops the task. */
function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || inspecting) return;
  if (pending?.kind === 'confirm') answerConfirm(false);
  else if (pending?.kind === 'access') denyForTask();
  else if (busy) stop();
  else return;
  event.preventDefault();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void send();
  }
}

/** The status an activity's icon shows, in words for screen readers. */
function activityWord(item: ChatActivity): string {
  if (item.kind === 'question') return 'Question';
  if (item.kind === 'finding') return 'Note';
  return item.status === 'error' ? 'Failed' : item.status === 'done' ? 'Done' : 'In progress';
}

const OUTCOME_TAGS = {
  failed: 'Not completed',
  'step-limit': `Stopped at ${MAX_STEPS} steps`,
  stuck: 'Stopped: going in circles',
} as const;
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="panel">
  <p class="visually-hidden" role="status" data-testid="announcement">{announcement}</p>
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
      onclick={() => {
        inspecting = !inspecting;
        if (inspecting) showWorkflows = false;
      }}
    >
      <Icon name="scan" />
    </button>
    <button
      class="icon"
      class:active={showWorkflows}
      type="button"
      aria-label="Saved workflows"
      aria-pressed={showWorkflows}
      title="Saved workflows"
      onclick={toggleWorkflows}
    >
      <Icon name="workflow" />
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
    {:else if showWorkflows}
      <Workflows
        {workflows}
        canRun={resolved.ok && !busy}
        why={!resolved.ok
          ? 'Set up a model in Settings first.'
          : busy
            ? 'Tabnaut is busy with a task.'
            : ''}
        onrun={(workflow) => void runSaved(workflow)}
        ondelete={(id) => void deleteWorkflow(id)}
        onclose={() => (showWorkflows = false)}
      />
    {:else if messages.length === 0}
      <section class="welcome">
        <img class="hero" src={icon} alt="" width="64" height="64">
        <h1>Hello Tabnaut</h1>
        <p>
          Give Tabnaut a task on the page you're on, like filling in a form or finding something,
          and watch it work step by step. You can pause, take over or stop it at any time.
        </p>
        <p class="small">
          It only works on sites you allow, and asks before anything hard to undo.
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
      <ol class="messages" aria-label="Conversation">
        {#each messages as message, index (message.id)}
          <li
            class="message {message.role}"
            data-status={message.status}
            data-testid="message"
            aria-busy={message.status === 'streaming'}
          >
            <span class="visually-hidden">{message.role === 'user' ? 'You:' : 'Tabnaut:'}</span>
            {#if message.role === 'assistant' && message.model}
              <span class="author">{message.model}</span>
            {/if}
            {#if message.workflow}
              <span class="author" data-testid="workflow-tag"
                >Saved workflow: {message.workflow}</span
              >
            {/if}
            {#if message.activity?.length}
              <ul class="activity">
                {#each message.activity as item (item.id)}
                  <li
                    data-status={item.status}
                    data-kind={item.kind ?? 'step'}
                    data-testid="activity"
                  >
                    <Icon
                      name={item.kind === 'question'
                        ? 'question'
                        : item.kind === 'finding'
                          ? 'note'
                          : item.status === 'error'
                            ? 'cross'
                            : item.status === 'done'
                              ? 'check'
                              : 'click'}
                      size={13}
                    />
                    <span class="label">
                      <span class="visually-hidden">{activityWord(item)}:</span>
                      {item.label}{#if item.detail}
                        <span class="muted">{' · '}{item.detail}</span>
                      {/if}
                    </span>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if message.text}
              <div class="text">{message.text}</div>
            {:else if message.status === 'streaming'}
              <div class="text muted">Thinking…</div>
            {/if}
            {#if message.table}
              <ResultTable table={message.table} task={messages[index - 1]?.text ?? ''} />
            {/if}
            {#if message.usage &&
              message.status !== 'streaming' &&
              (message.usage.input || message.usage.output)}
              <span class="usage" data-testid="usage">
                {formatUsage(message.usage, message.usage.local)}
              </span>
            {/if}
            {#if message.outcome}
              <span class="tag" data-testid="outcome">{OUTCOME_TAGS[message.outcome]}</span>
            {/if}
            {#if message.draft && message.status === 'done' && !message.outcome}
              {#if message.savedAs}
                <span class="saved" data-testid="saved-as"
                  >Saved as workflow “{message.savedAs}”</span
                >
              {:else if saving === message.id}
                <SaveWorkflow
                  draft={message.draft}
                  onsave={(name) => void saveDraft(message, name)}
                  oncancel={() => (saving = null)}
                />
              {:else}
                <button class="save-link" type="button" onclick={() => (saving = message.id)}>
                  <Icon name="workflow" size={13} /> Save as workflow
                </button>
              {/if}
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
    {#if control}
      <RunBar
        state={runState}
        status={runStatus}
        {prompt}
        onpause={() => control?.pause()}
        onresume={() => control?.resume()}
        ontakeover={() => control?.takeOver()}
        usage={runUsage}
        onstop={stop}
        onallow={allowForTask}
        ondeny={denyForTask}
        onconfirm={answerConfirm}
      />
    {:else if interrupted}
      <div class="interrupted" data-testid="interrupted">
        <p>
          A task was interrupted after {interrupted.steps} step{interrupted.steps === 1 ? '' : 's'}:
          <em>{interrupted.task}</em>
        </p>
        <div class="actions">
          <button type="button" class="primary" onclick={resumeInterrupted} disabled={!resolved.ok}>
            Resume
          </button>
          <button type="button" onclick={discardInterrupted}>Discard</button>
        </div>
      </div>
    {/if}
    <SiteBar {access} onallow={allowSite} />
    <div class="box">
      <textarea
        bind:this={composer}
        rows="2"
        bind:value={input}
        onkeydown={onKeydown}
        placeholder={answering
          ? 'Answer Tabnaut'
          : !resolved.ok
            ? 'Set up a model in Settings first'
            : busy
              ? 'Tabnaut is working…'
              : 'Ask about this page, or give Tabnaut a task'}
        aria-label="Message to Tabnaut"
        disabled={!resolved.ok || (busy && !answering)}
      ></textarea>
      {#if busy && !answering}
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
  align-items: flex-start;
  gap: 5px;
  padding: 1px 0;
}

.activity li :global(svg) {
  flex: none;
  margin-top: 2px;
}

.activity li[data-kind="note"] {
  font-style: italic;
}

.activity li[data-kind="question"] {
  color: var(--text);
}

.activity .label {
  overflow-wrap: anywhere;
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

.usage {
  display: block;
  margin-top: 4px;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.activity li[data-kind="finding"] {
  color: var(--text);
}

.save-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
  padding: 2px 8px;
  font-size: 12px;
}

.saved {
  display: block;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--ok);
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

.interrupted {
  padding: 10px 12px;
  margin-bottom: 8px;
  border-radius: var(--radius);
  background: var(--accent-soft);
  font-size: 13px;
}

.interrupted p {
  margin: 0 0 8px;
}

.interrupted .actions {
  display: flex;
  gap: 8px;
}

.interrupted button {
  font-size: 12.5px;
  padding: 4px 12px;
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
