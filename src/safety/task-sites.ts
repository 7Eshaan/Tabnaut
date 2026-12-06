/**
 * Site sets: the sites one task may use. The panel starts each task with the
 * site it starts on, and the user adds others (or chooses any site). Anything
 * outside the set is refused in code, whatever the page or the model says:
 * opening it, a link or a form that leads there, and frames from it, which
 * aren't read at all. See ADR 0027.
 *
 * A site here is a host name without "www.", plus the port when the address
 * names one. Every name for this computer (localhost, 127.x.x.x, [::1],
 * *.localhost) is "localhost", so `localhost:3000` and `127.0.0.1:3000` are
 * one site, while two local servers on different ports are two.
 */
import type { ActionFacts } from '@/perception/types';

/** The sites a task may use, or any site the user has allowed Tabnaut on. */
export type SiteSet = readonly string[] | 'any';

/** Most sites one task may list (they're typed in by hand). */
export const MAX_TASK_SITES = 20;

function isLoopback(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127(\.\d{1,3}){3}$/.test(host) ||
    host === '[::1]' ||
    host === '::1'
  );
}

/** The site of a web address, or null for anything that isn't a web page (about:, data:...). */
export function siteOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  let host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  host = isLoopback(host) ? 'localhost' : host.replace(/^www\./, '');
  return parsed.port ? `${host}:${parsed.port}` : host;
}

/**
 * A site the user typed in: a host name ("docs.github.com"), an address
 * ("https://docs.github.com/en"), or a local server ("localhost:5173").
 * Null when it isn't one.
 */
export function parseSite(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  // A name with a dot, an IP address, or this computer: "github" alone is most likely a typo.
  if (!host.includes('.') && !isLoopback(host) && !host.startsWith('[')) return null;
  return siteOf(parsed.href);
}

/** Whether a task with this set may use `url`. Addresses that aren't web pages have no site to check. */
export function allows(set: SiteSet, url: string): boolean {
  if (set === 'any') return true;
  const site = siteOf(url);
  return site === null || set.includes(site);
}

/** The set in words, for the model and the user. */
export function describeSites(set: SiteSet): string {
  return set === 'any' ? 'any site the user allows' : set.join(', ') || 'none';
}

/** What the model is told when a task may use only some sites (none for any site). */
export function sitesNote(set: SiteSet): string | null {
  if (set === 'any') return null;
  return `This task may use only these sites: ${describeSites(set)}. Tabnaut refuses anything else: opening another site, links and forms that lead to one, and frames from one, which aren't read. If the task needs another site, ask the user to add it to the task in the panel.`;
}

const ASK = 'Carry on with the task’s sites, or ask the user to add it to the task in the panel.';

/** The tool result when the task would open `url`, which is outside its sites. */
export function refuseAddress(url: string, set: SiteSet): string | null {
  if (allows(set, url)) return null;
  return `Refused: ${siteOf(url)} isn't one of this task's sites (${describeSites(set)}), so Tabnaut won't open it. ${ASK}`;
}

/** The tool result when going back landed outside the task's sites (Tabnaut goes forward again). */
export function refuseBack(url: string, set: SiteSet): string | null {
  if (allows(set, url)) return null;
  return `Refused: the page before is on ${siteOf(url)}, which isn't one of this task's sites (${describeSites(set)}), so Tabnaut went forward again without reading it. ${ASK}`;
}

/** The error when the tab is on a page outside the task's sites (a redirect, or a link the page followed). */
export function outsidePage(url: string, set: SiteSet): string | null {
  if (allows(set, url)) return null;
  return `The tab is on ${siteOf(url)}, which isn't one of this task's sites (${describeSites(set)}). Tabnaut won't read it or act on it. Go back, open one of the task's sites, or ask the user to add ${siteOf(url)} to the task in the panel.`;
}

/**
 * The tool result when a page action would leave the task's sites: the
 * element is in a frame from another site, the form sends to one, or the link
 * goes to one. Null when it stays within them.
 */
export function refuseAction(facts: ActionFacts, set: SiteSet): string | null {
  if (set === 'any') return null;
  const list = describeSites(set);
  if (!allows(set, facts.origin)) {
    return `Refused: this part of the page comes from ${siteOf(facts.origin)}, which isn't one of this task's sites (${list}).`;
  }
  if (facts.submit && !allows(set, facts.submit.action)) {
    return `Refused: this sends the form to ${siteOf(facts.submit.action)}, which isn't one of this task's sites (${list}). ${ASK}`;
  }
  if (facts.link && !allows(set, facts.link.href)) {
    return `Refused: this link goes to ${siteOf(facts.link.href)}, which isn't one of this task's sites (${list}). ${ASK}`;
  }
  return null;
}

/**
 * The sites a saved workflow uses: the ones it saved, or for a workflow saved
 * before site sets, where it starts and the addresses its steps open.
 */
export function workflowSites(workflow: {
  sites?: readonly string[] | undefined;
  startUrl: string;
  steps: ReadonlyArray<{ tool: string; input: Record<string, unknown> }>;
}): string[] {
  if (workflow.sites?.length) return [...workflow.sites];
  const urls = [
    workflow.startUrl,
    ...workflow.steps
      .filter((step) => step.tool === 'navigate' || step.tool === 'open_tab')
      .map((step) => String(step.input.url ?? '')),
  ];
  return unique(urls.map(siteOf));
}

/** Sites without repeats or blanks, in order. */
export function unique(sites: ReadonlyArray<string | null | undefined>): string[] {
  return [...new Set(sites.filter((site): site is string => Boolean(site)))];
}
