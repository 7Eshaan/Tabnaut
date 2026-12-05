/**
 * Which models an eval run uses, from `TABNAUT_EVAL_MODELS`: a comma-separated
 * list of `provider:model`, for example
 *
 *   anthropic:claude-haiku-5-5,openai:gpt-5.4,google:gemini-3.7-flash,ollama:qwen3:8b
 *
 * `ollama:` is shorthand for a local Ollama server, `openrouter:` for
 * OpenRouter (`openrouter:anthropic/claude-haiku-5.5`) and `nvidia:` for
 * NVIDIA's API catalog (`nvidia:moonshotai/kimi-k3.1-pro`). Any other
 * OpenAI-compatible server is `compatible:model@https://host/v1`. API keys come
 * from the environment (never from a file): ANTHROPIC_API_KEY, OPENAI_API_KEY,
 * GEMINI_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY), OPENROUTER_API_KEY,
 * NVIDIA_API_KEY and TABNAUT_EVAL_COMPATIBLE_KEY. Only the local model proxy sees them; the
 * extension gets a placeholder.
 *
 * An entry may end in `=input/output`, its price in US dollars per million
 * tokens (`google:gemini-3.8-flash=0.75/3.75`). Without one, the cost comes
 * from Tabnaut's built-in prices, or OpenRouter's model list for `openrouter:`.
 */
import { PROVIDERS, type ProviderId } from '../../src/shared/providers';

export interface EvalModel {
  /** As written in the list, used in reports: `anthropic:claude-haiku-5-5`. */
  label: string;
  provider: ProviderId;
  model: string;
  /** Where the proxy forwards requests. */
  baseURL: string;
  /** The real key, used only by the proxy. Empty for local servers. */
  apiKey: string;
  /** US dollars per million tokens, when the list gave one. */
  price?: { input: number; output: number };
}

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
export const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1';

/** Splits `label=1.5/7.5` into the label and its price. */
function splitPrice(entry: string): [string, EvalModel['price']] {
  const match = /^(.*?)=(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(entry);
  if (!match) return [entry, undefined];
  return [match[1] as string, { input: Number(match[2]), output: Number(match[3]) }];
}

const OLLAMA = process.env.TABNAUT_EVAL_OLLAMA_URL ?? 'http://127.0.0.1:11434/v1';

function key(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return '';
}

export function parseModels(list: string, env: NodeJS.ProcessEnv = process.env): EvalModel[] {
  return list
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry): EvalModel => {
      const [label, price] = splitPrice(entry);
      const model = parseModel(label, env);
      return price ? { ...model, price } : model;
    });
}

function parseModel(label: string, env: NodeJS.ProcessEnv): EvalModel {
  const colon = label.indexOf(':');
  if (colon < 0) throw new Error(`"${label}" should look like provider:model.`);
  const kind = label.slice(0, colon);
  const rest = label.slice(colon + 1);
  switch (kind) {
    case 'anthropic':
    case 'openai':
    case 'google': {
      const names = {
        anthropic: ['ANTHROPIC_API_KEY'],
        openai: ['OPENAI_API_KEY'],
        google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
      }[kind];
      const apiKey = key(env, ...names);
      if (!apiKey) throw new Error(`${label} needs ${names.join(' or ')} in the environment.`);
      return {
        label,
        provider: kind,
        model: rest,
        baseURL: PROVIDERS[kind].defaultBaseURL,
        apiKey,
      };
    }
    case 'ollama':
      return { label, provider: 'openai-compatible', model: rest, baseURL: OLLAMA, apiKey: '' };
    case 'openrouter': {
      const apiKey = key(env, 'OPENROUTER_API_KEY');
      if (!apiKey) throw new Error(`${label} needs OPENROUTER_API_KEY in the environment.`);
      return {
        label,
        provider: 'openai-compatible',
        model: rest,
        baseURL: OPENROUTER_URL,
        apiKey,
      };
    }
    case 'nvidia': {
      const apiKey = key(env, 'NVIDIA_API_KEY');
      if (!apiKey) throw new Error(`${label} needs NVIDIA_API_KEY in the environment.`);
      return { label, provider: 'openai-compatible', model: rest, baseURL: NVIDIA_URL, apiKey };
    }
    case 'compatible': {
      const at = rest.lastIndexOf('@');
      if (at < 0) throw new Error(`"${label}" should look like compatible:model@https://host/v1.`);
      return {
        label,
        provider: 'openai-compatible',
        model: rest.slice(0, at),
        baseURL: rest.slice(at + 1).replace(/\/+$/, ''),
        apiKey: key(env, 'TABNAUT_EVAL_COMPATIBLE_KEY'),
      };
    }
    default:
      throw new Error(
        `Unknown provider "${kind}" in "${label}". Use anthropic, openai, google, ollama, openrouter, nvidia or compatible.`,
      );
  }
}

/**
 * Looks up OpenRouter's prices for its models (a public list, no key needed),
 * in US dollars per million tokens.
 */
export async function openRouterPrice(
  model: string,
  fetcher: typeof fetch = fetch,
): Promise<EvalModel['price']> {
  const response = await fetcher(`${OPENROUTER_URL}/models`);
  if (!response.ok) return undefined;
  const { data } = (await response.json()) as {
    data: { id: string; pricing?: { prompt?: string; completion?: string } }[];
  };
  const pricing = data.find((entry) => entry.id === model)?.pricing;
  const input = Number(pricing?.prompt);
  const output = Number(pricing?.completion);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined;
  return { input: input * 1e6, output: output * 1e6 };
}

/** The headers that carry a provider's key. */
export function authHeaders(model: EvalModel): Record<string, string> {
  if (!model.apiKey) return {};
  switch (model.provider) {
    case 'anthropic':
      return { 'x-api-key': model.apiKey };
    case 'google':
      return { 'x-goog-api-key': model.apiKey };
    default:
      return { authorization: `Bearer ${model.apiKey}` };
  }
}

/** The placeholder key the extension stores; the proxy swaps in the real one. */
export const PLACEHOLDER_KEY = 'eval-placeholder-key';
