import { describe, expect, it } from 'vitest';
import { describeError } from '@/llm/errors';
import {
  BlockedRequestError,
  createGuardedFetch,
  isWithinBase,
  ProviderTimeoutError,
} from '@/llm/network-guard';
import { recordingFetch } from './helpers';

describe('isWithinBase', () => {
  const base = 'https://api.example.com/v1';

  it('allows the base and paths below it', () => {
    expect(isWithinBase('https://api.example.com/v1', base)).toBe(true);
    expect(isWithinBase('https://api.example.com/v1/chat/completions', base)).toBe(true);
  });

  it('blocks other origins, schemes, ports and sibling paths', () => {
    for (const url of [
      'https://evil.example.com/v1/chat',
      'http://api.example.com/v1/chat',
      'https://api.example.com:8443/v1/chat',
      'https://api.example.com/v1-admin/keys',
      'https://api.example.com/other',
      'not a url',
    ]) {
      expect(isWithinBase(url, base), url).toBe(false);
    }
  });
});

describe('createGuardedFetch', () => {
  it('passes allowed requests through and refuses redirects', async () => {
    const { fetch, requests } = recordingFetch(() => new Response('ok'));
    const guarded = createGuardedFetch('https://api.example.com/v1', fetch);

    await guarded('https://api.example.com/v1/models', { method: 'GET' });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.redirect).toBe('error');
  });

  it('rejects anything outside the base without sending it', async () => {
    const { fetch, requests } = recordingFetch(() => new Response('ok'));
    const guarded = createGuardedFetch('https://api.example.com/v1', fetch);

    await expect(guarded(new URL('https://tracker.example.net/collect'))).rejects.toBeInstanceOf(
      BlockedRequestError,
    );
    expect(requests).toHaveLength(0);
  });
});

describe('stalled providers', () => {
  const timeouts = { firstByteMs: 200, idleMs: 60 };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const encode = (text: string) => new TextEncoder().encode(text);

  /** A fetch whose body sends `chunks` and then, unless `end`, never finishes. */
  function streaming(chunks: string[], end = false): typeof fetch {
    return async (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encode(chunk));
          if (end) controller.close();
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    };
  }

  async function readAll(response: Response): Promise<string> {
    return await response.text();
  }

  it('gives up when the stream goes quiet, with a clear error', async () => {
    const guarded = createGuardedFetch(
      'https://api.example.com/v1',
      streaming(['data: 1\n\n']),
      timeouts,
    );
    const response = await guarded('https://api.example.com/v1/chat');
    const started = Date.now();
    await expect(readAll(response)).rejects.toBeInstanceOf(ProviderTimeoutError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('gives up when the response never starts', async () => {
    const never: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const guarded = createGuardedFetch('https://api.example.com/v1', never, timeouts);
    const error = await guarded('https://api.example.com/v1/chat').catch((caught) => caught);
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    // Named so the AI SDK passes it on without wrapping or retrying it.
    expect((error as Error).name).toBe('TimeoutError');
    expect(describeError(error)).toMatch(/stopped responding/);
  });

  it("doesn't count time the reader spends elsewhere (a step waiting for the user)", async () => {
    const guarded = createGuardedFetch(
      'https://api.example.com/v1',
      streaming(['one ', 'two'], true),
      timeouts,
    );
    const response = await guarded('https://api.example.com/v1/chat');
    await sleep(timeouts.idleMs * 3);
    expect(await readAll(response)).toBe('one two');
  });

  it('leaves stopping to the caller: a stopped request is an ordinary abort', async () => {
    const stop = new AbortController();
    const guarded = createGuardedFetch('https://api.example.com/v1', streaming(['x']), timeouts);
    const response = await guarded('https://api.example.com/v1/chat', { signal: stop.signal });
    stop.abort();
    const error = await readAll(response).catch((caught) => caught);
    expect(error).not.toBeInstanceOf(ProviderTimeoutError);
  });
});
