/**
 * Every request to a model provider goes through this fetch. It refuses any
 * URL outside the provider's base URL, so a bug or a malicious redirect can't
 * send conversation data somewhere the user didn't choose. It also gives up on
 * a provider that stops answering, so a stalled stream can't hang a task.
 */

export class BlockedRequestError extends Error {
  constructor(readonly url: string) {
    super(`Blocked a request to ${url}: it is outside the configured provider`);
    this.name = 'BlockedRequestError';
  }
}

/**
 * The provider went quiet for too long. Named `TimeoutError` so the AI SDK
 * passes it on as it is, without wrapping or retrying it.
 */
export class ProviderTimeoutError extends Error {
  constructor(readonly seconds: number) {
    super(`The provider stopped responding (nothing for ${seconds} seconds).`);
    this.name = 'TimeoutError';
  }
}

export interface Timeouts {
  /** Waiting for the response to start. Long: a local model may read a big prompt first. */
  firstByteMs: number;
  /** Between pieces of the response, once it has started. */
  idleMs: number;
}

/** E2E builds use short limits, so the stalled-stream test runs in seconds. */
export const TIMEOUTS: Timeouts =
  import.meta.env?.MODE === 'e2e'
    ? { firstByteMs: 8_000, idleMs: 3_000 }
    : { firstByteMs: 300_000, idleMs: 90_000 };

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function isWithinBase(url: string, baseURL: string): boolean {
  let target: URL;
  let base: URL;
  try {
    target = new URL(url);
    base = new URL(baseURL);
  } catch {
    return false;
  }
  if (target.origin !== base.origin) return false;
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return target.pathname === base.pathname || target.pathname.startsWith(basePath);
}

export function createGuardedFetch(
  baseURL: string,
  baseFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  timeouts: Timeouts = TIMEOUTS,
): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    if (!isWithinBase(url, baseURL)) throw new BlockedRequestError(url);

    // The timer is on the network, not on the task: waiting for the user to
    // confirm a step doesn't count, only silence from the provider.
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new ProviderTimeoutError(Math.round(ms / 1000))), ms);
    };
    const signal = init?.signal ? AbortSignal.any([init.signal, idle.signal]) : idle.signal;
    init?.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
    arm(timeouts.firstByteMs);
    let response: Response;
    try {
      // Never follow redirects: a redirect could leave the allowed origin.
      response = await baseFetch(input, { ...init, signal, redirect: 'error' });
    } catch (error) {
      clearTimeout(timer);
      throw idle.signal.aborted ? idle.signal.reason : error;
    }
    if (!response.body) {
      clearTimeout(timer);
      return response;
    }
    arm(timeouts.idleMs);
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>(
        {
          transform(chunk, controller) {
            arm(timeouts.idleMs);
            controller.enqueue(chunk);
          },
          flush() {
            clearTimeout(timer);
          },
        },
        undefined,
        // Read the network as fast as it arrives, even while the reader is busy
        // (running a tool), so only the provider's silence trips the timer.
        { highWaterMark: Number.POSITIVE_INFINITY },
      ),
      { signal: idle.signal },
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
