/**
 * Per-site access. Tabnaut asks for no host permissions at install; the user
 * grants each site from the panel (`optional_host_permissions`). Browser
 * pages and store pages can never be read, whatever the user grants.
 */

export type PageAccess =
  | { state: 'no-tab' }
  | { state: 'restricted'; tabId: number; url: string; host: string; reason: string }
  | { state: 'needs-permission'; tabId: number; url: string; host: string }
  | { state: 'allowed'; tabId: number; url: string; host: string };

export type BrowserName = 'chrome' | 'firefox';

/** The match pattern for a page's site, e.g. `https://example.com/*` (all ports). */
export function originPattern(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

/**
 * The site a refusal applies to: the host name, except that every name for
 * this computer (localhost, 127.x.x.x, [::1], *.localhost) is one site, since
 * they reach the same servers. Ports don't count, as with permissions.
 */
export function siteKey(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
  const loopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127(\.\d{1,3}){3}$/.test(host) ||
    host === '[::1]' ||
    host === '::1';
  return loopback ? 'this computer (localhost)' : host;
}

/** Whether a URL points at this computer (any of its names). */
export function isLoopback(url: string): boolean {
  return siteKey(url) === 'this computer (localhost)';
}

/**
 * The permission an OpenAI-compatible provider's address needs. Servers on the
 * internet may not send CORS headers (NVIDIA's API catalog doesn't), and an
 * extension page gets past CORS only for origins it holds a permission for.
 * Local servers are left to their own settings (OLLAMA_ORIGINS, LM Studio's
 * CORS switch), as the README says. Anthropic, OpenAI and Google allow
 * browser requests already.
 */
export function providerAccessPattern(id: string, baseURL: string): string | null {
  if (id !== 'openai-compatible' || isLoopback(baseURL)) return null;
  return originPattern(baseURL);
}

export function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.protocol.replace(':', '');
  } catch {
    return url;
  }
}

/** Store pages that browsers never let extensions script. */
const PROTECTED_HOSTS: Record<BrowserName, RegExp[]> = {
  chrome: [/^chromewebstore\.google\.com$/, /^chrome\.google\.com$/],
  firefox: [/^addons\.mozilla\.org$/, /^accounts-static\.cdn\.mozilla\.net$/],
};

/** Why a page can't be read at all, or null if it can be with permission. */
export function restrictedReason(url: string, browserName: BrowserName): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'This tab has no web page.';
  }
  if (parsed.protocol === 'file:') return 'Tabnaut can’t read local files.';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Browsers don’t let extensions read their own pages.';
  }
  if (PROTECTED_HOSTS[browserName].some((pattern) => pattern.test(parsed.hostname))) {
    return 'The browser doesn’t let extensions read its add-on store.';
  }
  return null;
}

export interface TabLike {
  id?: number;
  url?: string;
}

export interface PermissionsApi {
  contains(permissions: { origins: string[] }): Promise<boolean>;
}

export async function accessFor(
  tab: TabLike | undefined,
  browserName: BrowserName,
  permissions: PermissionsApi,
): Promise<PageAccess> {
  if (tab?.id === undefined || !tab.url) return { state: 'no-tab' };
  const { id: tabId, url } = tab;
  const host = hostOf(url);
  const reason = restrictedReason(url, browserName);
  if (reason) return { state: 'restricted', tabId, url, host, reason };
  const pattern = originPattern(url) as string;
  return (await permissions.contains({ origins: [pattern] }))
    ? { state: 'allowed', tabId, url, host }
    : { state: 'needs-permission', tabId, url, host };
}

/**
 * Asks the user to let Tabnaut read this site. Call it straight from a click
 * handler, before any `await`: Firefox only shows the prompt during a user
 * gesture.
 */
export function requestSiteAccess(url: string): Promise<boolean> {
  const pattern = originPattern(url);
  if (!pattern) return Promise.resolve(false);
  return browser.permissions.request({ origins: [pattern] });
}

export const ALL_SITES = '<all_urls>';

/** Screenshots need access to all sites in both browsers (`tabs.captureVisibleTab`). */
export function hasAllSitesAccess(): Promise<boolean> {
  return browser.permissions.contains({ origins: [ALL_SITES] });
}

/** Like `requestSiteAccess`, call it straight from a click handler. */
export function requestAllSitesAccess(): Promise<boolean> {
  return browser.permissions.request({ origins: [ALL_SITES] });
}

/**
 * Gives up access to all sites. Afterwards Tabnaut asks site by site again
 * (the browser decides whether sites allowed one at a time before stay
 * allowed).
 */
export function removeAllSitesAccess(): Promise<boolean> {
  return browser.permissions.remove({ origins: [ALL_SITES] });
}

/** Calls `onChange` whenever Tabnaut gains or loses a permission. */
export function watchPermissions(onChange: () => void): () => void {
  browser.permissions.onAdded.addListener(onChange);
  browser.permissions.onRemoved.addListener(onChange);
  return () => {
    browser.permissions.onAdded.removeListener(onChange);
    browser.permissions.onRemoved.removeListener(onChange);
  };
}
