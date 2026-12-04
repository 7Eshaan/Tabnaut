import { MockLanguageModelV4 } from 'ai/test';

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect?: RequestRedirect;
}

/** A fetch that records requests and answers with the given response. */
export function recordingFetch(respond: (request: RecordedRequest) => Response) {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    const request = { url, method: init?.method ?? 'GET', headers, body, redirect: init?.redirect };
    requests.push(request);
    return respond(request);
  };
  return { fetch, requests };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const usage = {
  inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};

type StreamPart = Record<string, unknown> & { type: string };

function stream(parts: StreamPart[]) {
  return {
    stream: new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

/** A mock model that streams the given text in pieces. */
export function textModel(...pieces: string[]) {
  return new MockLanguageModelV4({
    // biome-ignore lint/suspicious/noExplicitAny: test double for the provider stream protocol
    doStream: async (): Promise<any> =>
      stream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        ...pieces.map((delta) => ({ type: 'text-delta', id: 't', delta })),
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
      ]),
  });
}

/**
 * A mock model that calls `toolName` on its first turn and replies with the
 * tool's output on its second, like a well-behaved real model.
 */
export function toolCallingModel(toolName: string, input: unknown) {
  let turn = 0;
  return new MockLanguageModelV4({
    // biome-ignore lint/suspicious/noExplicitAny: test double for the provider generate protocol
    doGenerate: async (options): Promise<any> => {
      turn += 1;
      if (turn === 1) {
        return {
          content: [
            { type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(input) },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool_use' },
          usage,
          warnings: [],
        };
      }
      const toolMessage = options.prompt.find((message) => message.role === 'tool');
      return {
        content: [{ type: 'text', text: `Result: ${JSON.stringify(toolMessage?.content)}` }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage,
        warnings: [],
      };
    },
  });
}

/** A mock model whose non-streaming reply is `text`. */
export function replyModel(text: string) {
  return new MockLanguageModelV4({
    // biome-ignore lint/suspicious/noExplicitAny: test double for the provider generate protocol
    doGenerate: async (): Promise<any> => ({
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }),
  });
}
