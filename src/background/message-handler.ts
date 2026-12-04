import type { TargetBrowser } from '@/platform/panel';
import { isBackgroundRequest, type PingResponse } from '@/shared/messages';

export interface MessageHandlerContext {
  /** This extension's ID, used to reject messages from anywhere else. */
  extensionId: string;
  target: TargetBrowser;
  version: string;
}

export interface MessageSenderLike {
  id?: string;
}

/**
 * Builds the background's runtime.onMessage listener. It returns a promise for
 * messages it answers and `undefined` for everything else, which both browsers
 * treat as "not handled here" (Chrome supports promise replies from 148).
 */
export function createMessageHandler(context: MessageHandlerContext) {
  return (message: unknown, sender: MessageSenderLike): Promise<PingResponse> | undefined => {
    if (sender.id !== context.extensionId || !isBackgroundRequest(message)) {
      return undefined;
    }
    return Promise.resolve({ type: 'pong', browser: context.target, version: context.version });
  };
}
