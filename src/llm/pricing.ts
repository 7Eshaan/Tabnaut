/**
 * The cost meter: tokens used by a task, and what they cost when the price is
 * known. Prices are in US dollars per million tokens. A few current models
 * are built in (from the providers' price lists, PRICES_AS_OF); the user can
 * set a price for any other model in Settings. Local servers are free.
 * Estimates only: providers bill by their own counts.
 */
import type { LanguageModelUsage } from 'ai';
import type { ProviderId } from '@/shared/providers';

export const PRICES_AS_OF = '2026-12-06';

export interface Price {
  input: number;
  output: number;
  /** Cached input, when the provider charges less for it. */
  cacheRead?: number;
  /** Input written to the cache, when the provider charges more for it (Anthropic: 5-minute cache). */
  cacheWrite?: number;
  /** Higher rates for calls whose prompt is longer than `over` tokens. */
  long?: {
    over: number;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

/** Built-in prices, by exact model ID (a dated suffix such as `-2026-11-01` also matches). */
const KNOWN: Record<string, Price> = {
  // https://platform.claude.com/docs/en/about-claude/pricing
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    long: { over: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
  // https://developers.openai.com/api/docs/pricing
  'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5 },
  'gpt-5.4': { input: 2.5, output: 15 },
};

export type Pricing =
  | { kind: 'priced'; price: Price; source: 'built-in' | 'settings' }
  | { kind: 'local' }
  | { kind: 'unknown' };

function isLocal(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function builtInPrice(model: string): Price | undefined {
  const id = model.trim().toLowerCase();
  const exact = KNOWN[id];
  if (exact) return exact;
  const dated = /^(.*?)-\d{4}-?\d{2}-?\d{2}$/.exec(id);
  return dated?.[1] ? KNOWN[dated[1]] : undefined;
}

/** How a model is priced: the user's price wins, then a built-in one; local servers are free. */
export function pricingFor(
  provider: { id: ProviderId; model: string; baseURL: string },
  override?: { input: number; output: number } | null,
): Pricing {
  if (override) return { kind: 'priced', price: override, source: 'settings' };
  if (provider.id === 'openai-compatible' && isLocal(provider.baseURL)) return { kind: 'local' };
  const price = builtInPrice(provider.model);
  return price ? { kind: 'priced', price, source: 'built-in' } : { kind: 'unknown' };
}

/** Tokens and cost so far in one task. `cost` is null when the price isn't known. */
export interface UsageTotal {
  input: number;
  output: number;
  cacheRead: number;
  cost: number | null;
}

export const NO_USAGE: UsageTotal = { input: 0, output: 0, cacheRead: 0, cost: null };

/** The cost of one model call. `inputTokens` counts cache reads and writes too. */
export function callCost(usage: LanguageModelUsage, price: Price): number {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const read = Math.min(usage.inputTokenDetails?.cacheReadTokens ?? 0, input);
  const written = Math.min(usage.inputTokenDetails?.cacheWriteTokens ?? 0, input - read);
  const rates = price.long && input > price.long.over ? price.long : price;
  const plain = input - read - written;
  return (
    (plain * rates.input +
      read * (rates.cacheRead ?? rates.input) +
      written * (rates.cacheWrite ?? rates.input) +
      output * rates.output) /
    1_000_000
  );
}

/** Adds one model call to the total. */
export function addUsage(
  total: UsageTotal,
  usage: LanguageModelUsage,
  pricing: Pricing,
): UsageTotal {
  const cost =
    pricing.kind === 'priced'
      ? (total.cost ?? 0) + callCost(usage, pricing.price)
      : pricing.kind === 'local'
        ? 0
        : null;
  return {
    input: total.input + (usage.inputTokens ?? 0),
    output: total.output + (usage.outputTokens ?? 0),
    cacheRead: total.cacheRead + (usage.inputTokenDetails?.cacheReadTokens ?? 0),
    cost,
  };
}

function tokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatCost(cost: number): string {
  if (cost === 0) return '$0';
  if (cost < 0.01) return '<$0.01';
  return `$${cost.toFixed(2)}`;
}

/** "12.3k tokens in (8.1k cached) · 450 out · ~$0.05", for the panel. */
export function formatUsage(total: UsageTotal, local = false): string {
  const cached = total.cacheRead > 0 ? ` (${tokens(total.cacheRead)} cached)` : '';
  const parts = [`${tokens(total.input)} tokens in${cached}`, `${tokens(total.output)} out`];
  if (local) parts.push('free (local)');
  else if (total.cost !== null) parts.push(`~${formatCost(total.cost)}`);
  return parts.join(' · ');
}
