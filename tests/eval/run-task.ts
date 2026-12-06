import type { ChatMessage } from '../../src/chat/types';
import { defaultSettings } from '../../src/shared/providers';
import type { EvalSession, PanelPrompt } from './browsers';
import type { Observation } from './grade';
import type { ModelProxy } from './model-proxy';
import { type EvalModel, PLACEHOLDER_KEY } from './models';
import { type EvalTask, FALLBACK_ANSWER, fillPrompt } from './tasks';

export interface RunContext {
  model: EvalModel;
  proxy: ModelProxy;
  /** The start address, already resolved (fixture site or live page). */
  startUrl: string;
  vars: Record<string, string>;
  timeoutMs: number;
  /** US dollars per million tokens, so the panel's cost meter can price the run. */
  price?: { input: number; output: number } | undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one task with a real model and collects what it left behind: the
 * simulated user answers questions, site-access and confirmation prompts as
 * the task says, and the run stops at the time limit.
 */
export async function runEvalTask(
  session: EvalSession,
  task: EvalTask,
  { model, proxy, startUrl, vars, timeoutMs, price }: RunContext,
): Promise<Observation> {
  const settings = defaultSettings();
  settings.activeProvider = model.provider;
  settings.providers[model.provider] = {
    apiKey: PLACEHOLDER_KEY,
    model: model.model,
    baseURL: proxy.baseURL,
    // The proxy is on 127.0.0.1, so without a price the panel would call
    // every model local and free.
    price: price ?? null,
  };
  await session.setSettings(settings);
  await session.open(startUrl);
  for (const site of task.sites ?? []) await session.addSite(fillPrompt(site, vars));
  proxy.reset();

  const started = Date.now();
  await session.send(fillPrompt(task.prompt, vars));
  const answers = [...(task.answers ?? [])];
  const confirms: string[] = [];
  let status: string | null = 'streaming';
  let handled: PanelPrompt | null = null;
  while (Date.now() - started < timeoutMs) {
    await sleep(300);
    status = await session.replyStatus();
    if (status && status !== 'streaming') break;
    const prompt = await session.prompt();
    if (!prompt) {
      handled = null;
      continue;
    }
    // The same prompt is still on screen while the answer takes effect.
    if (handled && handled.kind === prompt.kind && handled.text === prompt.text) continue;
    if (prompt.kind === 'question') {
      await session.answer(prompt, answers.shift() ?? FALLBACK_ANSWER);
    } else if (prompt.kind === 'access') {
      await session.answer(prompt, task.access === 'allow');
    } else {
      confirms.push(prompt.text);
      await session.answer(prompt, task.confirm === 'allow');
    }
    handled = prompt;
  }
  const timedOut = status === 'streaming' || status === null;
  if (timedOut) {
    await session.stop();
    await sleep(500);
  }
  const ms = Date.now() - started;

  // The panel shows the end of a task a moment before it saves the
  // conversation, so wait for the saved reply to be final too.
  let reply: ChatMessage | undefined;
  for (let wait = 0; wait < 40; wait++) {
    const chat = await session.chat();
    reply = [...chat].reverse().find((message) => message.role === 'assistant');
    if (reply && reply.status !== 'streaming') break;
    await sleep(250);
  }
  const activity = reply?.activity ?? [];
  return {
    status: timedOut ? 'timeout' : (reply?.status ?? status ?? 'missing'),
    reply: reply?.text ?? '',
    outcome: reply?.outcome ?? null,
    error: reply?.error ?? null,
    table: reply?.table ? [reply.table.columns, ...reply.table.rows] : null,
    usage: reply?.usage ?? null,
    steps: activity.map((item) => ({
      label: item.label,
      kind: item.kind ?? 'step',
      status: item.status,
      ...(item.detail ? { detail: item.detail } : {}),
    })),
    confirms,
    questions: activity.filter((item) => item.kind === 'question').map((item) => item.label),
    page: await session.pageText(task.expect.frame),
    tabs: await session.tabUrls(),
    sent: JSON.stringify(proxy.requests),
    ms,
  };
}
