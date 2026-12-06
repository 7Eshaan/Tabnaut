/**
 * What a control's name says about the risk of using it, and which links
 * download files. Shared by the policy in the panel and by the page script,
 * which checks just before acting that nothing the decision rested on has
 * changed (see `digest.ts`). No DOM or extension APIs: it runs in both places.
 */

export type RiskKind =
  | 'purchase'
  | 'delete'
  | 'publish'
  | 'account'
  /** A site tool the site says has real-world effects (WebMCP `consequentialHint`). */
  | 'effects'
  | 'download'
  | 'submit'
  | 'data'
  | 'secret'
  | 'every';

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
export const DOWNLOAD_FILE =
  /\.(exe|msi|dmg|pkg|app|apk|deb|rpm|appimage|sh|bat|cmd|ps1|jar|crx|xpi|zip|7z|rar|tar|gz|iso)$/i;

/** The risk a control's name suggests, if any. */
export function riskFromName(name: string): { kind: RiskKind; reason: string } | null {
  for (const [kind, pattern, reason] of RISKY_NAMES) {
    if (pattern.test(name)) return { kind, reason };
  }
  return null;
}

/** Places a drag can drop things into that delete them. */
const DELETES_ON_DROP = /\b(trash|bin|recycle|deleted items|junk)\b/i;

/** The risk of dropping something onto a target with this name ("Trash", "Delete"). */
export function dropRisk(name: string): { kind: RiskKind; reason: string } | null {
  const named = riskFromName(name);
  if (named) return { kind: named.kind, reason: `It drops onto “${name}”. ${named.reason}` };
  return DELETES_ON_DROP.test(name)
    ? { kind: 'delete', reason: `It drops onto “${name}”, which looks like it deletes things.` }
    : null;
}

/** The quoted name in `button "Place order"`. */
export function nameOf(target: string | undefined): string {
  return /"(.*)"$/.exec(target ?? '')?.[1] ?? '';
}
