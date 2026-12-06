/**
 * Decides, in code, which steps need the user's go-ahead. The model can't
 * talk its way past this: the decision comes from what the page's markup says
 * the action will do (see `perception/facts.ts`), the user's settings, and
 * where data came from, never from the model's own description of a step.
 */
import { parseKeyChord } from '@/perception/keys';
import type { ActionFacts, PageAction } from '@/perception/types';
import { DOWNLOAD_FILE, dropRisk, nameOf, type RiskKind, riskFromName } from './names';

export { type RiskKind, riskFromName } from './names';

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

const KIND_ORDER: RiskKind[] = [
  'secret',
  'purchase',
  'delete',
  'account',
  'publish',
  'effects',
  'data',
  'download',
  'submit',
  'every',
];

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

/**
 * Whether the action activates its element: a click, or Enter or Space on it.
 * Modifier keys don't change that: Shift+Space still presses a button, and
 * pages' own key handlers often act on Ctrl+Enter.
 */
function activates(action: PageAction): boolean {
  // A right click opens a menu; a middle click opens a link in a new tab, as a click would.
  if (action.type === 'click') return action.button !== 'right';
  if (action.type !== 'press_key') return false;
  const key = parseKeyChord(action.key)?.key.key;
  return key === 'Enter' || key === ' ';
}

/** Steps that only look (hover, scroll) or that the user does themselves (choosing a file). */
const NOT_CHECKED_EVERY_STEP = new Set<PageAction['type']>(['scroll', 'hover', 'upload']);

/** The refusal for a check that the visitor is a person. */
export const HUMAN_CHECK_REASON =
  'This is a check that you’re a person (a CAPTCHA). Tabnaut leaves those to you: ask the user to complete it on the page, then carry on.';

/** Ctrl+Enter or Cmd+Enter: "send" in many web apps, through the page's own key handlers. */
function sendsByShortcut(action: PageAction): boolean {
  if (action.type !== 'press_key') return false;
  const chord = parseKeyChord(action.key);
  return chord?.key.key === 'Enter' && (chord.ctrl || chord.meta);
}

/** Whether the action puts text into a field: typing, or a key press that types or pastes. */
function entersText(action: PageAction, facts: ActionFacts): boolean {
  return action.type === 'type' || facts.pressed === 'text' || facts.pressed === 'paste';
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
  if (entersText(action, facts) && facts.field?.secret) {
    return {
      decision: 'block',
      kind: 'secret',
      reason: 'Tabnaut never types passwords, payment details or one-time codes.',
      details: [],
    };
  }

  // Getting past a CAPTCHA is the user's call; looking at one or scrolling past it is fine.
  if (facts.humanCheck && action.type !== 'scroll' && action.type !== 'hover') {
    return { decision: 'block', kind: 'account', reason: HUMAN_CHECK_REASON, details: [] };
  }

  let verdict = ALLOW;
  // The name the model saw (the accessible name), or failing that the short one in messages.
  // A box ticked in a form ("Subscribe to the newsletter") only sets a value; sending is checked.
  const named =
    activates(action) && !facts.formValue
      ? (riskFromName(facts.name ?? '') ?? riskFromName(nameOf(facts.target)))
      : null;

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
  } else if (action.type === 'drag' && facts.drop) {
    const risk = dropRisk(facts.drop);
    if (risk) verdict = { decision: 'confirm', ...risk, details: [] };
  }

  if (verdict.decision === 'allow' && facts.pressed === 'paste') {
    verdict = {
      decision: 'confirm',
      kind: 'data',
      reason: 'This pastes whatever is on your clipboard into the page.',
      details: [],
    };
  }
  if (verdict.decision === 'allow' && sendsByShortcut(action) && !facts.submit?.search) {
    verdict = {
      decision: 'confirm',
      kind: 'publish',
      reason: 'Ctrl+Enter (or Cmd+Enter) often sends a message or a form.',
      details: [],
    };
  }

  if (
    verdict.decision === 'allow' &&
    context.approval === 'every' &&
    !NOT_CHECKED_EVERY_STEP.has(action.type)
  ) {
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
  /** The site says it has real-world effects (`consequentialHint`): it always asks. */
  consequential?: boolean;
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
  // The stricter of the site's hints wins.
  if (tool.consequential) {
    return {
      decision: 'confirm',
      kind: 'effects',
      reason:
        'The site says this action has real-world effects that may be hard to undo, such as a booking or a payment.',
      details,
    };
  }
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

/** A dialog the page opened, as the policy sees it. */
export interface DialogFacts {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
}

/**
 * Whether answering the page's dialog can go ahead. Cancel, and OK on a
 * plain message, change nothing. OK on a question is judged by what it asks
 * ("Delete this draft?"), unless the user just allowed the step that opened
 * it: they've already said yes to that.
 */
export function assessDialog(
  dialog: DialogFacts,
  accept: boolean,
  context: PolicyContext,
  allowed: boolean,
): Verdict {
  if (!accept || dialog.type === 'alert' || allowed) return ALLOW;
  const asked = dialog.message.length > 200 ? `${dialog.message.slice(0, 199)}…` : dialog.message;
  const details = asked ? [`The page asks: “${asked}”`] : [];
  if (dialog.type === 'beforeunload') {
    return {
      decision: 'confirm',
      kind: 'delete',
      reason: 'This leaves the page, and changes made on it may be lost.',
      details,
    };
  }
  const named = riskFromName(dialog.message);
  if (named) return { decision: 'confirm', ...named, details };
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
