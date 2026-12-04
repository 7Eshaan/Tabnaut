import type { LanguageModel } from 'ai';
import type { ResolvedProvider } from '@/shared/providers';
import { createGuardedFetch } from './network-guard';

/**
 * Builds an AI SDK language model for the configured provider. Each provider
 * package is loaded only when it is used, so the panel opens quickly.
 */
export async function createModel(
  provider: ResolvedProvider,
  baseFetch?: typeof fetch,
): Promise<LanguageModel> {
  const fetch = createGuardedFetch(provider.baseURL, baseFetch);
  const { apiKey, baseURL, model } = provider;

  switch (provider.id) {
    case 'anthropic': {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      return createAnthropic({
        apiKey,
        baseURL,
        fetch,
        // Required by the Anthropic API for requests from a browser. The key
        // is the user's own and never leaves their machine except to Anthropic.
        headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
      })(model);
    }
    case 'openai': {
      const { createOpenAI } = await import('@ai-sdk/openai');
      return createOpenAI({ apiKey, baseURL, fetch })(model);
    }
    case 'google': {
      const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
      return createGoogleGenerativeAI({ apiKey, baseURL, fetch })(model);
    }
    case 'openai-compatible': {
      const { createOpenAICompatible } = await import('@ai-sdk/openai-compatible');
      return createOpenAICompatible({
        name: 'openai-compatible',
        baseURL,
        fetch,
        ...(apiKey ? { apiKey } : {}),
        includeUsage: true,
      })(model);
    }
  }
}
