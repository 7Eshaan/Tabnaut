import type { ModelMessage } from 'ai';
import { hasPageContent, stripPageContent } from './page-content';

/**
 * Keeps only the newest page content in the conversation. Every action
 * returns the updated page, so older copies are stale and would make each
 * model call larger and slower. The original messages aren't changed.
 */
export function pruneOldPages(messages: readonly ModelMessage[]): ModelMessage[] {
  let keep: { message: number; part: number } | null = null;
  messages.forEach((message, m) => {
    if (message.role !== 'tool') return;
    message.content.forEach((part, p) => {
      if (part.type === 'tool-result' && hasPageContent(outputText(part.output))) {
        keep = { message: m, part: p };
      }
    });
  });

  return messages.map((message, m) => {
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

function outputText(output: unknown): string {
  const value = (output as { type?: string; value?: unknown } | undefined)?.value;
  return typeof value === 'string' ? value : '';
}
