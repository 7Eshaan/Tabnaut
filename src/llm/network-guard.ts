/**
 * Every request to a model provider goes through this fetch. It refuses any
 * URL outside the provider's base URL, so a bug or a malicious redirect can't
 * send conversation data somewhere the user didn't choose.
 */

export class BlockedRequestError extends Error {
  constructor(readonly url: string) {
    super(`Blocked a request to ${url}: it is outside the configured provider`);
    this.name = 'BlockedRequestError';
  }
}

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
): typeof fetch {
  return (input, init) => {
    const url = requestUrl(input);
    if (!isWithinBase(url, baseURL)) {
      return Promise.reject(new BlockedRequestError(url));
    }
    // Never follow redirects: a redirect could leave the allowed origin.
    return baseFetch(input, { ...init, redirect: 'error' });
  };
}
