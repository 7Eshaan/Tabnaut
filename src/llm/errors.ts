import { APICallError } from 'ai';
import { isLoopback } from '@/page/site-access';
import type { ResolvedProvider } from '@/shared/providers';
import { ModelListError } from './list-models';
import { BlockedRequestError, ProviderTimeoutError } from './network-guard';

/** Turns provider and network failures into a sentence a user can act on. */
export function describeError(
  error: unknown,
  provider?: Pick<ResolvedProvider, 'id' | 'baseURL'>,
): string {
  if (error instanceof BlockedRequestError) return error.message;
  const timeout = causeOfType(error, ProviderTimeoutError);
  if (timeout) {
    return `${timeout.message} It may be overloaded, or a local server may have run out of memory.`;
  }

  const status = APICallError.isInstance(error)
    ? error.statusCode
    : error instanceof ModelListError
      ? error.status
      : undefined;

  if (status === 401 || status === 403) {
    return 'The provider rejected the API key. Check it in Settings.';
  }
  if (status === 404)
    return 'The provider could not find that model or endpoint. Check the model name and base URL.';
  if (status === 429) return 'The provider is rate-limiting requests. Wait a moment and try again.';
  if (status !== undefined && status >= 500)
    return `The provider had a server error (HTTP ${status}). Try again shortly.`;
  if (status !== undefined) {
    const detail = APICallError.isInstance(error) ? providerMessage(error.responseBody) : undefined;
    return `The provider returned HTTP ${status}${detail ? `: ${detail}` : '.'}`;
  }

  if (isNetworkError(error)) {
    const where = provider ? new URL(provider.baseURL).host : 'the provider';
    if (provider?.id === 'openai-compatible' && isLoopback(provider.baseURL)) {
      return `Couldn't reach ${where}. Check the server is running and allows requests from extensions (for Ollama, set OLLAMA_ORIGINS; for LM Studio, enable CORS).`;
    }
    if (provider?.id === 'openai-compatible') {
      return `Couldn't reach ${where}. Check the base URL, and in Settings choose Load models or Test connection, then Allow, so Tabnaut may reach it.`;
    }
    return `Couldn't reach ${where}. Check your connection.`;
  }

  if (error instanceof Error && error.name === 'AbortError') return 'Stopped.';
  return error instanceof Error ? error.message : String(error);
}

/** `error`, or the error it was caused by, if it is a `type` (providers may wrap errors). */
function causeOfType<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | undefined {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof type) return current;
    current = current.cause;
  }
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (APICallError.isInstance(error) && error.statusCode === undefined) return true;
  return error instanceof TypeError && /fetch|network/i.test(error.message);
}

function providerMessage(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const message =
      typeof parsed.error === 'object' ? parsed.error?.message : (parsed.error ?? parsed.message);
    return typeof message === 'string' ? message.slice(0, 300) : undefined;
  } catch {
    return body.slice(0, 300);
  }
}
