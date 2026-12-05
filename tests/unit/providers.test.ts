import { describe, expect, it } from 'vitest';
import {
  defaultSettings,
  normaliseBaseURL,
  PROVIDERS,
  resolveProvider,
  type Settings,
  settingsSchema,
} from '@/shared/providers';

function withProvider(
  patch: Partial<Settings['providers']['anthropic']>,
  id = 'anthropic' as const,
) {
  const settings = defaultSettings();
  settings.activeProvider = id;
  settings.providers[id] = { ...settings.providers[id], ...patch };
  return settings;
}

describe('settings schema', () => {
  it('fills in defaults for an empty or partial object', () => {
    expect(settingsSchema.parse({}).activeProvider).toBeNull();
    const partial = settingsSchema.parse({ providers: { openai: { apiKey: 'k' } } });
    expect(partial.providers.openai).toEqual({ apiKey: 'k', model: '', baseURL: '', price: null });
    expect(partial.providers.anthropic.apiKey).toBe('');
  });

  it('rejects unknown providers', () => {
    expect(settingsSchema.safeParse({ activeProvider: 'skynet' }).success).toBe(false);
  });
});

describe('resolveProvider', () => {
  it('asks for a provider, then a key, then a model', () => {
    expect(resolveProvider(defaultSettings())).toEqual({ ok: false, reason: 'no-provider' });
    expect(resolveProvider(withProvider({}))).toEqual({ ok: false, reason: 'missing-key' });
    expect(resolveProvider(withProvider({ apiKey: 'k' }))).toEqual({
      ok: false,
      reason: 'missing-model',
    });
  });

  it('uses the default base URL and trims values', () => {
    const result = resolveProvider(withProvider({ apiKey: ' k ', model: ' claude-opus-5-5 ' }));
    expect(result).toEqual({
      ok: true,
      provider: {
        id: 'anthropic',
        apiKey: 'k',
        model: 'claude-opus-5-5',
        baseURL: PROVIDERS.anthropic.defaultBaseURL,
      },
    });
  });

  it('does not need a key for local servers', () => {
    const settings = defaultSettings();
    settings.activeProvider = 'openai-compatible';
    settings.providers['openai-compatible'].model = 'llama';
    const result = resolveProvider(settings);
    expect(result.ok && result.provider.baseURL).toBe('http://localhost:11434/v1');
  });

  it('rejects a base URL that is not plain http(s)', () => {
    for (const baseURL of ['ftp://x', 'not a url', 'https://x/v1?key=secret', 'https://u:p@x/v1']) {
      expect(resolveProvider(withProvider({ apiKey: 'k', model: 'm', baseURL }))).toEqual({
        ok: false,
        reason: 'bad-base-url',
      });
    }
  });
});

describe('normaliseBaseURL', () => {
  it('strips trailing slashes', () => {
    expect(normaliseBaseURL(' https://openrouter.ai/api/v1/ ')).toBe(
      'https://openrouter.ai/api/v1',
    );
  });
});
