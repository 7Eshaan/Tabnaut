import { z } from 'zod';

/**
 * The model providers Tabnaut can talk to, and the settings the user stores
 * for each. Everything here is plain data so it can be shared by the options
 * page, the panel and tests.
 */

export const PROVIDER_IDS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderInfo {
  label: string;
  /** Short description shown in the options page. */
  blurb: string;
  defaultBaseURL: string;
  /** Local servers usually don't need a key. */
  keyRequired: boolean;
  keyPlaceholder: string;
  /** Where to get a key, shown as a link. */
  keyUrl?: string;
  /** Offered in the model field; the user can also load the live list. */
  suggestedModels: readonly string[];
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  anthropic: {
    label: 'Anthropic',
    blurb: 'Claude models through the Anthropic API.',
    defaultBaseURL: 'https://api.anthropic.com/v1',
    keyRequired: true,
    keyPlaceholder: 'sk-ant-…',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    suggestedModels: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  },
  openai: {
    label: 'OpenAI',
    blurb: 'GPT models through the OpenAI API.',
    defaultBaseURL: 'https://api.openai.com/v1',
    keyRequired: true,
    keyPlaceholder: 'sk-…',
    keyUrl: 'https://platform.openai.com/api-keys',
    suggestedModels: [],
  },
  google: {
    label: 'Google',
    blurb: 'Gemini models through the Gemini API.',
    defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
    keyRequired: true,
    keyPlaceholder: 'AIza…',
    keyUrl: 'https://aistudio.google.com/apikey',
    suggestedModels: [],
  },
  'openai-compatible': {
    label: 'Local or compatible',
    blurb: 'Ollama, LM Studio, OpenRouter, or any server with an OpenAI-compatible API.',
    defaultBaseURL: 'http://localhost:11434/v1',
    keyRequired: false,
    keyPlaceholder: 'Optional for local servers',
    suggestedModels: [],
  },
};

export const providerConfigSchema = z.object({
  apiKey: z.string().default(''),
  model: z.string().default(''),
  /** Empty means "use the provider's default". */
  baseURL: z.string().default(''),
  /** The user's price for the model, in US dollars per million tokens (for the cost meter). */
  price: z
    .object({ input: z.number().min(0), output: z.number().min(0) })
    .nullable()
    .default(null),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const settingsSchema = z.object({
  version: z.literal(1).default(1),
  activeProvider: z.enum(PROVIDER_IDS).nullable().default(null),
  providers: z
    .object({
      anthropic: providerConfigSchema.default(providerConfigSchema.parse({})),
      openai: providerConfigSchema.default(providerConfigSchema.parse({})),
      google: providerConfigSchema.default(providerConfigSchema.parse({})),
      'openai-compatible': providerConfigSchema.default(providerConfigSchema.parse({})),
    })
    .default({
      anthropic: providerConfigSchema.parse({}),
      openai: providerConfigSchema.parse({}),
      google: providerConfigSchema.parse({}),
      'openai-compatible': providerConfigSchema.parse({}),
    }),
  agent: z
    .object({
      /** Chrome builds with the debugger permission only: real mouse and key events. */
      trustedInput: z.boolean().default(false),
      /** Ask before risky steps only (the default), or before every step. */
      approval: z.enum(['risky', 'every']).default('risky'),
      /** Write a plan for the user to review and edit before a task acts. */
      planFirst: z.boolean().default(false),
      /** Keep a journal of tasks on this device (ADR 0028). */
      journal: z.boolean().default(true),
    })
    .default({ trustedInput: false, approval: 'risky', planFirst: false, journal: true }),
});
export type Settings = z.infer<typeof settingsSchema>;

export function defaultSettings(): Settings {
  return settingsSchema.parse({});
}

/** A provider with everything needed to make requests. */
export interface ResolvedProvider {
  id: ProviderId;
  apiKey: string;
  model: string;
  /** Normalised: no trailing slash. */
  baseURL: string;
}

export type ResolveResult =
  | { ok: true; provider: ResolvedProvider }
  | { ok: false; reason: 'no-provider' | 'missing-key' | 'missing-model' | 'bad-base-url' };

export function normaliseBaseURL(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.search || url.hash || url.username || url.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Resolves the active provider, or says what is missing. */
export function resolveProvider(settings: Settings, id = settings.activeProvider): ResolveResult {
  if (!id) return { ok: false, reason: 'no-provider' };
  const info = PROVIDERS[id];
  const config = settings.providers[id];
  const baseURL = normaliseBaseURL(config.baseURL || info.defaultBaseURL);
  if (!baseURL) return { ok: false, reason: 'bad-base-url' };
  const apiKey = config.apiKey.trim();
  if (info.keyRequired && !apiKey) return { ok: false, reason: 'missing-key' };
  const model = config.model.trim();
  if (!model) return { ok: false, reason: 'missing-model' };
  return { ok: true, provider: { id, apiKey, model, baseURL } };
}

export const RESOLVE_MESSAGES: Record<Exclude<ResolveResult, { ok: true }>['reason'], string> = {
  'no-provider': 'Choose a model provider in Settings to start chatting.',
  'missing-key': 'Add your API key in Settings.',
  'missing-model': 'Choose a model in Settings.',
  'bad-base-url': 'The base URL in Settings is not a valid http(s) address.',
};
