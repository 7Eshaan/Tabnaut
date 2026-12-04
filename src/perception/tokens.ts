/**
 * A rough token estimate. Real tokenizers differ by provider, but snapshot
 * text (short lines, brackets, quotes) averages about 3.5 characters per
 * token across the major ones, which is close enough for budgeting.
 */
export const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Cuts text to roughly `budget` tokens at a line or word boundary. */
export function truncateToTokens(text: string, budget: number): { text: string; cut: boolean } {
  const limit = Math.floor(budget * CHARS_PER_TOKEN);
  if (text.length <= limit) return { text, cut: false };
  let end = text.lastIndexOf('\n', limit);
  if (end < limit * 0.8) end = text.lastIndexOf(' ', limit);
  if (end <= 0) end = limit;
  return { text: text.slice(0, end).trimEnd(), cut: true };
}
