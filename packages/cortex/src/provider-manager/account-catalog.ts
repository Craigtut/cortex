import { createHash } from 'node:crypto';
import { isModelType, type Api, type Model, type MutableModels } from '@earendil-works/pi-ai';
import { personalizeOpenRouterCatalog } from '@earendil-works/pi-ai/providers/openrouter';
import type { CortexModel } from '../model-wrapper.js';

type ChatCatalog = readonly Model<Api>[];
const handleCatalogs = new WeakMap<CortexModel, ChatCatalog>();

/** Keep automatic utility selection in the same catalog as the primary model. */
export function catalogForHandle(handle: CortexModel): ChatCatalog | undefined {
  return handleCatalogs.get(handle);
}

export function bindCatalog(handle: CortexModel, models: ChatCatalog): CortexModel {
  handleCatalogs.set(handle, models);
  return handle;
}

function fingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** One manager's account-specific chat catalog. Pi owns credential resolution and refresh ordering. */
export class AccountCatalog {
  private snapshot?: { fingerprint: string; models: ChatCatalog };

  constructor(private readonly models: MutableModels) {
    const provider = models.getProvider('openrouter');
    if (!provider) return;
    const catalog = provider.getAllModels?.() ?? provider.getModels();
    models.setProvider({
      ...provider,
      refreshModels: async context => {
        if (!context.allowNetwork) return;
        const key = context.credential?.type === 'oauth' ? context.credential.access : context.credential?.key;
        if (!key) return;
        const personal = await personalizeOpenRouterCatalog(catalog, context);
        const snapshot = { fingerprint: fingerprint(key), models: personal.filter(model => isModelType(model, 'chat')) };
        await context.publish({ update: () => { this.snapshot = snapshot; } });
      },
    });
  }

  async refresh(provider: string, signal?: AbortSignal): Promise<void> {
    const result = await this.models.refresh({ providers: [provider], ...(signal && { signal }) });
    signal?.throwIfAborted();
    const error = result.errors.get(provider);
    if (error) throw error;
  }

  async get(provider: string): Promise<ChatCatalog | undefined> {
    if (provider !== 'openrouter' || !this.snapshot) return undefined;
    // If the credential store is offline, only the bundled catalog is safe to return.
    const current = (await this.models.getAuth(provider).catch(() => undefined))?.auth.apiKey;
    const snapshot = this.snapshot;
    return current && fingerprint(current) === snapshot.fingerprint ? snapshot.models : undefined;
  }
}
