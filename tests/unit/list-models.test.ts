import { describe, expect, it } from 'vitest';
import { listModels, ModelListError, parseModelList } from '@/llm/list-models';
import { json, recordingFetch } from './helpers';

describe('listModels', () => {
  it('lists Anthropic models with the right headers', async () => {
    const { fetch, requests } = recordingFetch(() =>
      json({ data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-5-5' }] }),
    );
    const models = await listModels(
      { id: 'anthropic', apiKey: 'k', baseURL: 'https://api.anthropic.com/v1' },
      fetch,
    );
    expect(models).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(requests[0]?.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(requests[0]?.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('keeps the Google key out of the URL', async () => {
    const { fetch, requests } = recordingFetch(() => json({ models: [] }));
    await listModels(
      {
        id: 'google',
        apiKey: 'secret',
        baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      },
      fetch,
    );
    expect(requests[0]?.url).not.toContain('secret');
    expect(requests[0]?.headers['x-goog-api-key']).toBe('secret');
  });

  it('reports HTTP errors with their status', async () => {
    const { fetch } = recordingFetch(() => json({ error: 'bad key' }, 401));
    await expect(
      listModels({ id: 'openai', apiKey: 'k', baseURL: 'https://api.openai.com/v1' }, fetch),
    ).rejects.toBeInstanceOf(ModelListError);
  });
});

describe('parseModelList', () => {
  it('keeps only Gemini models that can generate content, without the prefix', () => {
    expect(
      parseModelList('google', {
        models: [
          { name: 'models/gemini-x', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/embedder', supportedGenerationMethods: ['embedContent'] },
        ],
      }),
    ).toEqual(['gemini-x']);
  });

  it('tolerates junk', () => {
    expect(parseModelList('openai', null)).toEqual([]);
    expect(parseModelList('openai', { data: [{ id: 3 }, {}] })).toEqual([]);
  });
});
