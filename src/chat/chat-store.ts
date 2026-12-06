import type { ChatMessage } from './types';

/**
 * The current conversation lives in `storage.session`, one per window (each
 * window has its own panel): it survives closing and reopening the panel, and
 * is cleared when the window or the browser closes.
 */
const PREFIX = 'chat';

export function chatKey(windowId: number): string {
  return `${PREFIX}:${windowId}`;
}

export async function loadChat(windowId: number): Promise<ChatMessage[]> {
  const key = chatKey(windowId);
  const stored = await browser.storage.session.get(key);
  const messages = stored[key];
  if (!Array.isArray(messages)) return [];
  // A reply that was streaming when the panel closed can't be resumed.
  return (messages as ChatMessage[]).map((message) =>
    message.status === 'streaming' ? { ...message, status: 'stopped' } : message,
  );
}

/** Saves the conversation. A full storage area loses this save, not the task. */
export async function saveChat(windowId: number, messages: readonly ChatMessage[]): Promise<void> {
  await browser.storage.session.set({ [chatKey(windowId)]: messages }).catch(() => undefined);
}
