/**
 * Decides, in code, which steps need the user's go-ahead. The model can't
 * talk its way past this: the decision comes from what the page's markup says
 * the action will do (see `perception/facts.ts`), the user's settings, and
 * where data came from, never from the model's own description of a step.
 */
import type { ActionFacts, PageAction } from '@/perception/types';

export type RiskKind =
  | 'purchase'
  | 'delete'
  | 'publish'
  | 'account'
  | 'download'
  | 'submit'
  | 'data'
  | 'secret'
  | 'every';

export interface Verdict {
  decision: 'allow' | 'confirm' | 'block';
  kind?: RiskKind;
  /** Why Tabnaut is asking (or refusing), for the user. */
  reason: string;
  /** Specifics, such as what a form sends and to which site. */
  details: string[];
}

export type ApprovalMode = 'risky' | 'every';

export interface PolicyContext {
  approval: ApprovalMode;
}

/** What the panel shows when a step needs the user's go-ahead. */
export interface ConfirmRequest {
  /** The step, as in the step log: `Click button "Place order"`. */
  step: string;
  /** The site the step happens on. */
  site: string;
  kind: RiskKind;
  reason: string;
  details: string[];
}

export const ALLOW: Verdict = { decision: 'allow', reason: '', details: [] };

/** Words in a button's or link's name that mark a step as hard to undo. */
const RISKY_NAMES: ReadonlyArray<readonly [RiskKind, RegExp, string]> = [
  [
    'purchase',
    /\b(buy|purchase|pay|payment|checkout|check out|place (?:my |your |the )?order|order now|complete (?:my |your |the )?(?:order|purchase)|confirm (?:order|purchase|payment)|subscribe|upgrade|donate|add funds|top up|book now|reserve)\b/i,
    'This looks like a purchase or payment.',
  ],
  [
    'delete',
    /\b(delete|remove|erase|discard|destroy|deactivate|close (?:my |your )?account|cancel (?:my |your |the )?(?:order|subscription|account|membership|booking|plan)|unsubscribe|empty (?:the )?trash|clear (?:all|history|data))\b/i,
    'This looks like it deletes or cancels something.',
  ],
  [
    'publish',
    /\b(send|post|publish|reply|comment|share|tweet|invite|submit (?:review|comment|post))\b/i,
    'This looks like it sends or publishes something.',
  ],
  [
    'account',
    /\b(authori[sz]e|grant|allow access|connect (?:account|app)|link (?:account|card|bank)|transfer|withdraw|change (?:password|email)|approve)\b|^allow$/i,
    'This changes account access or moves money.',
  ],
  ['download', /\b(download|install)\b/i, 'This downloads a file.'],
];

/** Links to these file types download (and may run) something. */
const DOWNLOAD_FILE =
  /\.(exe|msi|dmg|pkg|app|apk|deb|rpm|appimage|sh|bat|cmd|ps1|jar|crx|xpi|zip|7z|rar|tar|gz|iso)$/i;

const KIND_ORDER: RiskKind[] = [
  'secret',
  'purchase',
  'delete',
  'account',
  'publish',
  'data',
  'download',
  'submit',
  'every',
];

/** The quoted name in `button "Place order"`. */
function nameOf(target: string | undefined): string {
  return /"(.*)"$/.exec(target ?? '')?.[1] ?? '';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/** The risk a control's name suggests, if any. */
export function riskFromName(name: string): { kind: RiskKind; reason: string } | null {
  for (const [kind, pattern, reason] of RISKY_NAMES) {
    if (pattern.test(name)) return { kind, reason };
  }
  return null;
}

/** Whether the action activates its element (a click, or Enter/Space on it). */
function activates(action: PageAction): boolean {
  if (action.type === 'click') return true;
  return action.type === 'press_key' && /^(enter|return|space| )$/i.test(action.key.trim());
}

/** Picks the stricter of two verdicts, keeping the details of both. */
export function stricter(a: Verdict, b: Verdict): Verdict {
  const rank = { allow: 0, confirm: 1, block: 2 } as const;
  let first: Verdict;
  let second: Verdict;
  if (rank[a.decision] !== rank[b.decision]) {
    [first, second] = rank[a.decision] > rank[b.decision] ? [a, b] : [b, a];
  } else if (a.decision === 'allow') {
    return a;
  } else {
    // Same level: lead with the more serious kind.
    const order = (verdict: Verdict) => KIND_ORDER.indexOf(verdict.kind ?? 'every');
    [first, second] = order(a) <= order(b) ? [a, b] : [b, a];
  }
  const extra = second.details.filter((line) => !first.details.includes(line));
  return { ...first, details: [...first.details, ...extra] };
}

/** Whether `action`, with these facts from the page, can go ahead. */
export function assessAction(
  action: PageAction,
  facts: ActionFacts,
  context: PolicyContext,
): Verdict {
  if (action.type === 'type' && facts.field?.secret) {
    return {
      decision: 'block',
      kind: 'secret',
      reason: 'Tabnaut never types passwords, payment details or one-time codes.',
      details: [],
    };
  }

  let verdict = ALLOW;
  const named = activates(action) ? riskFromName(nameOf(facts.target)) : null;

  if (facts.submit) {
    const form = facts.submit;
    const targetOrigin = originOf(form.action);
    const crossSite = targetOrigin !== '' && targetOrigin !== facts.origin;
    const details = [
      form.fields.length ? `Sends: ${form.fields.join(', ')}` : 'Sends the form',
      crossSite
        ? `To: ${hostOf(form.action)} (a different site from this page)`
        : `To: ${hostOf(form.action)}`,
    ];
    if (form.password) details.push('Includes a password you entered');
    if (!form.search || form.password || crossSite || named) {
      verdict = {
        decision: 'confirm',
        kind: named?.kind ?? 'submit',
        reason: named?.reason ?? 'This submits a form.',
        details,
      };
    }
  } else if (facts.link && activates(action)) {
    const { href, download } = facts.link;
    if (download || DOWNLOAD_FILE.test(pathOf(href))) {
      verdict = {
        decision: 'confirm',
        kind: 'download',
        reason: 'This downloads a file.',
        details: [`File: ${href}`],
      };
    } else if (named && named.kind !== 'download') {
      verdict = { decision: 'confirm', ...named, details: [`Opens: ${hostOf(href)}`] };
    }
  } else if (named) {
    verdict = { decision: 'confirm', ...named, details: [] };
  }

  if (verdict.decision === 'allow' && context.approval === 'every' && action.type !== 'scroll') {
    return {
      decision: 'confirm',
      kind: 'every',
      reason: 'You asked Tabnaut to check every step.',
      details: [],
    };
  }
  return verdict;
}

/** Whether opening `url` can go ahead (data in the address is checked separately). */
export function assessNavigate(url: string, context: PolicyContext): Verdict {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { decision: 'block', reason: `"${url}" isn't a valid web address.`, details: [] };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      decision: 'block',
      reason: 'Only http and https addresses can be opened.',
      details: [],
    };
  }
  if (parsed.username || parsed.password) {
    return {
      decision: 'block',
      kind: 'secret',
      reason: 'Tabnaut doesn’t open addresses with a user name or password in them.',
      details: [],
    };
  }
  if (DOWNLOAD_FILE.test(parsed.pathname)) {
    return {
      decision: 'confirm',
      kind: 'download',
      reason: 'This downloads a file.',
      details: [`File: ${parsed.href}`],
    };
  }
  if (context.approval === 'every') {
    return {
      decision: 'confirm',
      kind: 'every',
      reason: 'You asked Tabnaut to check every step.',
      details: [`Opens: ${parsed.host}`],
    };
  }
  return ALLOW;
}

/** A site tool (WebMCP) as the policy sees it. */
export interface SiteToolFacts {
  name: string;
  title?: string;
  description: string;
  /** The site says the tool only reads. */
  readOnly: boolean;
}

/**
 * Whether calling a site's own script tool can go ahead. A tool the site marks
 * read-only runs without asking, unless its name says otherwise: the hint comes
 * from the site, so it can only spare the user questions about that site's own
 * tools. Data from other sites in the arguments is checked separately.
 */
export function assessSiteTool(
  tool: SiteToolFacts,
  args: string[],
  context: PolicyContext,
): Verdict {
  const named = riskFromName(`${tool.name.replace(/[_.-]+/g, ' ')} ${tool.title ?? ''}`);
  const about = tool.description
    ? [
        `The site describes it as: “${tool.description.length > 150 ? `${tool.description.slice(0, 149)}…` : tool.description}”`,
      ]
    : [];
  const details = [`Tool: ${tool.name}`, ...args, ...about];
  if (named) return { decision: 'confirm', ...named, details };
  if (!tool.readOnly) {
    return {
      decision: 'confirm',
      kind: 'submit',
      reason: 'This runs an action the site offers to agents, which may change something there.',
      details,
    };
  }
  if (context.approval === 'every') {
    return {
      decision: 'confirm',
      kind: 'every',
      reason: 'You asked Tabnaut to check every step.',
      details,
    };
  }
  return ALLOW;
}
