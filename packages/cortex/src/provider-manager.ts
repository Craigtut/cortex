/**
 * ProviderManager: standalone class wrapping pi-ai for provider discovery,
 * OAuth login/refresh, API key validation, model resolution, and custom
 * endpoint creation.
 *
 * ProviderManager and AgentLoop are fully independent. Neither knows
 * about the other. The consumer creates both, uses ProviderManager for
 * auth/discovery, and provides a getApiKey callback to AgentLoop.
 *
 * The class is the public surface only. Each capability lives in its own
 * module under provider-manager/ (pi-ai loading, OAuth contract, callback
 * page shim, OAuth flows, model catalog, API key validation, model
 * creation), and this file re-exports their public types.
 *
 * Reference: provider-manager.md
 */

import {
  PROVIDER_REGISTRY,
  OAUTH_PROVIDER_IDS,
} from './provider-registry.js';
import type { ProviderInfo, ModelInfo } from './provider-registry.js';
import { wrapModel, type CortexModel } from './model-wrapper.js';
import type { OllamaModelConfig } from './providers/ollama/runtime.js';
import type {
  OAuthCallbacks,
  OAuthResult,
} from './provider-manager/oauth-types.js';
import { OAUTH_CALLBACK_ROUTES } from './provider-manager/oauth-callback-page.js';
import type { OAuthCallbackRoute } from './provider-manager/oauth-callback-page.js';
import { OAuthFlows } from './provider-manager/oauth-flows.js';
import { errorMessageOf } from './error-classifier.js';
import type { AuthOperationOptions, ClassifierApi, ClassifierContext, ClassifierModel, ClassifierOptions, ClassifierResult, CredentialStore, ModelAuth } from '@earendil-works/pi-ai';
import {
  CredentialStatusTracker,
  isAbort,
  loginExpiryOf,
  statusFromFailure,
} from './provider-manager/credential-status.js';
import type { CredentialStatus, CredentialStatusListener } from './provider-manager/credential-status.js';
import { ModelRuntime, requestIdentity } from './model-runtime.js';
import { AccountCatalog, bindCatalog } from './provider-manager/account-catalog.js';
import { listProviderModels } from './provider-manager/model-catalog.js';
import { validateProviderApiKey } from './provider-manager/api-key-validation.js';
import type { ApiKeyValidationResult } from './provider-manager/api-key-validation.js';
import {
  createCustomModel,
  createOllamaModel,
  resolveCatalogModel,
} from './provider-manager/model-factory.js';
import type { CustomModelConfig } from './provider-manager/model-factory.js';

export { OAuthError } from './provider-manager/oauth-types.js';
export type {
  OAuthFlowType,
  OAuthAuthInfo,
  OAuthPromptInfo,
  OAuthCallbacks,
  OAuthCallbackPageStatus,
  OAuthCallbackPageContext,
  OAuthCallbackPageRenderer,
  OAuthMeta,
  OAuthResult,
  OAuthErrorCode,
} from './provider-manager/oauth-types.js';
export type { OAuthCallbackRoute } from './provider-manager/oauth-callback-page.js';
export type {
  CredentialStatus,
  CredentialStatusListener,
  CredentialType,
} from './provider-manager/credential-status.js';
export type {
  ApiKeyValidationResult,
  ApiKeyValidationStatus,
} from './provider-manager/api-key-validation.js';
export type { CustomModelConfig } from './provider-manager/model-factory.js';

// ---------------------------------------------------------------------------
// IProviderManager interface
// ---------------------------------------------------------------------------

export interface ListModelsOptions extends AuthOperationOptions {
  /** Refresh account-specific prices and limits when supported, using the static catalog offline. */
  accountSpecific?: boolean;
  /** Include older generations and alternate IDs from the catalog. */
  includeAll?: boolean;
}

export type ClassificationOptions = Pick<ClassifierOptions, 'apiKey' | 'signal' | 'sessionId' | 'temperature' | 'identity'>;

/**
 * Interface for provider management operations.
 * Consumers can mock this for testing.
 */
export interface IProviderManager {
  // Discovery
  listProviders(): ProviderInfo[];
  listOAuthProviders(): string[];
  listModels(provider: string, options?: ListModelsOptions): Promise<ModelInfo[]>;

  /** Optional for existing host-supplied implementations of the provider interface. */
  refreshModels?: ProviderManager['refreshModels'];
  listClassifierModels?: ProviderManager['listClassifierModels'];
  classify?: ProviderManager['classify'];

  // OAuth
  initiateOAuth(provider: string, callbacks: OAuthCallbacks): Promise<OAuthResult>;
  cancelOAuth(): void;

  // Stored credentials
  getAuth(provider: string): Promise<ModelAuth | undefined>;
  logout(provider: string): Promise<void>;
  checkCredential(provider: string, options?: AuthOperationOptions): Promise<CredentialStatus>;
  getCredentialStatus(provider: string): CredentialStatus | undefined;
  onCredentialStatusChange(listener: CredentialStatusListener): () => void;

  // API Key
  validateApiKey(provider: string, apiKey: string): Promise<ApiKeyValidationResult>;
  checkEnvApiKey(provider: string): string | null;

  // Model Resolution
  resolveModel(provider: string, modelId: string): Promise<CortexModel>;
  createCustomModel(config: CustomModelConfig): Promise<CortexModel>;
  createOllamaModel(config: OllamaModelConfig): Promise<CortexModel>;
}

// ---------------------------------------------------------------------------
// ProviderManager implementation
// ---------------------------------------------------------------------------

/**
 * Construction options for {@link ProviderManager}. Production consumers
 * pass `credentials` (and `ambientCredentials` to opt into env vars);
 * `oauthCallbackRoutes` is a testing seam.
 */
export interface ProviderManagerOptions {
  /**
   * Override the preferred loopback OAuth callback routes (provider ->
   * path/port), which seed the callback-page shim's path match before the
   * authorization URL names the real callback.
   */
  oauthCallbackRoutes?: Record<string, OAuthCallbackRoute> | undefined;
  /**
   * Where provider credentials live: pi's `CredentialStore`, keyed by
   * provider id (`read`, `list`, `modify`, `delete`). `initiateOAuth()`
   * stores the credential it obtains, and `getAuth()` reads and refreshes
   * it under the store's lock, so concurrent requests (a duplex talker,
   * reasoner, and utility calls) refresh a rotating token once. In memory
   * by default; implement it over your own storage, with a cross-process
   * lock in `modify` where several processes share it.
   */
  credentials?: CredentialStore | undefined;
  /**
   * Let `getAuth()` fall back to ambient credentials (provider env vars,
   * Anthropic workload identity federation, AWS profiles, gcloud ADC) for a
   * provider with nothing stored. Default false.
   */
  ambientCredentials?: boolean | undefined;
}

export class ProviderManager implements IProviderManager {
  private readonly oauth: OAuthFlows;
  private readonly credentials: CredentialStore | undefined;
  private readonly credentialStatus = new CredentialStatusTracker();
  private readonly ambientCredentials: boolean;
  private accountCatalog?: AccountCatalog;
  private modelRuntime: ModelRuntime | null = null;

  constructor(options: ProviderManagerOptions = {}) {
    this.credentials = options.credentials;
    this.ambientCredentials = options.ambientCredentials === true;
    this.oauth = new OAuthFlows({
      routes: options.oauthCallbackRoutes ?? OAUTH_CALLBACK_ROUTES,
      runtime: () => this.runtime(),
    });
  }

  /**
   * This manager's pi providers over its credential store. Built on first
   * use: it registers every built-in provider.
   */
  private runtime(): ModelRuntime {
    this.modelRuntime ??= new ModelRuntime(this.ambientCredentials, this.credentials);
    return this.modelRuntime;
  }

  // -----------------------------------------------------------------------
  // Discovery
  // -----------------------------------------------------------------------

  /**
   * List all known providers with their metadata.
   */
  listProviders(): ProviderInfo[] {
    return PROVIDER_REGISTRY;
  }

  /**
   * List provider IDs that support OAuth authentication.
   */
  listOAuthProviders(): string[] {
    return OAUTH_PROVIDER_IDS;
  }

  /**
   * List models available from a provider.
   * Delegates to pi-ai's getModels().
   *
   * @param provider - Provider identifier
   * @returns Array of ModelInfo
   * @throws Error if pi-ai is not installed
   */
  async listModels(provider: string, options?: ListModelsOptions): Promise<ModelInfo[]> {
    if (options?.accountSpecific && provider === 'openrouter') {
      try {
        await this.refreshModels(provider, options);
      } catch {
        options.signal?.throwIfAborted();
        // Offline: reuse a snapshot for the same account, or the bundled catalog.
      }
    }
    const catalog = await this.accountCatalog?.get(provider);
    return listProviderModels(provider, catalog, options?.includeAll);
  }

  /** Refresh the provider's account-specific catalog. Lists and resolved handles then share the snapshot. */
  async refreshModels(provider: string, options?: AuthOperationOptions): Promise<void> {
    this.accountCatalog ??= new AccountCatalog(this.runtime().models);
    await this.accountCatalog.refresh(provider, options?.signal);
  }

  // -----------------------------------------------------------------------
  // Classification
  // -----------------------------------------------------------------------

  /** Configured classifier models, including providers that serve classifiers exclusively. */
  listClassifierModels(provider?: string, options?: AuthOperationOptions): Promise<readonly ClassifierModel<ClassifierApi>[]> {
    return this.runtime().models.getAvailableOfType('classifier', provider, options);
  }

  /** Execute a native classifier. Provider errors and cancellation are represented in stopReason. */
  classify(provider: string, modelId: string, context: ClassifierContext, options: ClassificationOptions = {}): Promise<ClassifierResult> {
    const models = this.runtime().models;
    const model = models.getModelOfType('classifier', provider, modelId);
    if (!model) return Promise.reject(new Error(`Unknown classifier "${modelId}" for provider "${provider}"`));
    const { apiKey, signal, temperature, sessionId, identity } = options;
    return models.classify(model, context, {
      ...(apiKey && { apiKey }),
      ...(signal && { signal }),
      ...(temperature !== undefined && { temperature }),
      ...(sessionId && { sessionId }),
      identity: requestIdentity(identity),
    });
  }

  // -----------------------------------------------------------------------
  // OAuth
  // -----------------------------------------------------------------------

  /**
   * Initiate an OAuth login flow for a provider.
   *
   * @param provider - OAuth provider identifier
   * @param callbacks - UI callbacks for auth URL, prompts, and progress
   * @returns The OAuth credentials and display metadata
   * @throws {OAuthError} `unsupported_provider`, `callback_port_in_use`,
   *   `cancelled`, `timed_out`, or `callback_failed`. Other errors (e.g.
   *   network/token-exchange failures from pi-ai) propagate as-is.
   */
  async initiateOAuth(provider: string, callbacks: OAuthCallbacks): Promise<OAuthResult> {
    const result = await this.oauth.initiate(provider, callbacks);
    // A fresh login: reading it back needs no refresh, so this is local.
    await this.checkCredential(provider).catch(() => undefined);
    return result;
  }

  /**
   * Cancel any in-progress OAuth flow.
   */
  cancelOAuth(): void {
    this.oauth.cancel();
  }

  /**
   * Provider ids Cortex supports an OAuth login for (OAUTH_PROVIDER_IDS)
   * whose installed pi definition ships one. A login pi drops disappears
   * from the list; one pi adds appears once Cortex lists it.
   */
  async listOAuthCapableProviders(): Promise<string[]> {
    return this.oauth.listCapableProviders();
  }

  // -----------------------------------------------------------------------
  // Stored credentials
  // -----------------------------------------------------------------------

  /**
   * Request auth for a provider from the credential store: the key, auth
   * headers, and base URL its stored credential yields, refreshing an
   * expiring OAuth token first under the store's lock. Undefined when
   * nothing is stored (and, without `ambientCredentials`, nothing else is
   * consulted). Rejects when a refresh fails; the credential is kept for a
   * new login. Shaped for AgentLoopConfig.getAuth.
   */
  async getAuth(provider: string): Promise<ModelAuth | undefined> {
    let result;
    try {
      result = await this.runtime().models.getAuth(provider);
    } catch (error) {
      // Only a refusal changes the status: a transient failure or a
      // cancellation says nothing about the credential.
      if (!isAbort(error)) {
        const failed = statusFromFailure(provider, await this.storedType(provider), error);
        if (failed.state === 'expired') this.credentialStatus.record(failed);
      }
      throw error;
    }
    if (result && this.credentialStatus.get(provider)?.state !== 'ok') {
      // Upgrade to ok once (a new login, another process refreshed the
      // store); while already ok, a request costs no extra store read.
      const credential = await this.runtime().credentials.read(provider).catch(() => undefined);
      this.credentialStatus.record({
        state: 'ok',
        provider,
        type: credential?.type ?? 'api_key',
        ...(result.source ? { source: result.source } : {}),
        loginExpiresAt: loginExpiryOf(credential),
      });
    }
    return result?.auth;
  }

  /** Remove a provider's stored credential. */
  async logout(provider: string): Promise<void> {
    await this.runtime().models.logout(provider);
    this.credentialStatus.record({ state: 'missing', provider });
  }

  /**
   * Find out whether a provider's credential works, for showing the user
   * (startup, a provider switch, after a login): not before every request.
   * Requests already keep the status current through `getAuth()`, which
   * {@link onCredentialStatusChange} reports.
   *
   * Makes no model call. An OAuth token that expires soon is refreshed now,
   * under the store's lock, which is the only way to learn whether the login
   * still works; a token with time left is reported `ok` from the store
   * alone. Resolves `unverified`, never rejects, when the refresh could not
   * reach a verdict.
   */
  async checkCredential(provider: string, options?: AuthOperationOptions): Promise<CredentialStatus> {
    const models = this.runtime().models;
    const signal = options?.signal;
    let configured;
    try {
      configured = await models.checkAuth(provider, signal ? { signal } : undefined);
    } catch (error) {
      if (isAbort(error)) throw error;
      return this.credentialStatus.record({ state: 'unverified', provider, message: errorMessageOf(error) });
    }
    if (!configured) return this.credentialStatus.record({ state: 'missing', provider });
    try {
      await models.getAuth(provider, signal ? { signal } : undefined);
    } catch (error) {
      if (isAbort(error)) throw error;
      return this.credentialStatus.record(statusFromFailure(provider, configured.type, error));
    }
    const credential = await this.runtime().credentials.read(provider).catch(() => undefined);
    return this.credentialStatus.record({
      state: 'ok',
      provider,
      type: configured.type,
      ...(configured.source ? { source: configured.source } : {}),
      loginExpiresAt: loginExpiryOf(credential),
    });
  }

  /** The last status recorded for a provider, or undefined before any. */
  getCredentialStatus(provider: string): CredentialStatus | undefined {
    return this.credentialStatus.get(provider);
  }

  /**
   * Hear each change in any provider's credential status, from requests and
   * checks alike. Repeats are dropped: several calls failing on one dead
   * token are one `expired`. Returns an unsubscribe function.
   */
  onCredentialStatusChange(listener: CredentialStatusListener): () => void {
    return this.credentialStatus.subscribe(listener);
  }

  private async storedType(provider: string): Promise<'api_key' | 'oauth'> {
    return (await this.runtime().credentials.read(provider).catch(() => undefined))?.type ?? 'oauth';
  }

  // -----------------------------------------------------------------------
  // API Key
  // -----------------------------------------------------------------------

  /**
   * Validate an API key by making a minimal LLM call (maxTokens: 1).
   *
   * @param provider - The provider to validate against
   * @param apiKey - The API key to validate
   * @returns True if the key is valid, false otherwise
   * @throws Error if pi-ai is not installed
   */
  async validateApiKey(provider: string, apiKey: string): Promise<ApiKeyValidationResult> {
    return validateProviderApiKey(provider, apiKey);
  }

  /**
   * Check whether a provider's API key is available in environment variables.
   *
   * @param provider - The provider to check
   * @returns The API key if found, null otherwise
   */
  checkEnvApiKey(provider: string): string | null {
    const entry = PROVIDER_REGISTRY.find(p => p.id === provider);
    if (!entry?.envVar) return null;
    for (const name of [entry.envVar, ...(entry.envVarAliases ?? [])]) {
      const value = process.env[name];
      if (value && value.length > 0) return value;
    }
    return null;
  }

  // -----------------------------------------------------------------------
  // Model Resolution
  // -----------------------------------------------------------------------

  /**
   * Resolve a provider + model ID into a CortexModel.
   *
   * Only resolves models that pi-ai ships a definition for. For custom or
   * keyless OpenAI-compatible endpoints pi-ai does not know about, use
   * {@link createCustomModel} instead.
   *
   * @param provider - The provider identifier
   * @param modelId - The model identifier
   * @returns A CortexModel handle
   * @throws Error if pi-ai is not installed
   * @throws Error if the provider/model is unknown to pi-ai
   */
  async resolveModel(provider: string, modelId: string): Promise<CortexModel> {
    const catalog = await this.accountCatalog?.get(provider);
    if (!catalog) return resolveCatalogModel(provider, modelId);
    const model = catalog.find(candidate => candidate.id === modelId);
    if (!model) throw new Error(`Unknown model "${modelId}" for provider "${provider}" in the account catalog`);
    return bindCatalog(wrapModel(model, provider, model.id), catalog);
  }

  /**
   * Create a custom model for an OpenAI-compatible endpoint.
   *
   * @param config - Custom model configuration
   * @returns A CortexModel handle
   * @throws Error if pi-ai is not installed
   */
  async createCustomModel(config: CustomModelConfig): Promise<CortexModel> {
    return createCustomModel(config);
  }

  /** Resolve the selected local model's capabilities and actual runtime allocation. */
  async createOllamaModel(config: OllamaModelConfig): Promise<CortexModel> {
    return createOllamaModel(config);
  }
}
