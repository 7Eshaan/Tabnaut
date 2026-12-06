import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ALL_SCRIPTS, resolveId, type ScriptStep } from './agent-tasks';

/**
 * A tiny OpenAI-compatible server for e2e tests, so the real provider code
 * path runs without API keys. It records every request it receives.
 */

interface ChatRequest {
  model: string;
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
}

export interface MockLlmServer {
  baseURL: string;
  origin: string;
  requests: Array<{ method: string; path: string; body?: ChatRequest }>;
  /** Values for `{{name}}` in agent scripts, such as another origin. */
  vars: Record<string, string>;
  /** A pause before every scripted reply, so a recording can follow the steps (default 0). */
  pace: { delayMs: number };
  close(): Promise<void>;
}

export const MOCK_MODELS = ['mock-model', 'mock-model-large'];

/** The plan the mock model proposes when asked to plan first. */
export const MOCK_PLAN = [
  'Fill in the name and email',
  'Choose Japan, the Pro plan and the newsletter',
  'Create the account (asks you first)',
];

function lastUserText(body: ChatRequest): string {
  const user = [...body.messages].reverse().find((m) => m.role === 'user');
  if (typeof user?.content === 'string') return user.content;
  if (Array.isArray(user?.content)) {
    return user.content.map((part) => (part as { text?: string }).text ?? '').join('');
  }
  return '';
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  return JSON.stringify(content ?? '');
}

interface Reply {
  text?: string;
  toolCalls?: ToolCall[];
  delayMs?: number;
  /** Fail this reply first (see ScriptStep.fault), keyed so each step fails on its own. */
  fault?: { key: string; fault: NonNullable<ScriptStep['fault']> };
}

/** What script arguments can read: the latest page content, and the whole task so far. */
interface Seen {
  page: string;
  all: string;
}

/**
 * Fills script arguments: `$id` references, `{{vars}}`, `$match` (the first
 * capture group of a pattern in the latest page, or anywhere in the task with
 * `in: 'all'`, e.g. in earlier notes) and `$join` (concatenates its parts).
 */
function fill(value: unknown, seen: Seen, vars: Record<string, string>): unknown {
  if (typeof value === 'string')
    return value.replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name] ?? '');
  if (Array.isArray(value)) return value.map((inner) => fill(inner, seen, vars));
  if (value && typeof value === 'object' && '$id' in value) {
    const id = resolveId(seen.page, value as { $id: string; then?: string });
    // An unknown element: send an ID that can't exist, so the failure shows.
    return id ?? 999_999;
  }
  if (value && typeof value === 'object' && '$match' in value) {
    const { $match, in: where } = value as { $match: string; in?: 'page' | 'all' };
    const match = new RegExp($match).exec(where === 'all' ? seen.all : seen.page);
    // Nothing found: an empty value, so a wrong result shows up in the checks.
    return match?.[1] ?? '';
  }
  if (value && typeof value === 'object' && '$number' in value) {
    return Number(fill((value as { $number: unknown }).$number, seen, vars));
  }
  if (value && typeof value === 'object' && '$join' in value) {
    return (value as { $join: unknown[] }).$join.map((part) => fill(part, seen, vars)).join('');
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, fill(inner, seen, vars)]),
    );
  }
  return value;
}

/**
 * Agent tasks: finds the task by its prompt (the latest user message that is
 * one), counts the tool steps taken since, and plays the next script step.
 */
function scriptedStep(body: ChatRequest, vars: Record<string, string>): Reply | null {
  const prompts = new Map(ALL_SCRIPTS.map((task) => [task.prompt, task.script]));
  let start = -1;
  let script: ScriptStep[] | undefined;
  let prompt = '';
  body.messages.forEach((message, index) => {
    // The request is the message's first part; Tabnaut may add a note after it.
    const first = Array.isArray(message.content)
      ? (message.content[0] as { text?: string } | undefined)?.text
      : message.content;
    if (message.role === 'user' && typeof first === 'string' && prompts.has(first)) {
      start = index;
      script = prompts.get(first);
      prompt = first;
    }
  });
  if (!script) return null;
  const after = body.messages.slice(start + 1);
  // Plan ticks aren't script steps.
  const progressCalls = (message: (typeof after)[number]) =>
    JSON.stringify(message.tool_calls ?? []).includes('"plan_progress"');
  const taken = after.filter(
    (message) =>
      message.role === 'assistant' && message.tool_calls?.length && !progressCalls(message),
  ).length;
  const step = script[taken];
  if (!step) return { text: 'All done.' };
  // With an approved plan, tick every step off before finishing.
  if (step.tool === 'done' && body.tools?.some((tool) => tool.function?.name === 'plan_progress')) {
    const request = contentText(body.messages[start]?.content);
    const planned = request.split('approved.')[1]?.match(/(?:\\n|\n)\d+\. /g)?.length ?? 0;
    const ticked = after.filter(
      (message) => message.role === 'assistant' && progressCalls(message),
    ).length;
    if (ticked < planned) {
      return {
        toolCalls: [call('plan_progress', { step: ticked + 1, status: 'done' }, 100 + ticked)],
      };
    }
  }
  const page = [...after]
    .reverse()
    .map((message) => contentText(message.content))
    .find((text) => text.includes('page_content'));
  // Tool-call arguments (such as notes) are part of what the task has seen.
  const all = after
    .map(
      (message) => `${contentText(message.content)}\n${JSON.stringify(message.tool_calls ?? [])}`,
    )
    .join('\n')
    .replace(/\\"/g, '"');
  const seen = { page: page ?? '', all };
  const calls = [
    call(step.tool, fill(step.args, seen, vars), taken),
    ...(step.with ?? []).map((extra, index) =>
      call(extra.tool, fill(extra.args, seen, vars), taken * 10 + index + 1),
    ),
  ];
  return {
    toolCalls: calls,
    ...(step.delayMs ? { delayMs: step.delayMs } : {}),
    ...(step.fault ? { fault: { key: `${prompt}#${taken}`, fault: step.fault } } : {}),
  };
}

/**
 * Scripted behaviour: play agent task scripts, call `get_launch_code` when
 * offered (the connection test), call `read_page` when asked about "this
 * page", and answer from tool results.
 */
function reply(body: ChatRequest, vars: Record<string, string> = {}): Reply {
  // Planning: read the page once, then propose a plan.
  if (body.tools?.some((tool) => tool.function?.name === 'propose_plan')) {
    const read = body.messages.some((message) => message.role === 'tool');
    return read
      ? { toolCalls: [call('propose_plan', { steps: MOCK_PLAN }, 1)] }
      : { toolCalls: [call('read_page', { mode: 'elements' }, 0)] };
  }
  const scripted = scriptedStep(body, vars);
  if (scripted) return scripted;
  const tools = new Set(body.tools?.map((tool) => tool.function?.name));
  const toolResult = body.messages.findLast((m) => m.role === 'tool');
  const said = lastUserText(body);
  if (toolResult) {
    const content = contentText(toolResult.content);
    if (content.includes('page_content')) {
      const title = /Page: ([^\n\\"]+)/.exec(content)?.[1] ?? 'unknown';
      return { text: `I read the page "${title}".` };
    }
    if (content.includes('Allow')) return { text: 'Please allow Tabnaut on this site first.' };
    return { text: 'The launch code is TABNAUT-42.' };
  }
  if (tools.has('get_launch_code')) {
    return { toolCalls: [call('get_launch_code', { mission: 'apollo' })] };
  }
  if (tools.has('read_page') && /this page/i.test(said)) {
    return { toolCalls: [call('read_page', { mode: 'elements' })] };
  }
  if (said.includes('"ready"')) return { text: 'ready' };
  return { text: `Hello from the mock model. You said: ${said}` };
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

const call = (name: string, input: unknown, step = 0): ToolCall => ({
  id: `call_${name}_${step}`,
  type: 'function',
  function: { name, arguments: JSON.stringify(input) },
});
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function chatCompletion(
  res: ServerResponse,
  body: ChatRequest,
  vars: Record<string, string>,
  pace: MockLlmServer['pace'],
  faults: Map<string, number>,
) {
  const { text, toolCalls, delayMs = pace.delayMs, fault } = reply(body, vars);
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  const base = { id: 'chatcmpl-mock', created: 0, model: body.model };

  if (fault && fault.fault === 'stall' && !faults.has(fault.key)) {
    // Start the stream, then say nothing more (an overloaded or crashed server).
    faults.set(fault.key, 1);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(
      `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`,
    );
    return;
  }
  if (fault && fault.fault !== 'stall' && (faults.get(fault.key) ?? 0) < fault.fault.times) {
    faults.set(fault.key, (faults.get(fault.key) ?? 0) + 1);
    // A short Retry-After keeps the SDK's own retries quick.
    res.setHeader('retry-after-ms', '50');
    send(res, fault.fault.status, { error: { message: 'Rate limit reached for mock-model.' } });
    return;
  }

  if (!body.stream) {
    send(res, 200, {
      ...base,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: toolCalls
            ? { role: 'assistant', content: null, tool_calls: toolCalls }
            : { role: 'assistant', content: text },
          finish_reason: toolCalls ? 'tool_calls' : 'stop',
        },
      ],
      usage,
    });
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = (delta: unknown, finish: string | null) =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.write(chunk({ role: 'assistant', content: '' }, null));
  if (toolCalls) {
    res.write(
      chunk({ tool_calls: toolCalls.map((toolCall, index) => ({ index, ...toolCall })) }, null),
    );
    res.write(chunk({}, 'tool_calls'));
  } else {
    // Stream word by word so the panel really renders partial text.
    for (const word of (text ?? '').split(/(?<= )/)) res.write(chunk({ content: word }, null));
    res.write(chunk({}, 'stop'));
  }
  res.write(
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
}

async function readBody(req: IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

export async function startMockLlmServer(): Promise<MockLlmServer> {
  const requests: MockLlmServer['requests'] = [];
  const vars: Record<string, string> = {};
  const pace = { delayMs: 0 };
  /** How often each faulty step has failed so far. */
  const faults = new Map<string, number>();

  const server = createServer(async (req, res) => {
    // Allow requests from extension pages (what OLLAMA_ORIGINS does for Ollama).
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return send(res, 204);

    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/v1/models') {
      requests.push({ method: 'GET', path });
      return send(res, 200, { object: 'list', data: MOCK_MODELS.map((id) => ({ id })) });
    }
    if (req.method === 'POST' && path === '/v1/chat/completions') {
      const body = JSON.parse(await readBody(req)) as ChatRequest;
      requests.push({ method: 'POST', path, body });
      return chatCompletion(res, body, vars, pace, faults);
    }
    send(res, 404, { error: { message: `No route for ${req.method} ${path}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    baseURL: `${origin}/v1`,
    requests,
    vars,
    pace,
    close: () =>
      new Promise((resolve) => {
        // A stalled stream would otherwise keep the server open.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
