import type { ChatMessage } from './types';

/**
 * The current conversation lives in `storage.session`: it survives closing
 * and reopening the panel, and is cleared when the browser closes.
 */
const KEY = 'chat';

export async function loadChat(): Promise<ChatMessage[]> {
  const stored = await browser.storage.session.get(KEY);
  const messages = stored[KEY];
  if (!Array.isArray(messages)) return [];
  // A reply that was streaming when the panel closed can't be resumed.
  return (messages as ChatMessage[]).map((message) =>
    message.status === 'streaming' ? { ...message, status: 'stopped' } : message,
  );
}

export async function saveChat(messages: readonly ChatMessage[]): Promise<void> {
  await browser.storage.session.set({ [KEY]: messages });
}
