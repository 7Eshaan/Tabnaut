import type { ResolvedProvider } from '@/shared/providers';
import { createGuardedFetch } from './network-guard';

type ListableProvider = Omit<ResolvedProvider, 'model'>;

/**
 * Fetches the model IDs the provider offers, so users pick from a live list
 * instead of a list baked into Tabnaut that goes stale.
 */
export async function listModels(
  provider: ListableProvider,
  baseFetch?: typeof fetch,
): Promise<string[]> {
  const fetch = createGuardedFetch(provider.baseURL, baseFetch);
  const { url, headers } = modelsRequest(provider);
  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new ModelListError(response.status, await response.text().catch(() => ''));
  }
  return parseModelList(provider.id, await response.json());
}

export class ModelListError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Listing models failed with HTTP ${status}`);
    this.name = 'ModelListError';
  }
}

function modelsRequest(provider: ListableProvider): {
  url: string;
  headers: Record<string, string>;
} {
  const { id, apiKey, baseURL } = provider;
  switch (id) {
    case 'anthropic':
      return {
        url: `${baseURL}/models?limit=1000`,
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
      };
    case 'google':
      // The key goes in a header, never the URL.
      return { url: `${baseURL}/models?pageSize=1000`, headers: { 'x-goog-api-key': apiKey } };
    case 'openai':
    case 'openai-compatible':
      return {
        url: `${baseURL}/models`,
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      };
  }
}

export function parseModelList(id: ListableProvider['id'], body: unknown): string[] {
  const ids = new Set<string>();
  if (id === 'google') {
    const models = (body as { models?: unknown })?.models;
    if (Array.isArray(models)) {
      for (const model of models) {
        const name = (model as { name?: unknown }).name;
        const methods = (model as { supportedGenerationMethods?: unknown })
          .supportedGenerationMethods;
        const canGenerate = !Array.isArray(methods) || methods.includes('generateContent');
        if (typeof name === 'string' && canGenerate) ids.add(name.replace(/^models\//, ''));
      }
    }
  } else {
    const data = (body as { data?: unknown })?.data;
    if (Array.isArray(data)) {
      for (const model of data) {
        const modelId = (model as { id?: unknown }).id;
        if (typeof modelId === 'string') ids.add(modelId);
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}
