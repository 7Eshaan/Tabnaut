import { describe, expect, it } from 'vitest';
import { BlockedRequestError, createGuardedFetch, isWithinBase } from '@/llm/network-guard';
import { recordingFetch } from './helpers';

describe('isWithinBase', () => {
  const base = 'https://api.example.com/v1';

  it('allows the base and paths below it', () => {
    expect(isWithinBase('https://api.example.com/v1', base)).toBe(true);
    expect(isWithinBase('https://api.example.com/v1/chat/completions', base)).toBe(true);
  });

  it('blocks other origins, schemes, ports and sibling paths', () => {
    for (const url of [
      'https://evil.example.com/v1/chat',
      'http://api.example.com/v1/chat',
      'https://api.example.com:8443/v1/chat',
      'https://api.example.com/v1-admin/keys',
      'https://api.example.com/other',
      'not a url',
    ]) {
      expect(isWithinBase(url, base), url).toBe(false);
    }
  });
});

describe('createGuardedFetch', () => {
  it('passes allowed requests through and refuses redirects', async () => {
    const { fetch, requests } = recordingFetch(() => new Response('ok'));
    const guarded = createGuardedFetch('https://api.example.com/v1', fetch);

    await guarded('https://api.example.com/v1/models', { method: 'GET' });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.redirect).toBe('error');
  });

  it('rejects anything outside the base without sending it', async () => {
    const { fetch, requests } = recordingFetch(() => new Response('ok'));
    const guarded = createGuardedFetch('https://api.example.com/v1', fetch);

    await expect(guarded(new URL('https://tracker.example.net/collect'))).rejects.toBeInstanceOf(
      BlockedRequestError,
    );
    expect(requests).toHaveLength(0);
  });
});
