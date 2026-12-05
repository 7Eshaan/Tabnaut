/**
 * The agent loop. It runs in the panel page (see the architecture notes): one
 * model call per step, the tools it asks for, then the next step, until the
 * model answers, calls `done`, hits the step limit, gets stuck, or the user
 * stops it. The loop owns the message list, so it can save a checkpoint after
 * every step and drop stale page content before each call.
 */
import {
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  streamText,
  type ToolSet,
} from 'ai';
import type { ChatMessage } from '@/chat/types';
import { isStopped, type RunControl, stopped } from './control';
import { GUARD_WARNING, LoopGuard } from './guard';
import { RESUME_NOTE, SYSTEM_PROMPT, TABS_NOTE, TAKEOVER_NOTE } from './prompt';
import { pruneOldPages } from './prune';
import { type AgentHost, agentTools, type HostResult, type ResultTable } from './tools';

/** The most model calls one task may make. The user can say "continue" for more. */
export const MAX_STEPS = 30;

export type StepEvent =
  | { type: 'call'; id: string; tool: string; input: Record<string, unknown> }
  | { type: 'result'; id: string; tool: string; output: string; ok: boolean }
  | { type: 'error'; id: string; tool: string; error: unknown };

export interface AgentEvents {
  /** Each new piece of the model's text as it streams. */
  onText(delta: string): void;
  /**
   * The text streamed during this step was commentary on tool calls, not an
   * answer. The panel moves it from the reply into the step log.
   */
  onNarration?(text: string): void;
  onStep?(event: StepEvent): void;
  /** Called after every complete step with everything needed to resume. */
  onCheckpoint?(messages: ModelMessage[], steps: number): void | Promise<void>;
  /** Tokens used by each model call, for the cost meter. */
  onUsage?(usage: LanguageModelUsage): void;
}

export type AgentStatus = 'answered' | 'done' | 'step-limit' | 'stuck' | 'planned';

export interface AgentOutcome {
  status: AgentStatus;
  /** What to show as the reply: the answer, or the summary from `done`. */
  text: string;
  success?: boolean;
  /** Structured results from `done`. */
  table?: ResultTable;
  /** The proposed plan, when planning ended with one (status 'planned'). */
  plan?: string[];
  steps: number;
}

export interface RunAgentOptions {
  model: LanguageModel;
  history: readonly ChatMessage[];
  host: AgentHost;
  control: RunControl;
  events: AgentEvents;
  /** Continue an interrupted task from its checkpoint. */
  resume?: { messages: ModelMessage[]; steps: number };
  maxSteps?: number;
  /** Added after the user's latest message, labelled as from Tabnaut (e.g. a workflow's progress). */
  taskNote?: string;
  /** A different system prompt (planning uses its own). */
  system?: string;
  /** Offer only these of the agent's tools (planning only reads). */
  onlyTools?: readonly string[];
  /** Tools added for this run, such as the plan's tools. */
  extraTools?: ToolSet;
  /** Checked after each step: an outcome ends the run (planning ends once there's a plan). */
  endWhen?: (steps: number) => AgentOutcome | null;
}

/** Converts finished chat history into model messages. Failed or empty turns are skipped. */
export function toModelMessages(history: readonly ChatMessage[]): ModelMessage[] {
  return history
    .filter((message) => message.text.trim() !== '' && message.status !== 'error')
    .map((message) => ({ role: message.role, content: message.text }));
}

export const STUCK_MESSAGE =
  'I stopped because I kept repeating the same steps without making progress. Tell me how you’d like to continue.';

export function stepLimitMessage(steps: number): string {
  return `I stopped after ${steps} steps, the limit for one request. Say “continue” to keep going.`;
}

/**
 * Adds the task's tabs after the user's latest message, so "this page" has a
 * meaning: without it, a model may search the web or ask which site the user
 * means. The list is list_tabs' (titles quoted and labelled as from the page).
 */
export async function withTabs(
  messages: ModelMessage[],
  host: Pick<AgentHost, 'listTabs'>,
  note?: string,
): Promise<ModelMessage[]> {
  const last = messages.length - 1;
  const message = messages[last];
  if (message?.role !== 'user' || typeof message.content !== 'string') return messages;
  const tabs = await host.listTabs().catch(() => null);
  const notes = [
    ...(note ? [note] : []),
    ...(tabs && tabs.ok !== false ? [`${TABS_NOTE}\n${tabs.text}`] : []),
  ];
  if (notes.length === 0) return messages;
  return [
    ...messages.slice(0, last),
    {
      role: 'user',
      content: [
        { type: 'text', text: message.content },
        ...notes.map((text) => ({ type: 'text' as const, text })),
      ],
    },
  ];
}

export async function runAgent({
  model,
  history,
  host,
  control,
  events,
  resume,
  maxSteps = MAX_STEPS,
  taskNote,
  system = SYSTEM_PROMPT,
  onlyTools,
  extraTools,
  endWhen,
}: RunAgentOptions): Promise<AgentOutcome> {
  let messages: ModelMessage[] = resume
    ? [...resume.messages, { role: 'user', content: RESUME_NOTE }]
    : await withTabs(toModelMessages(history), host, taskNote);
  let steps = resume?.steps ?? 0;
  const startSteps = steps;
  const guard = new LoopGuard();
  let finished: { summary: string; success: boolean; table?: ResultTable } | null = null;
  let stuck = false;
  let answer = '';
  const failed = new Set<string>();

  const allTools: ToolSet = agentTools(host, {
    beforeStep: () => control.gate(),
    afterStep: (tool, input, result: HostResult, callId) => {
      if (result.ok === false) failed.add(callId);
      const verdict = guard.record(tool, input, result.url ?? '', result.changed);
      if (verdict === 'stop') {
        stuck = true;
        return `${result.text}\n\n${GUARD_WARNING}`;
      }
      return verdict === 'warn' ? `${GUARD_WARNING}\n\n${result.text}` : result.text;
    },
    finish: (summary, success, table) => {
      finished = { summary, success, ...(table ? { table } : {}) };
    },
    failure: (error, callId) => {
      if (isStopped(error) || control.signal.aborted) throw stopped();
      failed.add(callId);
      return error instanceof Error ? error.message : String(error);
    },
  });
  const tools: ToolSet = {
    ...(onlyTools
      ? Object.fromEntries(Object.entries(allTools).filter(([name]) => onlyTools.includes(name)))
      : allTools),
    ...extraTools,
  };

  for (;;) {
    await control.gate();
    if (control.consumeTakeOver()) {
      guard.reset();
      messages = [...messages, { role: 'user', content: TAKEOVER_NOTE }];
    }
    if (steps - startSteps >= maxSteps) {
      return { status: 'step-limit', text: stepLimitMessage(maxSteps), steps };
    }
    steps++;

    const result = streamText({
      model,
      system,
      messages: pruneOldPages(messages),
      tools,
      toolChoice: 'auto',
      // One action at a time: each one changes the page the next one sees.
      toolCallConcurrency: 1,
      abortSignal: control.signal,
    });

    let text = '';
    let calledTools = false;
    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'text-delta':
          text += part.text;
          events.onText(part.text);
          break;
        case 'tool-call':
          calledTools = true;
          events.onStep?.({
            type: 'call',
            id: part.toolCallId,
            tool: part.toolName,
            input: (part.input ?? {}) as Record<string, unknown>,
          });
          break;
        case 'tool-result':
          events.onStep?.({
            type: 'result',
            id: part.toolCallId,
            tool: part.toolName,
            output: typeof part.output === 'string' ? part.output : JSON.stringify(part.output),
            ok: !failed.has(part.toolCallId),
          });
          break;
        case 'tool-error':
          if (isStopped(part.error)) throw stopped();
          events.onStep?.({
            type: 'error',
            id: part.toolCallId,
            tool: part.toolName,
            error: part.error,
          });
          break;
        case 'error':
          throw part.error;
        case 'abort':
          throw stopped();
      }
    }
    if (control.signal.aborted) throw stopped();

    messages = [...messages, ...(await result.responseMessages)];
    try {
      events.onUsage?.(await result.usage);
    } catch {
      // Some servers don't report usage; the meter just doesn't count this call.
    }
    await events.onCheckpoint?.(messages, steps);

    if (calledTools) {
      if (text.trim()) events.onNarration?.(text);
    } else {
      answer += (answer && text ? '\n\n' : '') + text;
    }

    const done = finished as { summary: string; success: boolean; table?: ResultTable } | null;
    if (done) {
      return {
        status: 'done',
        text: done.summary,
        success: done.success,
        ...(done.table ? { table: done.table } : {}),
        steps,
      };
    }
    const ended = endWhen?.(steps);
    if (ended) return ended;
    if (stuck) return { status: 'stuck', text: STUCK_MESSAGE, steps };
    if (!calledTools) return { status: 'answered', text: answer, steps };
  }
}
