/**
 * Where text came from. Tabnaut remembers what each site showed during a task
 * and what the user said. When the agent is about to type text into one site,
 * or put it in an address, that it only ever saw on a different site, the user
 * is asked first. This stops a page from tricking the agent into carrying data
 * (an email, a code, an address) off to somewhere else: the classic
 * prompt-injection exfiltration.
 */
import type { Verdict } from './policy';

/** How much page text to keep per site (the newest is kept). */
const MAX_SITE_TEXT = 200_000;
/** A phrase this many words long is distinctive enough to track. */
const PHRASE_WORDS = 6;
/** Digit runs this long (codes, phone and account numbers) are tracked. */
const MIN_DIGITS = 6;
/** In a field for personal details, any value this long counts. */
const MIN_PERSONAL = 4;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const DIGITS = /\d[\d\s().-]{4,}\d/g;

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The pieces of `text` worth tracing back: emails, long numbers and long phrases. */
export function distinctivePieces(text: string, wholeValue = false): string[] {
  const value = normalise(text);
  const pieces = new Set<string>();
  for (const match of value.matchAll(EMAIL)) pieces.add(match[0]);
  for (const match of value.matchAll(DIGITS)) {
    if (match[0].replace(/\D/g, '').length >= MIN_DIGITS) pieces.add(match[0]);
  }
  const words = value.split(' ').filter(Boolean);
  for (let index = 0; index + PHRASE_WORDS <= words.length; index++) {
    pieces.add(words.slice(index, index + PHRASE_WORDS).join(' '));
  }
  if (wholeValue && value.length >= MIN_PERSONAL) pieces.add(value);
  return [...pieces];
}

/** Whether `haystack` contains `piece`, treating spaces, dashes and brackets in numbers loosely. */
function contains(haystack: string, piece: string): boolean {
  if (haystack.includes(piece)) return true;
  const digits = piece.replace(/\D/g, '');
  if (digits.length < MIN_DIGITS || digits.length !== piece.replace(/[\s().-]/g, '').length) {
    return false;
  }
  const loose = new RegExp(digits.split('').join('[\\s().-]*'));
  return loose.test(haystack);
}

function siteOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export interface ForeignData {
  /** The site the data was seen on. */
  origin: string;
  /** The piece of data, for the confirmation prompt. */
  sample: string;
}

/** What a Provenance knows, as plain data for the checkpoint. */
export interface ProvenanceState {
  user: string;
  sites: Array<[origin: string, text: string]>;
}

export class Provenance {
  #user = '';
  readonly #sites = new Map<string, string>();

  /** A Provenance that knows what a saved one knew (a resumed task). */
  static restore(state: ProvenanceState | undefined): Provenance {
    const provenance = new Provenance();
    if (!state || typeof state.user !== 'string' || !Array.isArray(state.sites)) return provenance;
    provenance.#user = state.user;
    for (const entry of state.sites) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
        provenance.#sites.set(entry[0], entry[1]);
      }
    }
    return provenance;
  }

  /**
   * As plain data, in at most about `maxChars` characters: when it must be
   * cut, each site keeps its newest text.
   */
  save(maxChars = Number.POSITIVE_INFINITY): ProvenanceState {
    const sites = [...this.#sites];
    const room = Math.max(0, maxChars - this.#user.length);
    const total = sites.reduce((sum, [, text]) => sum + text.length, 0);
    if (total <= room) return { user: this.#user, sites };
    const each = Math.floor(room / Math.max(1, sites.length));
    return {
      user: this.#user,
      sites: sites.map(([origin, text]) => [origin, each > 0 ? text.slice(-each) : '']),
    };
  }

  /**
   * The distinctive pieces of `text` that each site showed, leaving out what
   * the user wrote. A task's answer keeps these, so a later task that is asked
   * to send "that number" somewhere still knows where it came from.
   */
  sourcesOf(text: string): Record<string, string[]> {
    const sources: Record<string, string[]> = {};
    for (const piece of distinctivePieces(text)) {
      if (contains(this.#user, piece)) continue;
      for (const [origin, seen] of this.#sites) {
        if (contains(seen, piece)) sources[origin] = [...(sources[origin] ?? []), piece];
      }
    }
    return sources;
  }

  /** Text the user wrote (the task, answers to questions). It may go anywhere. */
  addUser(text: string): void {
    this.#user += `\n${normalise(text)}`;
  }

  /** Text a page on `origin` showed the agent. */
  addPage(origin: string, text: string): void {
    if (!origin) return;
    const kept = `${this.#sites.get(origin) ?? ''}\n${normalise(text)}`;
    this.#sites.set(origin, kept.length > MAX_SITE_TEXT ? kept.slice(-MAX_SITE_TEXT) : kept);
  }

  /**
   * A piece of `text` that came from a site other than `to` and not from the
   * user, if any. Data the destination site showed itself doesn't count.
   */
  foreign(text: string, to: string, options: { personal?: boolean } = {}): ForeignData | null {
    const own = this.#sites.get(to) ?? '';
    for (const piece of distinctivePieces(text, options.personal)) {
      if (contains(this.#user, piece) || contains(own, piece)) continue;
      for (const [origin, seen] of this.#sites) {
        if (origin !== to && contains(seen, piece)) return { origin, sample: piece };
      }
    }
    return null;
  }

  /** The verdict for sending `text` to `to`: ask first if it came from another site. */
  check(text: string, to: string, options: { personal?: boolean } = {}): Verdict | null {
    const found = this.foreign(text, to, options);
    if (!found) return null;
    const sample = found.sample.length > 60 ? `${found.sample.slice(0, 59)}…` : found.sample;
    return {
      decision: 'confirm',
      kind: 'data',
      reason: `This sends information from ${siteOf(found.origin)} to ${siteOf(to)}.`,
      details: [`From: ${siteOf(found.origin)}`, `To: ${siteOf(to)}`, `Data: “${sample}”`],
    };
  }
}

/** The values carried in an address (path segments, query and fragment), decoded. */
export function addressData(url: string): string {
  try {
    const parsed = new URL(url);
    const raw = `${parsed.pathname} ${parsed.search} ${parsed.hash}`.replace(/\+/g, ' ');
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Keep the raw text.
    }
    return decoded.split(/[/?&=#]+/).join(' ');
  } catch {
    return '';
  }
}
