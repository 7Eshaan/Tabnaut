import type { ChatMessage } from '../../src/chat/types';

/**
 * The conversation the panel saved. Each window has its own (`chat:<windowId>`,
 * see src/chat/chat-store.ts); a session has one panel, so it's the one there is.
 */
export function panelChat(stored: Record<string, unknown>): ChatMessage[] {
  const chats = Object.entries(stored)
    .filter(([key, value]) => key.startsWith('chat:') && Array.isArray(value))
    .map(([, value]) => value as ChatMessage[]);
  return chats.sort((a, b) => b.length - a.length)[0] ?? [];
}
