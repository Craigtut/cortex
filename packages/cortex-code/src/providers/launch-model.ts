/**
 * What a new session starts with: provider, model, utility model and effort,
 * resolved from flags, config and the stored defaults. Shared by the
 * interactive `cortex` command and `cortex exec`, so both start the same
 * agent from the same inputs.
 */

import type { CortexModel, ProviderManager, ThinkingLevel } from '@animus-labs/cortex';
import type { CortexCodeConfig } from '../config/config.js';
import type { CredentialStore } from '../config/credentials.js';
import { defaultModelFor, resolveConfiguredModel } from './model-resolution.js';

export interface LaunchModel {
  provider: string;
  modelId: string;
  model: CortexModel;
}

export interface LaunchModelInput {
  config: CortexCodeConfig;
  providerManager: ProviderManager;
  credentialStore: CredentialStore;
  /** `--provider`, when the entry point has one. */
  provider?: string | undefined;
  /** `--model`. */
  modelId?: string | undefined;
  /** Where a fallback notice goes. */
  warn: (message: string) => void;
}

/**
 * The provider and model to start with, or null when no provider is
 * configured (the caller decides between first-run setup and an error).
 */
export async function resolveLaunchModel(input: LaunchModelInput): Promise<LaunchModel | null> {
  const { config, providerManager, credentialStore } = input;
  const defaults = await credentialStore.getDefaults();
  const provider = input.provider ?? config.defaultProvider ?? defaults.provider;
  if (!provider) return null;
  // A stored default model belongs to the stored default provider; a
  // provider named on the command line starts at its own default.
  const storedModel = input.provider !== undefined && input.provider !== defaults.provider
    ? undefined
    : defaults.model;
  let modelId = input.modelId ?? config.defaultModel ?? storedModel ?? defaultModelFor(provider);

  // Local connections resolve through the shared provider configuration.
  const entry = await credentialStore.getProvider(provider);
  if (entry?.method === 'custom' || provider === 'ollama') {
    const model = await resolveConfiguredModel(
      providerManager, provider, modelId, entry, config.ollama, config.contextWindowLimit,
    );
    return { provider, modelId, model };
  }

  try {
    return { provider, modelId, model: await providerManager.resolveModel(provider, modelId) };
  } catch (error) {
    // A stored model id can stop existing under us: pi prunes retired
    // models from its catalog on upgrade (0.80 -> 0.84 dropped 77 across
    // the providers Cortex supports), and resolveModel throws by design on
    // a catalog miss. Left uncaught that is a hard startup failure with no
    // way back in, so fall back to the provider default and say so.
    const fallbackId = defaultModelFor(provider);
    if (fallbackId === modelId) throw error;
    input.warn(
      `Model "${modelId}" is no longer available for provider "${provider}". ` +
      `Falling back to "${fallbackId}". Use /model to pick a different one.`,
    );
    modelId = fallbackId;
    return { provider, modelId, model: await providerManager.resolveModel(provider, fallbackId) };
  }
}

/** The utility model to apply after creation, if one is configured. */
export async function resolveLaunchUtilityModel(
  config: CortexCodeConfig,
  credentialStore: CredentialStore,
  provider: string,
): Promise<string | undefined> {
  return config.defaultUtilityModel ?? await credentialStore.getDefaultUtilityModel(provider) ?? undefined;
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'max'];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** The starting effort: a flag, then config, then the stored default, then 'medium'. */
export async function resolveLaunchEffort(
  config: CortexCodeConfig,
  credentialStore: CredentialStore,
  override?: ThinkingLevel,
): Promise<ThinkingLevel> {
  if (override) return override;
  const raw = config.defaultEffort ?? await credentialStore.getDefaultEffort() ?? 'medium';
  return isThinkingLevel(raw) ? raw : 'medium';
}
