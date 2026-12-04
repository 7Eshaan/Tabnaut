/**
 * Messages exchanged between Tabnaut's extension pages and its background
 * script. Every message is a plain object with a `type` field.
 */

import type { TargetBrowser } from '@/platform/panel';

export interface PingRequest {
  type: 'ping';
}

export interface PingResponse {
  type: 'pong';
  browser: TargetBrowser;
  version: string;
}

export type BackgroundRequest = PingRequest;

export function isBackgroundRequest(message: unknown): message is BackgroundRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'ping'
  );
}

export function isPingResponse(message: unknown): message is PingResponse {
  if (typeof message !== 'object' || message === null) return false;
  const candidate = message as Partial<PingResponse>;
  return (
    candidate.type === 'pong' &&
    (candidate.browser === 'chrome' || candidate.browser === 'firefox') &&
    typeof candidate.version === 'string'
  );
}
