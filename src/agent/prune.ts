import type { ModelMessage, SystemModelMessage } from 'ai';
import { hasPageContent, stripPageContent } from './page-content';

/**
 * Keeps only the newest page content in the conversation. Every action
 * returns the updated page, so older copies are stale and would make each
 * model call larger and slower. The original messages aren't changed.
 */
export function pruneOldPages(messages: readonly ModelMessage[]): ModelMessage[] {
  const keep = newestPage(messages);
  const image = newestImage(messages);

  return messages.map((message, m) => {
    // Only the newest screenshot shows the page as it is; older ones cost a lot and mislead.
    if (message.role === 'user' && m !== image && typeof message.content !== 'string') {
      if (!message.content.some((part) => part.type === 'image')) return message;
      return {
        ...message,
        content: [
          ...message.content.filter((part) => part.type !== 'image'),
          { type: 'text' as const, text: OLD_SCREENSHOT },
        ],
      };
    }
    if (message.role !== 'tool') return message;
    let touched = false;
    const content = message.content.map((part, p) => {
      if (part.type !== 'tool-result') return part;
      if (keep && keep.message === m && keep.part === p) return part;
      const text = outputText(part.output);
      if (!hasPageContent(text)) return part;
      touched = true;
      return { ...part, output: { type: 'text' as const, value: stripPageContent(text) } };
    });
    return touched ? { ...message, content } : message;
  });
}

/** Stands in for a screenshot taken before the newest one. */
export const OLD_SCREENSHOT = '[An earlier screenshot, removed: the page has moved on since.]';

/** The index of the newest user message with an image in it, or -1. */
function newestImage(messages: readonly ModelMessage[]): number {
  return messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      typeof message.content !== 'string' &&
      message.content.some((part) => part.type === 'image'),
  );
}

/** Where the newest page content is (the one `pruneOldPages` keeps), if any. */
export function newestPage(
  messages: readonly ModelMessage[],
): { message: number; part: number } | null {
  let keep: { message: number; part: number } | null = null;
  messages.forEach((message, m) => {
    if (message.role !== 'tool') return;
    message.content.forEach((part, p) => {
      if (part.type === 'tool-result' && hasPageContent(outputText(part.output))) {
        keep = { message: m, part: p };
      }
    });
  });
  return keep;
}

const CACHE = { anthropic: { cacheControl: { type: 'ephemeral' } } } as const;

/**
 * Prompt caching for Anthropic, with two breakpoints: one on the system
 * prompt (which caches the tool list before it too), and one on the last
 * message before the newest page. That page is pruned on the next step, so
 * caching it would only cost a write; everything before it is sent again
 * unchanged, and is read from the cache instead.
 */
export function withCacheBreakpoints(
  system: string,
  messages: readonly ModelMessage[],
): { instructions: SystemModelMessage; messages: ModelMessage[] } {
  const page = newestPage(messages);
  const mark = page ? page.message - 1 : messages.length - 1;
  return {
    instructions: { role: 'system', content: system, providerOptions: CACHE },
    messages: messages.map((message, index) =>
      index === mark
        ? { ...message, providerOptions: { ...message.providerOptions, ...CACHE } }
        : message,
    ),
  };
}

function outputText(output: unknown): string {
  const value = (output as { type?: string; value?: unknown } | undefined)?.value;
  return typeof value === 'string' ? value : '';
}
