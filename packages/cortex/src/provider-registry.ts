import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import type { ModelPromptCacheLifetimes } from './model-wrapper.js';
import type { ThinkingLevel } from './types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Authentication method supported by a provider. */
export type AuthMethod = 'oauth' | 'api_key';

/** Static metadata for a known LLM provider. */
export interface ProviderInfo {
  /** Provider identifier (e.g., 'anthropic', 'openai', 'google'). */
  id: string;
  /** Human-readable name (e.g., 'Anthropic', 'OpenAI'). */
  name: string;
  /** Supported authentication methods. */
  authMethods: AuthMethod[];
  /** Environment variable name for API key (e.g., 'ANTHROPIC_API_KEY'). */
  envVar?: string | undefined;
  /** Secondary environment variables read by Pi for the same key. */
  envVarAliases?: readonly string[];
  /** API key prefix for client-side type inference (e.g., 'sk-ant-'). */
  keyPrefix?: string | undefined;
  /** URL where users obtain API keys. */
  keyUrl?: string | undefined;
}

/** Metadata about a model available from a provider. */
export interface ModelInfo {
  /** Model identifier (e.g., 'claude-sonnet-4-20250514'). */
  id: string;
  /** Human-readable name (e.g., 'Claude Sonnet 4'). */
  name: string;
  /** Context window size in tokens. */
  contextWindow: number;
  /** Whether the model supports extended thinking. */
  supportsThinking: boolean;
  /**
   * Thinking levels supported by THIS model, weakest first. Per-model, not a
   * global set: read it rather than assuming a fixed ladder.
   */
  supportedThinkingLevels: ThinkingLevel[];
  /** Whether the model supports image input. */
  supportsImages: boolean;
  /** Pricing per million tokens (if available). */
  pricing?: { input: number; output: number } | undefined;
}

// ---------------------------------------------------------------------------
// Provider Registry
// ---------------------------------------------------------------------------

// Pi owns provider membership, display names and authentication methods.
// Its auth resolver does not expose environment variable names for setup UI.
const setupHints: Record<string, Partial<Pick<ProviderInfo, 'envVar' | 'envVarAliases' | 'keyPrefix' | 'keyUrl'>>> = {
  'anthropic': { keyPrefix: 'sk-ant-', keyUrl: 'console.anthropic.com/settings/keys' },
  'openai': { keyPrefix: 'sk-proj-', keyUrl: 'platform.openai.com/api-keys' },
  'azure': { envVar: 'AZURE_OPENAI_API_KEY' },
  'google': { envVar: 'GEMINI_API_KEY', keyUrl: 'aistudio.google.com/apikey' },
  'google-vertex': { envVar: 'GOOGLE_CLOUD_API_KEY' },
  'deepseek': { keyUrl: 'platform.deepseek.com/api_keys' },
  'mistral': { keyUrl: 'console.mistral.ai/api-keys' },
  'groq': { keyUrl: 'console.groq.com/keys' },
  'cerebras': { keyUrl: 'cloud.cerebras.ai' },
  'xai': { keyUrl: 'console.x.ai' },
  'amazon-bedrock': { envVar: 'AWS_BEARER_TOKEN_BEDROCK' },
  'qwen-token-plan': { envVar: 'QWEN_TOKEN_PLAN_TEAM_API_KEY', envVarAliases: ['QWEN_TOKEN_PLAN_API_KEY'] },
  'qwen-token-plan-cn': { envVar: 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', envVarAliases: ['QWEN_TOKEN_PLAN_CN_API_KEY'] },
  'qwen-token-plan-individual': { envVar: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', envVarAliases: ['QWEN_TOKEN_PLAN_API_KEY'] },
  'qwen-token-plan-individual-cn': { envVar: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', envVarAliases: ['QWEN_TOKEN_PLAN_CN_API_KEY'] },
  'openrouter': { keyUrl: 'openrouter.ai/keys' },
  'vercel-ai-gateway': { envVar: 'AI_GATEWAY_API_KEY' },
  'moonshotai': { envVar: 'MOONSHOT_API_KEY' },
  'moonshotai-cn': { envVar: 'MOONSHOT_API_KEY' },
  'huggingface': { envVar: 'HF_TOKEN' },
  'opencode-go': { envVar: 'OPENCODE_API_KEY' },
  'kimi-coding': { envVar: 'KIMI_API_KEY' },
  'cloudflare-workers-ai': { envVar: 'CLOUDFLARE_API_KEY' },
  'cloudflare-ai-gateway': { envVar: 'CLOUDFLARE_API_KEY' },
  'github-copilot': { envVar: 'COPILOT_GITHUB_TOKEN' },
};

export const PROVIDER_REGISTRY: ProviderInfo[] = builtinProviders()
  .filter(provider => provider.getModels().length > 0)
  .map(provider => {
    const authMethods: AuthMethod[] = [];
    // The OpenAI browser flow requires a host-provided device ID.
    if (provider.auth.oauth && provider.id !== 'openai') authMethods.push('oauth');
    if (provider.auth.apiKey) authMethods.push('api_key');
    return {
      id: provider.id,
      name: provider.name,
      authMethods,
      ...(provider.auth.apiKey && { envVar: provider.id.toUpperCase().replaceAll('-', '_') + '_API_KEY' }),
      ...setupHints[provider.id],
    };
  });

export const OAUTH_PROVIDER_IDS = PROVIDER_REGISTRY
  .filter(provider => provider.authMethods.includes('oauth'))
  .map(provider => provider.id);

// ---------------------------------------------------------------------------
// Model Defaults
// ---------------------------------------------------------------------------


/**
 * Per-provider utility model overrides for inference exceptions.
 * Leave empty unless dynamic inference picks a bad utility model for a provider.
 */
export const UTILITY_MODEL_OVERRIDES: Record<string, string> = {};

/** Backwards-compatible alias. Prefer UTILITY_MODEL_OVERRIDES for new code. */
export const UTILITY_MODEL_DEFAULTS = UTILITY_MODEL_OVERRIDES;

// ---------------------------------------------------------------------------
// Cache Retention
// ---------------------------------------------------------------------------

export type CacheRetention = 'none' | 'short' | 'long';

/** Per-provider prompt caching characteristics as implemented in pi-ai. */
export interface ProviderCacheConfig {
  /** Whether pi-ai implements cacheRetention for this provider. */
  supported: boolean;
  /** Short-term cache TTL in ms (0 if unsupported). */
  shortTtlMs: number;
  /** Long-term cache TTL in ms (0 if unsupported). */
  longTtlMs: number;
  /** @deprecated Historical short-write multiplier. Use the Pi model’s cost or request usage. */
  shortWritePremium: number;
  /** @deprecated Historical long-write multiplier. Use the Pi model’s cost or request usage. */
  longWritePremium: number;
  /** @deprecated Historical read multiplier. Use the Pi model’s cost or request usage. */
  readDiscount: number;
  /** Whether the TTL resets on each cache hit. */
  ttlResetsOnHit: boolean;
  /** True if "long" has no cost penalty over "short" (e.g. OpenAI). */
  preferLong: boolean;
}

/**
 * Cache configuration for all known providers.
 *
 * Only Anthropic, Bedrock (Claude), and OpenAI Responses actually implement
 * cacheRetention in pi-ai. All other providers ignore it (no-op).
 */
export const PROVIDER_CACHE_CONFIG: Record<string, ProviderCacheConfig> = {
  anthropic:  { supported: true,  shortTtlMs: 300_000,  longTtlMs: 3_600_000,   shortWritePremium: 1.25, longWritePremium: 2.0, readDiscount: 0.1, ttlResetsOnHit: true,  preferLong: false },
  'amazon-bedrock': { supported: true,  shortTtlMs: 300_000,  longTtlMs: 3_600_000,   shortWritePremium: 1.25, longWritePremium: 2.0, readDiscount: 0.1, ttlResetsOnHit: true,  preferLong: false },
  openai:     { supported: true,  shortTtlMs: 600_000,  longTtlMs: 86_400_000,  shortWritePremium: 1.0,  longWritePremium: 1.0, readDiscount: 0.5, ttlResetsOnHit: true,  preferLong: true  },
  google:     { supported: false, shortTtlMs: 0,        longTtlMs: 0,           shortWritePremium: 1.0,  longWritePremium: 1.0, readDiscount: 1.0, ttlResetsOnHit: false, preferLong: false },
  mistral:    { supported: false, shortTtlMs: 0,        longTtlMs: 0,           shortWritePremium: 1.0,  longWritePremium: 1.0, readDiscount: 1.0, ttlResetsOnHit: false, preferLong: false },
  azure:      { supported: false, shortTtlMs: 0,        longTtlMs: 0,           shortWritePremium: 1.0,  longWritePremium: 1.0, readDiscount: 1.0, ttlResetsOnHit: false, preferLong: false },
};

/**
 * The prompt cache lifetime (ms) a request at `retention` gets: the model's
 * own metadata when it states that tier, else the provider's entry in
 * {@link PROVIDER_CACHE_CONFIG}. Zero when caching is off or unknown.
 */
export function resolvePromptCacheTtlMs(
  provider: string,
  retention: CacheRetention,
  modelPromptCache?: ModelPromptCacheLifetimes,
): number {
  if (retention === 'none') return 0;
  const seconds = modelPromptCache?.[retention];
  if (seconds !== undefined) return Math.max(0, seconds) * 1000;
  const config = PROVIDER_CACHE_CONFIG[provider];
  if (!config?.supported) return 0;
  return retention === 'long' ? config.longTtlMs : config.shortTtlMs;
}

/**
 * Resolve the optimal cache retention setting for a provider and tick interval.
 *
 * Lifetimes come from the model's metadata when given (pi-ai's
 * `Model.promptCache`), else from the provider table, so a model that
 * states its cache is covered even when its provider has no entry.
 *
 * Decision logic:
 * - Providers with preferLong (e.g. OpenAI, free writes): always "long"
 * - Otherwise "short" while the interval fits 90% of the short lifetime
 *   (cheaper writes, the lifetime resets on hit), else "long" when the
 *   model or provider has one (e.g. Anthropic's 1-hour window for sleep ticks)
 * - No known lifetime: "none"
 */
export function resolveCacheRetention(
  provider: string,
  tickIntervalMs: number,
  modelPromptCache?: ModelPromptCacheLifetimes,
): CacheRetention {
  const shortTtlMs = resolvePromptCacheTtlMs(provider, 'short', modelPromptCache);
  const longTtlMs = resolvePromptCacheTtlMs(provider, 'long', modelPromptCache);
  if (shortTtlMs <= 0 && longTtlMs <= 0) return 'none';

  // Providers where long cache is free (e.g. OpenAI): always use long
  if (PROVIDER_CACHE_CONFIG[provider]?.preferLong && longTtlMs > 0) return 'long';

  // Providers with a write cost premium (e.g. Anthropic):
  // use short when the interval fits within the short TTL (with safety margin)
  const SHORT_TTL_SAFETY_MARGIN = 0.9; // 90% of TTL as threshold
  if (shortTtlMs > 0 && tickIntervalMs <= shortTtlMs * SHORT_TTL_SAFETY_MARGIN) return 'short';

  // Interval exceeds short TTL: use long if available
  return longTtlMs > 0 ? 'long' : 'none';
}
