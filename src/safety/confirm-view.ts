/**
 * How the panel shows a confirmation: which tier it is, what the button that
 * lets it run says, and the facts as label–value pairs. Kept apart from the
 * Svelte component so it can be tested.
 */
import type { ConfirmRequest, RiskKind } from './policy';

/**
 * Routine steps (submitting a form on the same site, or every step when the
 * user asked) keep **Allow** as the main button. Anything harder to undo
 * makes **Don’t allow** the main button, and names what allowing does.
 */
export type ConfirmTier = 'routine' | 'consequential';

export interface ConfirmFact {
  term: string;
  value: string;
  /** A short remark after the value, such as "a different site from this page". */
  note?: string;
}

export interface ConfirmView {
  tier: ConfirmTier;
  /** The label of the button that lets the step run. */
  allow: string;
  facts: ConfirmFact[];
}

const ROUTINE: ReadonlySet<RiskKind> = new Set(['submit', 'every']);

const VERBS: Partial<Record<RiskKind, string>> = {
  purchase: 'Pay',
  delete: 'Delete',
  publish: 'Send',
  account: 'Approve',
  effects: 'Go ahead',
  download: 'Download',
  // Data without a destination is the clipboard (the other data checks name where it goes).
  data: 'Paste',
};

/** Detail labels the policy writes as sentences, shortened for the label column. */
const TERMS: Record<string, string> = {
  'The site describes it as': 'Described as',
};

const KEYED = /^([^:“”"]{1,24}): ([\s\S]+)$/;
const NOTE = /^([\s\S]*?) \(([^()]+)\)$/;
const CROSS_SITE = 'a different site from this page';

/** Splits the policy's detail lines ("Sends: Email, Name") into label–value pairs. */
export function factsOf(request: ConfirmRequest): ConfirmFact[] {
  const facts: ConfirmFact[] = [
    { term: 'Action', value: request.step },
    { term: 'Site', value: request.site },
  ];
  for (const line of request.details) {
    const keyed = KEYED.exec(line);
    if (!keyed) {
      facts.push({ term: 'Note', value: line });
      continue;
    }
    const term = TERMS[keyed[1] as string] ?? (keyed[1] as string);
    const value = keyed[2] as string;
    const noted = term === 'To' ? NOTE.exec(value) : null;
    facts.push(
      noted ? { term, value: noted[1] as string, note: noted[2] as string } : { term, value },
    );
  }
  return facts;
}

export function confirmView(request: ConfirmRequest): ConfirmView {
  const facts = factsOf(request);
  const to = facts.find((fact) => fact.term === 'To');
  const crossSite = request.kind === 'data' || to?.note === CROSS_SITE;
  const password = request.details.some((line) => /password/i.test(line));
  const tier: ConfirmTier =
    ROUTINE.has(request.kind) && !crossSite && !password ? 'routine' : 'consequential';
  let allow = 'Allow';
  if (tier === 'consequential') {
    if (crossSite && to) allow = `Send to ${to.value}`;
    else allow = VERBS[request.kind] ?? 'Allow';
  }
  return { tier, allow, facts };
}
