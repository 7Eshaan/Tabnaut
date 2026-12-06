/**
 * Runs one task from the side panel, start to finish. It sets up the page host
 * (with the task's sites and the checks behind every step), where the text the
 * task sees came from, the journal record and the workflow recorder; then runs
 * the model, a saved workflow, or a plan the user reviews first, filling in
 * the reply as it goes. A task that stops short keeps its checkpoint, so the
 * panel can offer to retry or continue it.
 *
 * The panel passes in a `RunView`, a reactive object there, which this keeps
 * up to date while the task runs, and hooks for the rest of the panel: adding
 * the reply, saving the chat, scrolling and announcing.
 */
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
import { type AgentOutcome, runAgent, type StepEvent } from '@/agent/loop';
import { planNote, planTask, planTools } from '@/agent/plan';
import { markdownText } from '@/chat/markdown';
import type { ChatActivity, ChatMessage } from '@/chat/types';
import { JournalRecorder } from '@/journal/recorder';
import { createModel } from '@/llm/create-model';
import { describeError } from '@/llm/errors';
import { addUsage, formatUsage, NO_USAGE, pricingFor } from '@/llm/pricing';
import type { PageActor } from '@/page/act-page';
import type { PageReader } from '@/page/read-page';
import type { SiteTools } from '@/page/site-tools';
import type { UploadFile } from '@/perception/types';
import type { ConfirmRequest } from '@/safety/policy';
import { Provenance } from '@/safety/provenance';
import { type SiteSet, sitesNote } from '@/safety/task-sites';
import { PROVIDERS, type ResolvedProvider, type Settings, screenshotsOn } from '@/shared/providers';
import type { FillInValues } from '@/workflows/fill-in';
import { WorkflowRecorder } from '@/workflows/record';
import { runWorkflow } from '@/workflows/replay';
import type { Workflow } from '@/workflows/types';

/** Something the running task is waiting on the user for, and how to answer it. */
export type RunPrompt =
  | { kind: 'access'; host: string; url: string; resolve: (granted: boolean) => void }
  | { kind: 'question'; question: string; resolve: (answer: string) => void }
  | { kind: 'confirm'; request: ConfirmRequest; resolve: (allowed: boolean) => void }
  | {
      kind: 'file';
      /** The step, as in the step log: `Upload a file to button "Upload photo"`. */
      step: string;
      site: string;
      /** The files the user chose, or null when they chose none. */
      resolve: (files: UploadFile[] | null) => void;
    };

/** What the panel shows about the running task. The panel passes a reactive object. */
export interface RunView {
  /** The running task's controls; null while no task runs. */
  control: RunControl | null;
  state: RunState;
  /** What the agent is doing now, e.g. `Step 3 · Click button "Save"`. */
  status: string;
  /** When the task started, for the elapsed time. */
  startedAt: number;
  /** When the task last showed something (a step, a note, text). */
  lastEventAt: number;
  /** Tokens (and cost) so far, from the cost meter. */
  usage: string;
  /** What the task is waiting on the user for. */
  prompt: RunPrompt | null;
  /** A plan waiting for the user: approve it (as edited) or turn it down. */
  planReview: { resolve: (steps: string[] | null) => void } | null;
  /** The sites the task may use (the user can add some while it runs). */
  sites: SiteSet | null;
  /** The journal record being kept for the task (ADR 0028). */
  journal: string | null;
}

/** The view while no task runs. */
export function idleView(): RunView {
  return {
    control: null,
    state: 'running',
    status: '',
    startedAt: 0,
    lastEventAt: 0,
    usage: '',
    prompt: null,
    planReview: null,
    sites: null,
    journal: null,
  };
}

/** What a run needs from a checkpoint to pick the task up again. */
export type ResumeState = Pick<
  AgentCheckpoint,
  'messages' | 'steps' | 'tabs' | 'plan' | 'planProgress' | 'provenance' | 'sites'
>;

export function resumeState(checkpoint: AgentCheckpoint): ResumeState {
  return {
    messages: checkpoint.messages,
    steps: checkpoint.steps,
    ...(checkpoint.tabs ? { tabs: checkpoint.tabs } : {}),
    ...(checkpoint.plan ? { plan: checkpoint.plan, planProgress: checkpoint.planProgress } : {}),
    ...(checkpoint.provenance ? { provenance: checkpoint.provenance } : {}),
    ...(checkpoint.sites ? { sites: checkpoint.sites } : {}),
  };
}

/** The browser tabs a saved task uses. */
export function tabsOf(checkpoint: AgentCheckpoint): number[] {
  return checkpoint.tabs?.tabs.map((tab) => tab.id) ?? [checkpoint.tabId];
}

export interface RunOptions {
  /** The chat so far, ending with the request. */
  history: ChatMessage[];
  /** The request, as the checkpoint and the journal keep it. */
  task: string;
  tabId: number;
  /** The tab's address when the task was sent (where a saved workflow starts). */
  startUrl?: string;
  /** The sites the task may use. A resumed task keeps its own, if its checkpoint has them. */
  sites: SiteSet;
  resume?: ResumeState & {
    /** Tabnaut's note on why it stopped, or the user's own message to continue with. */
    next: { note: string } | { user: string };
  };
  /** Run this saved workflow instead of asking the model from the start. */
  workflow?: Workflow;
  /** The values the user filled in for the workflow (already in its steps). */
  values?: FillInValues;
}

/** What a run needs from the panel. */
export interface RunPanel {
  provider: ResolvedProvider;
  /** The settings now: the approval setting is read at every check. */
  settings(): Settings;
  /** The panel's window, whose checkpoint the task keeps; null if it isn't known. */
  windowId: number | null;
  browserName: 'chrome' | 'firefox';
  reader: PageReader;
  actor: PageActor;
  siteTools: SiteTools;
  /** Adds the reply to the chat, and returns the copy to fill in (the panel's reactive one). */
  addReply(reply: ChatMessage): ChatMessage;
  /** Saves the chat. */
  persist(): void;
  /** Scrolls the chat to its end. */
  scroll(): void;
  /** Says something to screen readers. */
  announce(text: string): void;
  /**
   * The task is over. `kept` is its checkpoint when it stopped short (an
   * error, the step limit, going in circles, no answer), to retry or continue.
   */
  ended(kept: AgentCheckpoint | null): void;
}

/** The first paragraph of a tool result, for the step log: what happened, without the page. */
export function outcomeOf(output: string): string {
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

/** What a screen reader hears when a run ends: the reply's start, or what went wrong. */
export function replyAnnouncement(message: ChatMessage): string {
  if (message.status === 'error') return `Tabnaut stopped with an error: ${message.error ?? ''}`;
  if (message.status === 'stopped') return 'Tabnaut stopped.';
  const plain = markdownText(message.text);
  const text = plain.length > 300 ? `${plain.slice(0, 300)}…` : plain;
  return `Tabnaut replied: ${text}`;
}

/** Tools the step log doesn't number as steps in the run status. */
const NOT_STEPS = ['done', 'ask_user', 'propose_plan', 'plan_progress'];
/** Tools the plan card shows instead of the step log. */
const ON_PLAN_CARD = ['done', 'propose_plan', 'plan_progress'];

/** Runs one task, filling in its reply in the chat. Resolves once everything is put away. */
export async function runTask(options: RunOptions, panel: RunPanel, view: RunView): Promise<void> {
  const { history, task, tabId, startUrl = '', resume, workflow, values = {} } = options;
  const { provider, windowId, reader } = panel;
  const settings = panel.settings();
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
  // Update the panel's reactive copy, not the plain object above.
  const live = panel.addReply(reply);
  panel.persist();
  panel.scroll();
  if (!resume) {
    // A new task: fresh element IDs, and nothing left of an earlier task to resume.
    reader.reset();
    if (windowId !== null) await clearCheckpoint(windowId);
  }

  const run = new RunControl();
  view.control = run;
  view.state = 'running';
  view.status = '';
  view.startedAt = Date.now();
  view.lastEventAt = view.startedAt;
  view.usage = '';
  view.sites = resume?.sites ?? options.sites;

  /** The running task's sites, as plain data to save. */
  const savedSites = (): string[] | 'any' => {
    const sites = view.sites ?? 'any';
    return sites === 'any' ? 'any' : [...sites];
  };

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

  // A new task's steps are recorded, so it can be saved as a workflow if it goes well.
  const recorder = resume || workflow ? null : new WorkflowRecorder();

  // The journal keeps a record of the run on this device, without fill-in values.
  const journal = settings.agent.journal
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
  view.journal = journal?.id ?? null;
  void journal?.start();

  /** Something new showed in the reply: note when, and scroll to it. */
  const shown = (id: string) => {
    journal?.saw(id);
    view.lastEventAt = Date.now();
    panel.scroll();
  };
  const addActivity = (item: ChatActivity) => {
    live.activity = [...(live.activity ?? []), item];
    shown(item.id);
  };
  /** A log entry, found through the reply so changes to it show. */
  const entry = (id: string) => live.activity?.find((item) => item.id === id);
  /** A note in the log that waits on the user, and its ID. */
  const waiting = (kind: ChatActivity['kind'], label: string) => {
    const id = crypto.randomUUID();
    addActivity({ id, kind, label, status: 'running' });
    return id;
  };

  /** Says once that progress isn't being saved, so closing the panel would lose the task. */
  let warnedUnsaved = false;
  const unsaved = (why: string) => {
    if (warnedUnsaved) return;
    warnedUnsaved = true;
    addActivity({ id: crypto.randomUUID(), kind: 'note', label: why, status: 'done' });
  };

  const host = new BrowserHost({
    tabId,
    ...(resume?.tabs ? { tabs: resume.tabs } : {}),
    browserName: panel.browserName,
    reader,
    actor: panel.actor,
    siteTools: panel.siteTools,
    control: run,
    requestAccess: ({ host: siteHost, url }) => {
      const id = waiting('note', `Waiting for access to ${siteHost}`);
      journal?.mark(id, 'access');
      return new Promise<boolean>((resolve) => {
        view.prompt = {
          kind: 'access',
          host: siteHost,
          url,
          resolve: (granted) => {
            const item = entry(id);
            if (item) {
              item.status = granted ? 'done' : 'error';
              item.label = granted ? `Allowed on ${siteHost}` : `Not allowed on ${siteHost}`;
            }
            journal?.changed();
            resolve(granted);
          },
        };
      });
    },
    approval: () => panel.settings().agent.approval,
    sites: () => view.sites ?? 'any',
    provenance,
    confirm: (request) => {
      const id = waiting('note', `Asked you: ${request.step}`);
      journal?.mark(id, 'confirm');
      return new Promise<boolean>((resolve) => {
        view.prompt = {
          kind: 'confirm',
          request,
          resolve: (allowed) => {
            const item = entry(id);
            if (item) {
              item.status = allowed ? 'done' : 'error';
              item.label = `${allowed ? 'You allowed' : 'You didn’t allow'}: ${request.step}`;
            }
            journal?.changed();
            resolve(allowed);
          },
        };
      });
    },
    chooseFile: ({ step, site }) => {
      const id = waiting('note', `Waiting for you to choose a file: ${step}`);
      return new Promise<UploadFile[] | null>((resolve) => {
        view.prompt = {
          kind: 'file',
          step,
          site,
          resolve: (files) => {
            const item = entry(id);
            if (item) {
              item.status = files?.length ? 'done' : 'error';
              item.label = files?.length
                ? `You chose ${files.map((file) => file.name).join(', ')}`
                : 'You didn’t choose a file';
            }
            journal?.changed();
            resolve(files);
          },
        };
      });
    },
    askUser: (question) => {
      const id = waiting('question', question);
      return new Promise<string>((resolve) => {
        view.prompt = {
          kind: 'question',
          question,
          resolve: (answer) => {
            const item = entry(id);
            if (item) {
              item.status = 'done';
              item.detail = `You: ${answer}`;
            }
            journal?.changed();
            resolve(answer);
          },
        };
      });
    },
  });
  const stopWatching = run.onChange((state) => {
    view.state = state;
    if (state !== 'stopped') void host.setPaused(state !== 'running');
  });

  const updateActivity = (event: StepEvent) => {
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
      if (!NOT_STEPS.includes(event.tool)) {
        const steps = list.filter((other) => other.kind === 'step').length + 1;
        view.status = `Step ${steps} · ${label}`;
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
    if (ON_PLAN_CARD.includes(event.tool)) return;
    if (index >= 0) list[index] = item;
    else list.push(item);
    live.activity = list;
    shown(item.id);
  };

  const onStep = (event: StepEvent) => {
    if (event.type === 'result') journal?.result(event.id, event.output);
    updateActivity(event);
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
      view.lastEventAt = Date.now();
      panel.scroll();
    },
    onNarration: (text: string) => {
      if (live.text.endsWith(text)) live.text = live.text.slice(0, -text.length).trimEnd();
      addActivity({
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
      view.usage = formatUsage(total, local);
    },
  };

  const agent = async (taskNote?: string) => {
    live.model = modelLabel;
    const plan = followed;
    const notes = [
      taskNote,
      resume ? undefined : sitesNote(view.sites ?? 'any'),
      plan && !resume ? planNote(plan) : undefined,
    ].filter(Boolean);
    return runAgent({
      model: await createModel(provider),
      history,
      host,
      control: run,
      vision: screenshotsOn(settings.agent.screenshots, provider),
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
              // A plain copy of the ticks: the reply's own is the panel's reactive one.
              ...(plan ? { plan, planProgress: { ...live.plan?.progress } } : {}),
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
    view.status = 'Waiting for you to review the plan';
    panel.announce('Tabnaut wrote a plan. Review it, then run it or cancel.');
    panel.scroll();
    const approved = await new Promise<string[] | null>((resolve) => {
      view.planReview = { resolve };
      run.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    view.planReview = null;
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
    view.status = '';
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
    view.control = null;
    view.prompt = null;
    view.planReview = null;
    // A plan never approved (the task stopped or failed while it waited) wasn't run.
    if (live.plan?.state === 'review') live.plan.state = 'cancelled';
    view.status = '';
    view.usage = '';
    // Steps cut short by a stop or an error never finished.
    for (const item of live.activity ?? []) if (item.status === 'running') item.status = 'stopped';
    live.ms = (live.ms ?? 0) + Date.now() - view.startedAt;
    // The final record, with the task's sites before they're cleared.
    view.journal = null;
    void journal?.end();
    view.sites = null;
    panel.announce(replyAnnouncement(live));
    // The answer, a result table and "Save as workflow" arrive last: show them.
    panel.scroll();
    let kept: AgentCheckpoint | null = null;
    if (windowId !== null) {
      if (ended) {
        await markCheckpoint(windowId, ended);
        kept = await loadCheckpoint(windowId);
      } else {
        await clearCheckpoint(windowId);
      }
    }
    panel.ended(kept);
    await host.end();
    // Detaches the debugger, which takes Chrome's "debugging this browser" bar away.
    for (const tab of host.tabs.tabs) await panel.actor.release(tab.id);
    panel.persist();
  }
}
