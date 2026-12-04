import { generateText } from 'ai';
import { describe, expect, it } from 'vitest';
import { createModel } from '@/llm/create-model';
import { PROVIDERS, type ProviderId } from '@/shared/providers';
import { json, recordingFetch } from './helpers';

/** Each provider's request is rejected with 401 so no response parsing is involved. */
async function firstRequest(id: ProviderId, apiKey = 'test-key') {
  const { fetch, requests } = recordingFetch(() => json({ error: { message: 'nope' } }, 401));
  const model = await createModel(
    { id, apiKey, model: 'some-model', baseURL: PROVIDERS[id].defaultBaseURL },
    fetch,
  );
  await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toThrow();
  expect(requests).toHaveLength(1);
  return requests[0] as NonNullable<(typeof requests)[0]>;
}

describe('createModel', () => {
  it('calls Anthropic with the browser-access header', async () => {
    const request = await firstRequest('anthropic');
    expect(request.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request.headers['x-api-key']).toBe('test-key');
    expect(request.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
  });

  it('calls OpenAI with a bearer token', async () => {
    const request = await firstRequest('openai');
    expect(request.url.startsWith('https://api.openai.com/v1/')).toBe(true);
    expect(request.headers.authorization).toBe('Bearer test-key');
  });

  it('calls Google with the key in a header, not the URL', async () => {
    const request = await firstRequest('google');
    expect(request.url).toContain('generativelanguage.googleapis.com/v1beta/models/some-model');
    expect(request.url).not.toContain('test-key');
    expect(request.headers['x-goog-api-key']).toBe('test-key');
  });

  it('calls a compatible server without an auth header when there is no key', async () => {
    const request = await firstRequest('openai-compatible', '');
    expect(request.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(request.headers.authorization).toBeUndefined();
  });

  it('never sends requests outside the base URL', async () => {
    const { fetch, requests } = recordingFetch(() => json({}));
    const model = await createModel(
      { id: 'openai-compatible', apiKey: '', model: 'm', baseURL: 'http://localhost:1234/api' },
      fetch,
    );
    // The provider appends /chat/completions, which stays inside the base.
    await generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(() => {});
    expect(requests.every((r) => r.url.startsWith('http://localhost:1234/api/'))).toBe(true);
  });
});
