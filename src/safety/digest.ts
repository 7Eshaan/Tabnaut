/**
 * A fingerprint of what the policy's decision about a step rested on. The
 * panel takes it when it checks the step (before asking the user, if it asks);
 * the page script takes it again just before acting and refuses if it differs.
 * So a page can't change a form's destination, or what a button does, between
 * the check and the action, however long the user takes to decide.
 *
 * Only what the decision depends on counts: the risk a control's name
 * suggests (not its exact text, so a countdown in a button doesn't matter),
 * where a form or link goes, what a key press does, whether a click only ticks
 * a box in a form, and the kind of field.
 * Runs in both the panel and the page, so no DOM or extension APIs here.
 */
import type { ActionFacts } from '@/perception/types';
import { DOWNLOAD_FILE, dropRisk, nameOf, riskFromName } from './names';

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

export function factsDigest(facts: ActionFacts): string {
  const risk =
    riskFromName(facts.name ?? '')?.kind ?? riskFromName(nameOf(facts.target))?.kind ?? null;
  const { field, submit, link } = facts;
  return JSON.stringify([
    facts.origin,
    risk,
    facts.pressed ?? null,
    facts.formValue ?? false,
    field ? [field.secret, field.personal ?? null] : null,
    submit
      ? [originOf(submit.action), submit.method, submit.search, submit.password, submit.fields]
      : null,
    link ? [originOf(link.href), link.download, DOWNLOAD_FILE.test(pathOf(link.href))] : null,
    facts.humanCheck ?? false,
    facts.drop === undefined ? null : (dropRisk(facts.drop)?.kind ?? ''),
  ]);
}
