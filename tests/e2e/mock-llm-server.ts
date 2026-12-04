import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny OpenAI-compatible server for e2e tests, so the real provider code
 * path runs without API keys. It records every request it receives.
 */

interface ChatRequest {
  model: string;
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
  messages: Array<{ role: string; content: unknown }>;
}

export interface MockLlmServer {
  baseURL: string;
  origin: string;
  requests: Array<{ method: string; path: string; body?: ChatRequest }>;
  close(): Promise<void>;
}

export const MOCK_MODELS = ['mock-model', 'mock-model-large'];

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

/**
 * Scripted behaviour: call `get_launch_code` when offered (the connection
 * test), call `read_page` when asked about "this page", and answer from
 * tool results.
 */
function reply(body: ChatRequest): { text?: string; toolCall?: ToolCall } {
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
    return { toolCall: call('get_launch_code', { mission: 'apollo' }) };
  }
  if (tools.has('read_page') && /this page/i.test(said)) {
    return { toolCall: call('read_page', { mode: 'elements' }) };
  }
  if (said.includes('"ready"')) return { text: 'ready' };
  return { text: `Hello from the mock model. You said: ${said}` };
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

const call = (name: string, input: unknown): ToolCall => ({
  id: `call_${name}`,
  type: 'function',
  function: { name, arguments: JSON.stringify(input) },
});
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function chatCompletion(res: ServerResponse, body: ChatRequest) {
  const { text, toolCall } = reply(body);
  const base = { id: 'chatcmpl-mock', created: 0, model: body.model };

  if (!body.stream) {
    send(res, 200, {
      ...base,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: toolCall
            ? { role: 'assistant', content: null, tool_calls: [toolCall] }
            : { role: 'assistant', content: text },
          finish_reason: toolCall ? 'tool_calls' : 'stop',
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
  if (toolCall) {
    res.write(chunk({ tool_calls: [{ index: 0, ...toolCall }] }, null));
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
      return chatCompletion(res, body);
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
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
