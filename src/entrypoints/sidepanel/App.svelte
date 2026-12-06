<script lang="ts">
import { onMount, tick } from 'svelte';
import { BrowserHost } from '@/agent/browser-host';
import {
  type AgentCheckpoint,
  type CheckpointEnd,
  clearCheckpoint,
  loadCheckpoint,
  markCheckpoint,
  saveCheckpoint,
} from '@/agent/checkpoint';
import { RunControl, type RunState } from '@/agent/control';
import { describeStep } from '@/agent/describe';
import { type AgentOutcome, MAX_STEPS, runAgent, type StepEvent } from '@/agent/loop';
import { planNote, planTask, planTools } from '@/agent/plan';
import { CONTINUE_NOTE, RESUME_NOTE, RETRY_NOTE } from '@/agent/prompt';
import icon from '@/assets/icon.svg';
import { loadChat, saveChat } from '@/chat/chat-store';
import { markdownText } from '@/chat/markdown';
import type { ChatActivity, ChatMessage } from '@/chat/types';
import { JournalRecorder } from '@/journal/recorder';
import { clearJournal, loadIndex, watchJournal } from '@/journal/store';
import type { JournalSummary } from '@/journal/types';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { addUsage, formatUsage, NO_USAGE, pricingFor } from '@/llm/pricing';
import { PageActor } from '@/page/act-page';
import { currentTab, panelWindowId, watchCurrentTab } from '@/page/current-tab';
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
import { type SiteSet, siteOf, sitesNote, unique, workflowSites } from '@/safety/task-sites';
import { isPingResponse, type PingRequest, type PingResponse } from '@/shared/messages';
import {
  defaultSettings,
  PROVIDERS,
  RESOLVE_MESSAGES,
  type ResolveResult,
  resolveProvider,
  type Settings,
} from '@/shared/providers';
import { loadSettings, saveSettings, watchSettings } from '@/shared/settings-store';
import { clock } from '@/ui/clock';
import Icon, { type IconName } from '@/ui/Icon.svelte';
import { type FillInValues, withAsks, withValues } from '@/workflows/fill-in';
import { WorkflowRecorder } from '@/workflows/record';
import { runWorkflow } from '@/workflows/replay';
import { deleteWorkflow, loadWorkflows, saveWorkflow, watchWorkflows } from '@/workflows/store';
import type { Workflow } from '@/workflows/types';
import Inspector from './Inspector.svelte';
import Journal from './Journal.svelte';
import Markdown from './Markdown.svelte';
import PlanCard from './PlanCard.svelte';
import ResultTable from './ResultTable.svelte';
import RunBar, { type AgentPrompt } from './RunBar.svelte';
import SaveWorkflow from './SaveWorkflow.svelte';
import SiteBar from './SiteBar.svelte';
import TaskSites from './TaskSites.svelte';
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
let showJournal = $state(false);
/** The journal's list of runs, newest first. */
let journalRuns = $state<JournalSummary[]>([]);
/** The run being recorded in this panel, while a task runs. */
let activeJournal = $state<string | null>(null);
/** Keeps the running task's journal record (ADR 0028). */
let journal: JournalRecorder | null = null;
let workflows = $state<Workflow[]>([]);
/** The reply whose "Save as workflow" form is open. */
let saving = $state<string | null>(null);
let control = $state<RunControl | null>(null);
let runState = $state<RunState>('running');
let runStatus = $state('');
/** When the running task started, for the elapsed time. */
let runStartedAt = $state(0);
/** When the running task last showed something (a step, a note, text). */
let lastEventAt = $state(0);
/** Ticks every second while a task runs, for "still waiting" and the elapsed time. */
let now = $state(Date.now());
let runUsage = $state('');
let pending = $state<PendingPrompt | null>(null);
/** Sites the user added for tasks in this chat, besides the one each starts on (ADR 0027). */
let extraSites = $state<string[]>([]);
/** The user chose to let tasks use any site they allow. */
let anySite = $state(false);
/** The sites the running task may use (the user can add some while it runs). */
let runSites = $state<SiteSet | null>(null);
let interrupted = $state<AgentCheckpoint | null>(null);
/** A plan waiting for the user: approve it (as edited) or turn it down. */
let planReview = $state<{ resolve: (steps: string[] | null) => void } | null>(null);
let composer = $state<HTMLTextAreaElement>();
/** Read out by screen readers when it changes (a reply finished, a task ended). */
let announcement = $state('');
/** The window this panel belongs to: each window keeps its own chat and task. */
let windowId: number | null = null;
/** Set while a request is being sent, so pressing Enter twice sends it once. */
let starting = false;
/**
 * Settles once the panel knows its window and has loaded that window's chat
 * and saved task. Nothing is added to the chat before then, or the load would
 * replace it.
 */
let loaded: Promise<void> = Promise.resolve();

const reader = new PageReader();
const debuggerAccess = debuggerApi();
const trustedInput = debuggerAccess ? new DebuggerInput(debuggerAccess) : null;
const actor = new PageActor(reader, () => (settings.agent.trustedInput ? trustedInput : null));
const siteTools = new SiteTools(reader);

const resolved: ResolveResult = $derived(resolveProvider(settings));
/** The site of the current tab, where the next task starts. */
const startSite = $derived(
  access.state === 'allowed' || access.state === 'needs-permission' ? siteOf(access.url) : null,
);
const nextSites: SiteSet = $derived(anySite ? 'any' : unique([startSite, ...extraSites]));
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
/** Saved workflows that start on the current tab's site, offered on the welcome screen. */
/** The site the panel's tab is on, when it's a web page Tabnaut could work on. */
const siteHost = $derived(
  access.state === 'allowed' || access.state === 'needs-permission' ? access.host : '',
);
const siteWorkflows = $derived(
  siteHost ? workflows.filter((workflow) => hostOf(workflow.startUrl) === siteHost) : [],
);

/** Whether the panel is out of sight (its window minimised or covered). */
let hidden = $state(typeof document !== 'undefined' && document.hidden);
/** Tabs showing the "waiting for you" badge. */
let badged: number[] = [];

// A decision waiting while the panel is out of sight puts "!" on the toolbar
// button, so the task doesn't look stuck.
$effect(() => {
  void showWaitingBadge(pending !== null && hidden);
});

async function showWaitingBadge(on: boolean) {
  const action = browser.action;
  if (!action?.setBadgeText) return;
  if (!on) {
    const tabs = badged;
    badged = [];
    for (const tabId of tabs) await action.setBadgeText({ tabId, text: '' }).catch(() => {});
    return;
  }
  // The tab the user would look at, and the one the task is on.
  const [active] =
    windowId === null ? [] : await browser.tabs.query({ active: true, windowId }).catch(() => []);
  const tabs = [active?.id, access.state === 'no-tab' ? undefined : access.tabId];
  for (const tabId of new Set(tabs)) {
    if (tabId === undefined || badged.includes(tabId)) continue;
    badged = [...badged, tabId];
    await action.setBadgeBackgroundColor({ tabId, color: '#b3263e' }).catch(() => {});
    await action.setBadgeText({ tabId, text: '!' }).catch(() => {});
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

onMount(() => {
  void pingBackground();
  void loadSettings().then((loaded) => (settings = loaded));
  loaded = panelWindowId()
    .then(async (id) => {
      const [chat, checkpoint] = await Promise.all([loadChat(id), loadCheckpoint(id)]);
      windowId = id;
      messages = chat;
      void scrollToEnd();
      if (!control) interrupted = checkpoint;
    })
    .catch(() => undefined);
  void refreshAccess();
  void loadWorkflows().then((loaded) => (workflows = loaded));
  const stopWorkflows = watchWorkflows((changed) => (workflows = changed));
  void loadIndex().then((loaded) => (journalRuns = loaded));
  const stopJournal = watchJournal((changed) => (journalRuns = changed));
  const stopSettings = watchSettings((changed) => (settings = changed));
  const stopTab = watchCurrentTab(() => void refreshAccess());
  const stopPermissions = watchPermissions(() => void refreshAccess());
  const forget = (tabId: number) => {
    reader.forget(tabId);
    siteTools.forget(tabId);
  };
  browser.tabs.onRemoved.addListener(forget);
  const ticker = setInterval(() => {
    if (control) now = Date.now();
  }, 1000);
  const onVisibility = () => {
    hidden = document.hidden;
  };
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    clearInterval(ticker);
    document.removeEventListener('visibilitychange', onVisibility);
    stopWorkflows();
    stopJournal();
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

/** Saves the conversation for this window. */
function persistChat() {
  if (windowId !== null) void saveChat(windowId, $state.snapshot(messages));
}

async function newChat() {
  // Starting over would lose a running task: the button is disabled until it stops.
  if (busy) return;
  await loaded;
  messages = [];
  interrupted = null;
  extraSites = [];
  anySite = false;
  persistChat();
  if (windowId !== null) void clearCheckpoint(windowId);
}

/** An assistant message saying why a request couldn't start. */
function cannotStart(error: string): ChatMessage {
  return { id: crypto.randomUUID(), role: 'assistant', text: '', status: 'error', error };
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
      tool: event.tool,
      label,
      status: 'running',
      ...(event.tool === 'note' ? { note: String(event.input.text ?? '') } : {}),
    };
    if (!['done', 'ask_user', 'propose_plan', 'plan_progress'].includes(event.tool)) {
      const steps = list.filter((entry) => entry.kind === 'step').length + 1;
      runStatus = `Step ${steps} · ${label}`;
    }
  } else if (event.type === 'result') {
    item = {
      id: event.id,
      kind: previous?.kind ?? 'step',
      tool: event.tool,
      label: previous?.label ?? event.tool,
      status: event.ok ? 'done' : 'error',
      detail: event.tool === 'done' ? undefined : outcomeOf(event.output),
      ...(previous?.note ? { note: previous.note } : {}),
    };
    if (event.tool === 'ask_user') item = { ...item, ...(previous ?? {}), status: 'done' };
  } else {
    item = {
      id: event.id,
      tool: event.tool,
      label: previous?.label ?? event.tool,
      status: 'error',
      detail: event.error instanceof Error ? event.error.message : String(event.error),
    };
  }
  // The plan card shows these.
  if (event.tool === 'done' || event.tool === 'propose_plan' || event.tool === 'plan_progress')
    return;
  if (index >= 0) list[index] = item;
  else list.push(item);
  live.activity = list;
  journal?.saw(item.id);
  lastEventAt = Date.now();
  void scrollToEnd();
}

function addActivity(live: ChatMessage, item: ChatActivity) {
  live.activity = [...(live.activity ?? []), item];
  journal?.saw(item.id);
  lastEventAt = Date.now();
  void scrollToEnd();
}

interface StartOptions {
  history: ChatMessage[];
  task: string;
  tabId: number;
  /** The tab's address when the task was sent (where a saved workflow starts). */
  startUrl?: string;
  /** The sites the task may use; a resumed task keeps its own. */
  sites?: SiteSet;
  resume?: Pick<
    AgentCheckpoint,
    'messages' | 'steps' | 'tabs' | 'plan' | 'planProgress' | 'provenance' | 'sites'
  > & {
    /** Tabnaut's note on why it stopped, or the user's own message to continue with. */
    next: { note: string } | { user: string };
  };
  /** Run this saved workflow instead of asking the model from the start. */
  workflow?: Workflow;
  /** The values the user filled in for the workflow (already in its steps). */
  values?: FillInValues;
}

/**
 * Runs a task, one at a time per window: a second panel in the same window
 * can't start another that would share its saved state.
 */
async function startRun(options: StartOptions) {
  if (!resolved.ok || control) return;
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks || windowId === null) return runTask(options);
  const ran = await locks.request(
    `tabnaut-task:${windowId}`,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) return false;
      await runTask(options);
      return true;
    },
  );
  if (!ran) {
    messages = [
      ...messages,
      cannotStart(
        'Tabnaut is already working on a task in this window, in another panel. Wait for it to finish, or stop it there.',
      ),
    ];
    persistChat();
  }
}

async function runTask({
  history,
  task,
  tabId,
  startUrl = '',
  sites,
  resume,
  workflow,
  values = {},
}: StartOptions) {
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
  persistChat();
  void scrollToEnd();
  if (!resume) {
    // A new task: fresh element IDs, and nothing left of an earlier task to resume.
    reader.reset();
    if (windowId !== null) await clearCheckpoint(windowId);
  }

  const run = new RunControl();
  control = run;
  runState = 'running';
  runStatus = '';
  runStartedAt = Date.now();
  lastEventAt = runStartedAt;
  runUsage = '';
  interrupted = null;
  runSites = resume?.sites ?? sites ?? nextSites;

  // Where text came from: the user's own messages may go anywhere. A resumed
  // task knows what it saw before, and earlier replies keep where their data came from.
  const provenance = Provenance.restore(resume?.provenance);
  for (const message of history) {
    if (message.role === 'user') provenance.addUser(message.text);
    for (const [origin, pieces] of Object.entries(message.sources ?? {})) {
      provenance.addPage(origin, pieces.join('\n'));
    }
  }
  for (const value of Object.values(values)) provenance.addUser(value);

  /** Says once that progress isn't being saved, so closing the panel would lose the task. */
  let warnedUnsaved = false;
  const unsaved = (why: string) => {
    if (warnedUnsaved) return;
    warnedUnsaved = true;
    addActivity(live, { id: crypto.randomUUID(), kind: 'note', label: why, status: 'done' });
  };

  // A new task's steps are recorded, so it can be saved as a workflow if it goes well.
  const recorder = resume || workflow ? null : new WorkflowRecorder();

  // The journal keeps a record of the run on this device, without fill-in values.
  journal = settings.agent.journal
    ? new JournalRecorder(
        {
          task,
          sites: savedSites,
          ...(workflow ? { workflow: workflow.name } : {}),
          ...(resume ? { continued: true } : {}),
          values,
        },
        () => live,
      )
    : null;
  activeJournal = journal?.id ?? null;
  void journal?.start();

  const host = new BrowserHost({
    tabId,
    ...(resume?.tabs ? { tabs: resume.tabs } : {}),
    browserName,
    reader,
    actor,
    siteTools,
    control: run,
    requestAccess: ({ host: siteHost, url }) => {
      const activity = crypto.randomUUID();
      addActivity(live, {
        id: activity,
        kind: 'note',
        label: `Waiting for access to ${siteHost}`,
        status: 'running',
      });
      journal?.mark(activity, 'access');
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
            journal?.changed();
            resolve(granted);
          },
        };
      });
    },
    approval: () => settings.agent.approval,
    sites: () => runSites ?? 'any',
    provenance,
    confirm: (request) => {
      const activity = crypto.randomUUID();
      addActivity(live, {
        id: activity,
        kind: 'note',
        label: `Asked you: ${request.step}`,
        status: 'running',
      });
      journal?.mark(activity, 'confirm');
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
    if (event.type === 'result') journal?.result(event.id, event.output);
    updateActivity(live, event, host);
    if (!recorder) return;
    if (event.type === 'call') {
      const label = describeStep(event.tool, event.input, (id) => host.lineFor(id));
      recorder.call(event.id, event.tool, event.input, label, (id) => host.targetOf(id));
    } else {
      recorder.result(event.id, event.type === 'result' && event.ok);
    }
  };

  // An approved plan the task follows, ticking steps off as it goes.
  let followed: string[] | undefined = resume?.plan;
  if (followed) {
    live.plan = { steps: followed, state: 'running', progress: { ...resume?.planProgress } };
  }
  const onProgress = (step: number, state: 'done' | 'skipped') => {
    if (live.plan) live.plan.progress = { ...live.plan.progress, [step]: state };
  };

  const events = {
    onText: (delta: string) => {
      live.text += delta;
      lastEventAt = Date.now();
      void scrollToEnd();
    },
    onNarration: (text: string) => {
      if (live.text.endsWith(text)) live.text = live.text.slice(0, -text.length).trimEnd();
      addActivity(live, {
        id: crypto.randomUUID(),
        kind: 'narration',
        label: text.trim(),
        status: 'done',
      });
    },
    onStep,
    onUsage: (usage: Parameters<typeof addUsage>[1]) => {
      const total = addUsage(live.usage ?? NO_USAGE, usage, pricing);
      live.usage = { ...total, ...(local ? { local } : {}) };
      runUsage = formatUsage(total, local);
    },
  };

  const agent = async (taskNote?: string) => {
    live.model = modelLabel;
    const plan = followed;
    const notes = [
      taskNote,
      resume ? undefined : sitesNote(runSites ?? 'any'),
      plan && !resume ? planNote(plan) : undefined,
    ].filter(Boolean);
    return runAgent({
      model: await createModel(provider),
      history,
      host,
      control: run,
      ...(resume
        ? { resume: { messages: resume.messages, steps: resume.steps, next: resume.next } }
        : {}),
      ...(notes.length ? { taskNote: notes.join('\n\n') } : {}),
      ...(plan ? { extraTools: planTools(plan, onProgress) } : {}),
      events: {
        ...events,
        onCheckpoint: async (saved, steps) => {
          if (windowId === null) return;
          const fits = await saveCheckpoint(
            windowId,
            {
              tabId,
              tabs: host.tabs,
              task,
              messages: saved,
              steps,
              sites: savedSites(),
              ...(plan ? { plan, planProgress: $state.snapshot(live.plan?.progress) ?? {} } : {}),
            },
            provenance,
          );
          if (!fits) {
            unsaved(
              'This task is now too long to save, so it can’t be resumed if the panel closes.',
            );
          }
        },
        onCheckpointError: () =>
          unsaved(
            'Couldn’t save this task’s progress, so it can’t be resumed if the panel closes.',
          ),
      },
    });
  };

  /** Plans first, waits for the user's review, then runs the approved plan. */
  const planThenRun = async (): Promise<AgentOutcome> => {
    const planned = await planTask({
      model: await createModel(provider),
      history,
      host,
      control: run,
      events,
    });
    if (planned.status !== 'planned' || !planned.plan) return planned;
    live.plan = { steps: planned.plan, state: 'review' };
    live.text = '';
    runStatus = 'Waiting for you to review the plan';
    announcement = 'Tabnaut wrote a plan. Review it, then run it or cancel.';
    void scrollToEnd();
    const approved = await new Promise<string[] | null>((resolve) => {
      planReview = { resolve };
      run.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    planReview = null;
    if (run.signal.aborted) throw run.signal.reason ?? new Error('Stopped');
    if (!approved) {
      live.plan.state = 'cancelled';
      return {
        status: 'answered',
        text: 'Plan cancelled. Nothing was done on the page.',
        steps: planned.steps,
      };
    }
    followed = approved;
    live.plan = { steps: approved, state: 'running', progress: {} };
    runStatus = '';
    return agent();
  };

  /** Set when the task stopped short: its checkpoint is kept, to retry or continue. */
  let ended: CheckpointEnd | null = null;
  try {
    const outcome = workflow
      ? await runWorkflow({ workflow, host, control: run, onStep, runModel: agent, values })
      : settings.agent.planFirst && !resume
        ? await planThenRun()
        : await agent();
    live.text = outcome.text;
    if (outcome.table) live.table = outcome.table;
    live.status = 'done';
    if (
      outcome.status === 'step-limit' ||
      outcome.status === 'stuck' ||
      outcome.status === 'empty'
    ) {
      live.outcome = outcome.status;
      ended = outcome.status;
    } else if (outcome.success === false) live.outcome = 'failed';
    // Data in the reply keeps where it came from, for later tasks in this chat.
    const said = [live.text, ...(live.table?.rows.flat() ?? [])].join('\n');
    const sources = provenance.sourcesOf(said);
    if (Object.keys(sources).length) live.sources = sources;
    if (recorder && !live.outcome && live.plan?.state !== 'cancelled') {
      const answered = outcome.status === 'answered' || Boolean(outcome.table);
      const draft = recorder.draft(task, startUrl, answered);
      if (draft) {
        // A workflow keeps the task's sites, or for a task on any site, the ones it used.
        const used = savedSites();
        live.draft = { ...draft, sites: used === 'any' ? host.visitedSites : used };
      }
    }
  } catch (error) {
    if (run.signal.aborted) {
      live.status = 'stopped';
    } else {
      live.status = 'error';
      live.error = describeError(error, provider);
      // Retrying can't help when every tab the task used is gone.
      if (!(error as { endsRun?: boolean } | null)?.endsRun) ended = 'error';
    }
  } finally {
    stopWatching();
    control = null;
    pending = null;
    planReview = null;
    // A plan never approved (the task stopped or failed while it waited) wasn't run.
    if (live.plan?.state === 'review') live.plan.state = 'cancelled';
    runStatus = '';
    runUsage = '';
    // Steps cut short by a stop or an error never finished.
    for (const item of live.activity ?? []) if (item.status === 'running') item.status = 'stopped';
    live.ms = (live.ms ?? 0) + Date.now() - runStartedAt;
    // The final record, with the task's sites before they're cleared.
    const record = journal;
    journal = null;
    activeJournal = null;
    void record?.end();
    runSites = null;
    announcement = replyAnnouncement(live);
    // The answer, a result table and "Save as workflow" arrive last: show them.
    void scrollToEnd();
    // The composer was disabled during the run, so focus fell to the page: bring it back.
    void tick().then(() => {
      if (!document.activeElement || document.activeElement === document.body) composer?.focus();
    });
    if (windowId !== null) {
      if (ended) {
        await markCheckpoint(windowId, ended);
        interrupted = await loadCheckpoint(windowId);
      } else {
        await clearCheckpoint(windowId);
      }
    }
    await host.end();
    for (const tab of host.tabs.tabs) await trustedInput?.release(tab.id);
    persistChat();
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
    journal?.changed();
    question.resolve(text);
    return;
  }
  if (!resolved.ok || busy || starting) return;

  starting = true;
  try {
    await loaded;
    input = '';
    const tab = await currentTab();
    const history = [
      ...messages,
      { id: crypto.randomUUID(), role: 'user', text, status: 'done' } satisfies ChatMessage,
    ];
    messages = history;
    if (tab?.id === undefined) {
      messages = [...messages, cannotStart(NO_TAB)];
      persistChat();
      return;
    }
    // A task that stopped short, in this tab: the message continues it, with what it knew.
    const stopped = interrupted;
    if (stopped && tabsOf(stopped).includes(tab.id)) {
      await startRun({
        history,
        task: stopped.task,
        tabId: stopped.tabId,
        resume: { ...resumeState(stopped), next: { user: text } },
      });
      return;
    }
    const sites: SiteSet = anySite ? 'any' : unique([siteOf(tab.url ?? ''), ...extraSites]);
    await startRun({ history, task: text, tabId: tab.id, startUrl: tab.url ?? '', sites });
  } finally {
    starting = false;
  }
}

const NO_TAB = 'There’s no web page in this tab for Tabnaut to work on. Open one, then try again.';

/** The browser tabs a saved task uses. */
function tabsOf(checkpoint: AgentCheckpoint): number[] {
  return checkpoint.tabs?.tabs.map((tab) => tab.id) ?? [checkpoint.tabId];
}

/** What a run needs from a checkpoint to pick the task up again. */
function resumeState(checkpoint: AgentCheckpoint) {
  return {
    messages: checkpoint.messages,
    steps: checkpoint.steps,
    ...(checkpoint.tabs ? { tabs: checkpoint.tabs } : {}),
    ...(checkpoint.plan ? { plan: checkpoint.plan, planProgress: checkpoint.planProgress } : {}),
    ...(checkpoint.provenance ? { provenance: checkpoint.provenance } : {}),
    ...(checkpoint.sites ? { sites: checkpoint.sites } : {}),
  };
}

/** The running task's sites, as plain data to save. */
function savedSites(): string[] | 'any' {
  const sites = $state.snapshot(runSites) ?? 'any';
  return sites === 'any' ? 'any' : [...sites];
}

/** Adds a site for tasks in this chat, and to the running task if there is one. */
function addSite(site: string) {
  if (site !== startSite && !extraSites.includes(site)) extraSites = [...extraSites, site];
  if (runSites && runSites !== 'any' && !runSites.includes(site)) runSites = [...runSites, site];
  announcement = `Added ${site} to the sites tasks can use.`;
}

function removeSite(site: string) {
  extraSites = extraSites.filter((entry) => entry !== site);
}

/** Runs a saved workflow in the current tab, as a new request in the chat. */
async function runSaved(saved: Workflow, values: FillInValues) {
  if (!resolved.ok || busy || starting) return;
  showWorkflows = false;
  const workflow = withValues(saved, values);
  await loaded;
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
  if (tab?.id === undefined) {
    messages = [...messages, cannotStart(NO_TAB)];
    persistChat();
    return;
  }
  await startRun({
    history,
    task: workflow.prompt,
    tabId: tab.id,
    workflow,
    values,
    sites: workflowSites(workflow),
  });
}

async function saveDraft(message: ChatMessage, name: string, asks: Record<number, string>) {
  const draft = message.draft;
  if (!draft) return;
  await saveWorkflow({
    version: 1,
    id: crypto.randomUUID(),
    name,
    ...withAsks($state.snapshot(draft), asks),
    createdAt: Date.now(),
  });
  message.savedAs = name;
  saving = null;
  announcement = `Saved the workflow ${name}.`;
  persistChat();
}

function toggleWorkflows() {
  showWorkflows = !showWorkflows;
  if (showWorkflows) {
    inspecting = false;
    showJournal = false;
  }
}

function toggleJournal() {
  showJournal = !showJournal;
  if (showJournal) {
    inspecting = false;
    showWorkflows = false;
  }
}

/** Picks a saved task up again: after the panel closed, an error, the step limit... */
function resumeInterrupted() {
  const checkpoint = interrupted;
  if (!checkpoint) return;
  const note =
    checkpoint.ended === 'error' || checkpoint.ended === 'empty'
      ? RETRY_NOTE
      : checkpoint.ended
        ? CONTINUE_NOTE
        : RESUME_NOTE;
  void startRun({
    history: messages,
    task: checkpoint.task,
    tabId: checkpoint.tabId,
    resume: { ...resumeState(checkpoint), next: { note } },
  });
}

function discardInterrupted() {
  interrupted = null;
  if (windowId !== null) void clearCheckpoint(windowId);
}

/** What the card for a saved task says, and its button. */
function interruptedCard(checkpoint: AgentCheckpoint): { text: string; action: string } {
  const steps = `${checkpoint.steps} step${checkpoint.steps === 1 ? '' : 's'}`;
  switch (checkpoint.ended) {
    case 'error':
      return {
        text: `The task stopped with an error after ${steps}:`,
        action: `Retry from step ${checkpoint.steps + 1}`,
      };
    case 'empty':
      return {
        text: `The model gave no answer after ${steps}:`,
        action: `Retry from step ${checkpoint.steps + 1}`,
      };
    case 'step-limit':
      return { text: `The task reached the step limit (${steps} so far):`, action: 'Continue' };
    case 'stuck':
      return { text: `The task was going in circles after ${steps}:`, action: 'Continue' };
    default:
      return { text: `A task was interrupted after ${steps}:`, action: 'Resume' };
  }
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
  journal?.changed();
  request.resolve(allowed);
}

function stop() {
  control?.stop();
}

function approvePlan(steps: string[]) {
  const review = planReview;
  planReview = null;
  review?.resolve(steps);
}

function cancelPlan() {
  const review = planReview;
  planReview = null;
  review?.resolve(null);
}

function togglePlanFirst() {
  const next = $state.snapshot(settings);
  next.agent.planFirst = !next.agent.planFirst;
  settings = next;
  void saveSettings(next);
}

/** What a screen reader hears when a run ends: the reply's start, or what went wrong. */
function replyAnnouncement(message: ChatMessage): string {
  if (message.status === 'error') return `Tabnaut stopped with an error: ${message.error ?? ''}`;
  if (message.status === 'stopped') return 'Tabnaut stopped.';
  const plain = markdownText(message.text);
  const text = plain.length > 300 ? `${plain.slice(0, 300)}…` : plain;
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
  if (item.kind === 'narration') return 'Tabnaut says';
  if (item.status === 'stopped') return 'Didn’t finish';
  return item.status === 'error' ? 'Failed' : item.status === 'done' ? 'Done' : 'In progress';
}

/** A step's icon shows what it did; other entries show what they are, or that they failed. */
const TOOL_ICONS: Record<string, IconName> = {
  read_page: 'eye',
  extract: 'eye',
  click: 'click',
  type: 'type',
  select: 'list',
  scroll: 'scroll',
  press_key: 'key',
  navigate: 'arrow-right',
  back: 'arrow-left',
  wait_for: 'clock',
  list_tabs: 'tab',
  open_tab: 'tab',
  switch_tab: 'tab',
  close_tab: 'tab',
  use_site_tool: 'tool',
};

function activityIcon(item: ChatActivity): IconName {
  if (item.status === 'error') return 'cross';
  if (item.status === 'stopped') return 'stop';
  if (item.kind === 'question') return 'question';
  if (item.kind === 'finding') return 'tag';
  if (item.kind === 'narration') return 'note';
  if (item.kind === 'note') return 'shield';
  return TOOL_ICONS[item.tool ?? ''] ?? 'click';
}

/** Each step's number in its reply (narration, notes and questions aren't numbered). */
function stepNumbers(items: readonly ChatActivity[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const item of items) if (item.kind === 'step') numbers.set(item.id, numbers.size + 1);
  return numbers;
}

/** "12 steps · 0:48": the step log once the task is over. */
function logSummary(message: ChatMessage): string {
  const items = message.activity ?? [];
  const steps = items.filter((item) => item.kind === 'step').length;
  const count = steps
    ? `${steps} step${steps === 1 ? '' : 's'}`
    : `${items.length} update${items.length === 1 ? '' : 's'}`;
  return message.ms ? `${count} · ${clock(message.ms)}` : count;
}

/** Shown under the steps while the reply is still empty and nothing else is happening. */
function waitingText(message: ChatMessage): string | null {
  if (message.status !== 'streaming' || message.text || message.plan?.state === 'review')
    return null;
  if (pending || message.activity?.some((item) => item.status === 'running')) return null;
  if (now - lastEventAt > 5000 && resolved.ok) {
    return `Still waiting for ${PROVIDERS[resolved.provider.id].label}…`;
  }
  return 'Waiting for the model…';
}

const OUTCOME_TAGS = {
  failed: 'Not completed',
  'step-limit': `Stopped at ${MAX_STEPS} steps`,
  stuck: 'Stopped: going in circles',
  empty: 'No answer',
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
        if (inspecting) {
          showWorkflows = false;
          showJournal = false;
        }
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
    <button
      class="icon"
      class:active={showJournal}
      type="button"
      aria-label="Journal"
      aria-pressed={showJournal}
      title="Journal of tasks"
      onclick={toggleJournal}
    >
      <Icon name="history" />
    </button>
    <button
      class="icon"
      type="button"
      aria-label="New chat"
      title={busy ? 'Stop the task first to start a new chat' : 'New chat'}
      disabled={busy}
      onclick={newChat}
    >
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

  <!-- A region that scrolls must be reachable from the keyboard (WCAG 2.1.1, axe's
       scrollable-region-focusable), and it may hold no focusable content mid-task. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <!-- biome-ignore lint/a11y/noNoninteractiveTabindex: see above -->
  <main class="scroll" bind:this={scroller} tabindex="0" aria-label="Conversation and tools">
    {#if inspecting}
      <Inspector {access} {reader} {allSites} onclose={() => (inspecting = false)} />
    {:else if showJournal}
      <Journal
        runs={journalRuns}
        active={activeJournal}
        keeping={settings.agent.journal}
        onclear={clearJournal}
        onclose={() => (showJournal = false)}
      />
    {:else if showWorkflows}
      <Workflows
        {workflows}
        canRun={resolved.ok && !busy}
        why={!resolved.ok
          ? 'Set up a model in Settings first.'
          : busy
            ? 'Tabnaut is busy with a task.'
            : ''}
        onrun={(workflow, values) => void runSaved(workflow, values)}
        ondelete={(id) => void deleteWorkflow(id)}
        onclose={() => (showWorkflows = false)}
      />
    {:else if messages.length === 0}
      <section class="welcome">
        <h1>
          {#if siteHost}
            What should Tabnaut do on <span class="host">{siteHost}</span>?
          {:else}
            Open a web page, then tell Tabnaut what to do there.
          {/if}
        </h1>
        {#if siteWorkflows.length}
          <button
            class="workflows-link"
            type="button"
            onclick={toggleWorkflows}
            data-testid="site-workflows"
          >
            Saved workflows for this site ({siteWorkflows.length})
            <Icon name="chevron" size={14} />
          </button>
        {/if}
        <p class="note">
          Works only on sites you allow, and asks before anything hard to undo. Pause, take over or
          stop at any time.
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
              {@const numbers = stepNumbers(message.activity)}
              <details
                class="log"
                open={message.status === 'streaming'}
                data-live={message.status === 'streaming'}
                data-testid="step-log"
              >
                <summary>
                  <Icon name="chevron" size={13} />
                  {logSummary(message)}
                </summary>
                <ul class="activity">
                  {#each message.activity as item (item.id)}
                    <li
                      data-status={item.status}
                      data-kind={item.kind ?? 'step'}
                      data-testid="activity"
                    >
                      <span class="number" aria-hidden="true">{numbers.get(item.id) ?? ''}</span>
                      <Icon name={activityIcon(item)} size={13} />
                      <span class="label">
                        <span class="visually-hidden"
                          >{numbers.has(item.id)
                            ? `Step ${numbers.get(item.id)}, `
                            : ''}{activityWord(item)}:</span
                        >
                        {item.label}{#if item.detail}
                          <span class="muted">{' · '}{item.detail}</span>
                        {/if}
                      </span>
                    </li>
                  {/each}
                </ul>
              </details>
            {/if}
            {#if message.plan}
              <PlanCard plan={message.plan} onrun={approvePlan} oncancel={cancelPlan} />
            {/if}
            {#if message.text && message.role === 'assistant'}
              <div class="text"><Markdown text={message.text} /></div>
            {:else if message.text}
              <div class="text plain">{message.text}</div>
            {:else}
              {@const waiting = waitingText(message)}
              {#if waiting}
                <div class="text muted" data-testid="waiting">{waiting}</div>
              {/if}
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
                  onsave={(name, asks) => void saveDraft(message, name, asks)}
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
        startedAt={runStartedAt}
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
      {@const card = interruptedCard(interrupted)}
      <div class="interrupted" data-testid="interrupted" data-ended={interrupted.ended ?? 'closed'}>
        <p>
          {card.text}
          <em>{interrupted.task}</em>
        </p>
        <div class="actions">
          <button type="button" class="primary" onclick={resumeInterrupted} disabled={!resolved.ok}>
            {card.action}
          </button>
          <button type="button" onclick={discardInterrupted}>Discard</button>
        </div>
      </div>
    {/if}
    <SiteBar {access} onallow={allowSite} />
    <TaskSites
      sites={runSites ?? nextSites}
      start={startSite}
      {busy}
      onadd={addSite}
      onremove={removeSite}
      onany={(any) => (anySite = any)}
    />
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
      <button
        class="plan-toggle"
        type="button"
        aria-pressed={settings.agent.planFirst}
        title={settings.agent.planFirst
          ? 'Plan first is on: tasks start with a plan you review'
          : 'Plan first: review a plan before a task acts'}
        onclick={togglePlanFirst}
        data-testid="plan-first"
      >
        <Icon name="list" size={15} /> Plan first
      </button>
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
  background: var(--bg);
}

.bar {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 52px;
  flex: none;
  padding: 0 var(--s-2) 0 var(--s-4);
  background: var(--bg);
  border-bottom: 1px solid var(--border);
}

.bar img {
  margin-right: var(--s-2);
}

.name {
  font-weight: 500;
  font-size: var(--t-lead);
  letter-spacing: -0.01em;
}

.model {
  min-height: 28px;
  max-width: 38%;
  margin: 0 auto 0 var(--s-2);
  padding: 0 var(--s-3);
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--t-small);
  font-weight: 400;
  border-radius: 999px;
  border-color: var(--border);
  background: transparent;
  color: var(--muted);
}

.scroll {
  flex: 1;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

/* Focusable so the keyboard can scroll it; the ring sits inside the edges. */
.scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

/* Welcome: the question the composer below answers, sitting just above it. */
.welcome {
  min-height: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: flex-start;
  padding: var(--s-5) var(--s-4) var(--s-4);
  gap: var(--s-3);
}

h1 {
  margin: 0;
  font-size: var(--t-title);
  line-height: 1.35;
  letter-spacing: -0.01em;
  text-wrap: pretty;
  overflow-wrap: anywhere;
}

h1 .host {
  font-family: var(--mono);
  font-size: 0.9em;
  font-weight: 400;
}

.workflows-link {
  min-height: 32px;
  padding: 0 var(--s-2) 0 var(--s-3);
  gap: var(--s-1);
  font-size: var(--t-small);
}

.note {
  margin: 0;
  max-width: 44ch;
  font-size: var(--t-small);
  color: var(--muted);
  text-wrap: pretty;
}

.callout {
  align-self: stretch;
  display: grid;
  gap: var(--s-3);
  justify-items: start;
  padding: var(--s-4);
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: var(--card-edge);
}

.callout p {
  margin: 0;
}

.status {
  margin: 0;
  font-size: var(--t-small);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.status[data-state="error"] {
  color: var(--danger);
}

/* Conversation */
.messages {
  list-style: none;
  margin: 0;
  padding: var(--s-4);
  display: flex;
  flex-direction: column;
  gap: var(--s-5);
}

.message {
  max-width: 100%;
  min-width: 0;
}

.message.user {
  align-self: flex-end;
  max-width: 86%;
  background: var(--surface-2);
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-md) var(--r-md) var(--s-1) var(--r-md);
}

.message.assistant {
  align-self: stretch;
}

.author {
  display: block;
  font-size: var(--t-small);
  color: var(--muted);
  margin-bottom: var(--s-2);
}

.message.user .author {
  margin-bottom: 2px;
}

.text {
  overflow-wrap: anywhere;
  text-wrap: pretty;
}

.text.plain {
  white-space: pre-wrap;
}

.muted {
  color: var(--muted);
}

/* The step log: one quiet card per reply, folded to "12 steps · 0:48" once
   the task is over. */
.log {
  margin: 0 0 var(--s-3);
  font-size: var(--t-small);
  line-height: 1.45;
  color: var(--muted);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  box-shadow: var(--card-edge);
}

.log summary {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  min-height: 32px;
  padding: 0 var(--s-3);
  cursor: pointer;
  list-style: none;
  border-radius: var(--r-md);
  font-variant-numeric: tabular-nums;
}

.log summary::-webkit-details-marker {
  display: none;
}

.log summary :global(svg) {
  flex: none;
  transition: transform var(--m-out) var(--ease);
}

.log[open] summary :global(svg) {
  transform: rotate(90deg);
}

/* While the task runs, the log is simply open. */
.log[data-live="true"] summary {
  display: none;
}

.activity {
  list-style: none;
  margin: 0;
  padding: var(--s-1) var(--s-3) var(--s-2);
}

.log:not([data-live="true"]) .activity {
  border-top: 1px solid var(--border);
}

.activity li {
  display: flex;
  align-items: flex-start;
  gap: var(--s-2);
  padding: 5px 0;
}

.activity li + li {
  border-top: 1px solid var(--border);
}

.activity .number {
  flex: none;
  min-width: 2ch;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.activity li :global(svg) {
  flex: none;
  margin-top: 2px;
}

/* Narration sits above the steps it explains, without a rule between them. */
.activity li[data-kind="narration"] + li {
  border-top: 0;
}

.activity li[data-status="running"] :global(svg) {
  color: var(--accent);
}

.activity li[data-kind="question"],
.activity li[data-kind="finding"] {
  color: var(--text);
}

.activity .label {
  overflow-wrap: anywhere;
  min-width: 0;
}

.activity li[data-status="error"] {
  color: var(--danger);
}

.usage {
  display: block;
  margin-top: var(--s-2);
  font-size: var(--t-small);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.save-link {
  margin-top: var(--s-3);
  min-height: 32px;
  padding: 0 var(--s-3);
  font-size: var(--t-small);
}

.saved {
  display: flex;
  align-items: center;
  gap: var(--s-1);
  margin-top: var(--s-3);
  font-size: var(--t-small);
  color: var(--ok);
}

.tag {
  display: inline-block;
  margin-top: var(--s-2);
  font-size: var(--t-small);
  color: var(--warn);
}

.error {
  margin: var(--s-2) 0 0;
  padding: var(--s-2) var(--s-3);
  border-radius: var(--r-sm);
  background: var(--danger-soft);
  color: var(--danger);
}

/* Composer */
.composer {
  flex: none;
  padding: var(--s-3) var(--s-3) var(--s-3);
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.interrupted {
  padding: var(--s-3);
  margin-bottom: var(--s-3);
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--surface);
}

.interrupted p {
  margin: 0 0 var(--s-3);
}

.interrupted .actions {
  display: flex;
  gap: var(--s-2);
}

.box {
  display: flex;
  gap: var(--s-2);
  align-items: flex-end;
  padding: var(--s-1) var(--s-1) var(--s-1) 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  background: var(--surface);
  transition:
    border-color 140ms var(--ease),
    box-shadow 140ms var(--ease);
}

.box:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--ring);
}

.box textarea {
  min-height: 0;
  resize: none;
  max-height: 160px;
  field-sizing: content;
  border: 0;
  background: transparent;
  box-shadow: none;
  padding: var(--s-2) var(--s-3);
}

.box textarea:focus {
  box-shadow: none;
}

.plan-toggle {
  flex: none;
  min-height: 32px;
  margin-bottom: 2px;
  padding: 0 var(--s-2);
  gap: var(--s-1);
  border-color: transparent;
  background: transparent;
  color: var(--muted);
  font-size: var(--t-small);
}

.plan-toggle[aria-pressed="true"] {
  background: var(--accent-soft);
  color: var(--accent);
}

@media (hover: hover) and (pointer: fine) {
  .plan-toggle:hover:not(:disabled) {
    border-color: transparent;
    color: var(--text);
  }

  .plan-toggle[aria-pressed="true"]:hover:not(:disabled) {
    background: var(--accent-soft);
    color: var(--accent);
  }
}

.send {
  flex: none;
  width: 36px;
  height: 36px;
  min-height: 0;
  padding: 0;
  border-radius: var(--r-sm);
}
</style>
