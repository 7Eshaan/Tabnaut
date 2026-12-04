import { describe, expect, it } from 'vitest';
import { createMessageHandler } from '@/background/message-handler';
import { isBackgroundRequest, isPingResponse } from '@/shared/messages';

const handler = createMessageHandler({ extensionId: 'self', target: 'firefox', version: '1.2.3' });

describe('background message handler', () => {
  it('answers a ping from this extension', async () => {
    const reply = await handler({ type: 'ping' }, { id: 'self' });
    expect(reply).toEqual({ type: 'pong', browser: 'firefox', version: '1.2.3' });
    expect(isPingResponse(reply)).toBe(true);
  });

  it('ignores messages from other extensions', () => {
    expect(handler({ type: 'ping' }, { id: 'someone-else' })).toBeUndefined();
    expect(handler({ type: 'ping' }, {})).toBeUndefined();
  });

  it('ignores messages it does not understand', () => {
    for (const message of [null, 'ping', 42, {}, { type: 'click' }]) {
      expect(handler(message, { id: 'self' })).toBeUndefined();
    }
  });
});

describe('message guards', () => {
  it('recognises requests', () => {
    expect(isBackgroundRequest({ type: 'ping' })).toBe(true);
    expect(isBackgroundRequest({ type: 'pong' })).toBe(false);
  });

  it('rejects malformed responses', () => {
    expect(isPingResponse({ type: 'pong', browser: 'safari', version: '1' })).toBe(false);
    expect(isPingResponse({ type: 'pong', browser: 'chrome' })).toBe(false);
    expect(isPingResponse(undefined)).toBe(false);
  });
});
