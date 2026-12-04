import { type LanguageModel, type ModelMessage, streamText } from 'ai';
import type { ChatMessage } from './types';

export const SYSTEM_PROMPT = `You are Tabnaut, an assistant that lives in the user's browser side panel.
This is an early version: you can chat, but you cannot see, read, or act on web pages or tabs yet.
If the user asks you to do something in their browser, say plainly that this isn't available yet,
and help in other ways if you can. Keep answers concise and use plain text.`;

/** Converts finished chat history into model messages. Failed or empty turns are skipped. */
export function toModelMessages(history: readonly ChatMessage[]): ModelMessage[] {
  return history
    .filter((message) => message.text.trim() !== '' && message.status !== 'error')
    .map((message) => ({ role: message.role, content: message.text }));
}

export interface RunTurnOptions {
  model: LanguageModel;
  history: readonly ChatMessage[];
  signal?: AbortSignal;
  /** Called with each new piece of text as it streams in. */
  onText: (delta: string) => void;
}

/**
 * Streams one assistant reply for the given history. Resolves with the full
 * text; rejects on provider errors and when aborted.
 */
export async function runTurn({ model, history, signal, onText }: RunTurnOptions): Promise<string> {
  const result = streamText({
    model,
    system: SYSTEM_PROMPT,
    messages: toModelMessages(history),
    abortSignal: signal,
  });

  let text = '';
  for await (const part of result.fullStream) {
    if (part.type === 'text-delta') {
      text += part.text;
      onText(part.text);
    } else if (part.type === 'error') {
      throw part.error;
    } else if (part.type === 'abort') {
      throw new DOMException('The turn was stopped', 'AbortError');
    }
  }
  return text;
}
