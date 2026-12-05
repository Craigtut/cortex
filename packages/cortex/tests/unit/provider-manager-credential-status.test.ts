/**
 * ProviderManager reports what a provider's credential is good for, so a
 * consumer can tell the user "login expired" before they send anything
 * rather than after. Runs against the installed pi-ai with no network: the
 * Anthropic provider's OAuth refresh is replaced to refuse or to fail on
 * the network.
 */

import { describe, expect, it } from 'vitest';
import { createProvider, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import type { Credential, Provider } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { ProviderManager } from '../../src/provider-manager.js';
import type { CredentialStatus } from '../../src/provider-manager.js';
import { loginExpiryOf } from '../../src/provider-manager/credential-status.js';
import type { ModelRuntime } from '../../src/model-runtime.js';

const HOUR = 60 * 60 * 1000;

const REFUSED = new Error(
  'Anthropic token refresh request failed. url=https://platform.claude.com/v1/oauth/token; details=Error: HTTP request failed. '
  + 'status=400; url=https://platform.claude.com/v1/oauth/token; body={"error": "invalid_grant", "error_description": "Refresh token expired"}',
);

function oauth(expires: number, refresh = 'opaque-refresh'): Credential {
  return { type: 'oauth', access: 'access', refresh, expires };
}

function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(payload)}.signature`;
}

/**
 * A manager over a store holding `credential` for Anthropic, whose OAuth
 * refresh calls `refresh` instead of the network.
 */
async function manager(credential: Credential | undefined, refresh: () => Promise<Credential> = async () => {
  throw new Error('refresh not expected');
}) {
  const credentials = new InMemoryCredentialStore();
  if (credential) await credentials.modify('anthropic', async () => credential);
  const pm = new ProviderManager({ credentials });
  const runtime = (pm as unknown as { runtime(): ModelRuntime }).runtime();
  const real = runtime.models.getProvider('anthropic') as Provider;
  let refreshes = 0;
  runtime.models.setProvider(createProvider({
    id: 'anthropic',
    name: real.name,
    auth: {
      ...(real.auth.apiKey ? { apiKey: real.auth.apiKey } : {}),
      oauth: {
        name: 'Anthropic',
        login: async () => { throw new Error('not in this test'); },
        refresh: async () => { refreshes += 1; return refresh(); },
        toAuth: async (stored) => ({ apiKey: stored.access }),
      },
    },
    models: real.getModels(),
    api: anthropicMessagesApi(),
  }));
  const events: CredentialStatus[] = [];
  pm.onCredentialStatusChange((status) => events.push(status));
  return { pm, credentials, events, refreshes: () => refreshes };
}

describe('ProviderManager.checkCredential', () => {
  it('reports missing when nothing is stored', async () => {
    const { pm } = await manager(undefined);
    expect(await pm.checkCredential('anthropic')).toEqual({ state: 'missing', provider: 'anthropic' });
  });

  it('reports an unexpired login ok from the store alone, without refreshing', async () => {
    const { pm, refreshes } = await manager(oauth(Date.now() + 4 * HOUR));
    const status = await pm.checkCredential('anthropic');
    expect(status).toMatchObject({ state: 'ok', provider: 'anthropic', type: 'oauth' });
    // An opaque refresh token renews the login with no known end.
    expect(status.state === 'ok' && status.loginExpiresAt).toBeUndefined();
    expect(refreshes()).toBe(0);
  });

  it('refreshes an expired access token, and reports ok when the provider accepts', async () => {
    const { pm, refreshes } = await manager(oauth(Date.now() - 1000), async () => oauth(Date.now() + 8 * HOUR, 'rotated'));
    expect(await pm.checkCredential('anthropic')).toMatchObject({ state: 'ok', type: 'oauth' });
    expect(refreshes()).toBe(1);
  });

  it('reports expired when the provider refuses the refresh, and keeps the credential', async () => {
    const stored = oauth(Date.now() - 1000);
    const { pm, credentials } = await manager(stored, async () => { throw REFUSED; });
    const status = await pm.checkCredential('anthropic');
    expect(status).toMatchObject({ state: 'expired', provider: 'anthropic', type: 'oauth' });
    expect(status.state === 'expired' && status.message).toContain('invalid_grant');
    expect(await credentials.read('anthropic')).toEqual(stored);
  });

  it('reports unverified, not expired, when the refresh fails on the network', async () => {
    const { pm } = await manager(oauth(Date.now() - 1000), async () => { throw new TypeError('fetch failed'); });
    expect(await pm.checkCredential('anthropic')).toMatchObject({ state: 'unverified', provider: 'anthropic' });
  });

  it('reports a stored API key ok, with no login expiry', async () => {
    const { pm } = await manager({ type: 'api_key', key: 'sk-ant-test' });
    const status = await pm.checkCredential('anthropic');
    expect(status).toMatchObject({ state: 'ok', type: 'api_key' });
    expect(status.state === 'ok' && status.loginExpiresAt).toBeUndefined();
  });
});

describe('login expiry', () => {
  it('is the token expiry for an OAuth login that cannot refresh', () => {
    expect(loginExpiryOf(oauth(1_800_000_000_000, ''))).toBe(1_800_000_000_000);
  });

  it("is a JWT refresh token's exp", () => {
    expect(loginExpiryOf(oauth(Date.now(), jwt({ exp: 1_900_000_000 })))).toBe(1_900_000_000_000);
  });

  it('is unknown for an opaque refresh token, a JWT without exp, or a key', () => {
    expect(loginExpiryOf(oauth(Date.now(), 'sk-ant-ort01-opaque'))).toBeUndefined();
    expect(loginExpiryOf(oauth(Date.now(), jwt({ sub: 'x' })))).toBeUndefined();
    expect(loginExpiryOf({ type: 'api_key', key: 'k' })).toBeUndefined();
  });

  it('is reported by checkCredential', async () => {
    const expires = Date.now() + 5 * HOUR;
    const { pm } = await manager(oauth(expires, ''));
    expect(await pm.checkCredential('anthropic')).toMatchObject({ state: 'ok', loginExpiresAt: expires });
  });
});

describe('credential status from requests', () => {
  it('reports one expired for several requests failing on the same refused login', async () => {
    const { pm, events } = await manager(oauth(Date.now() - 1000), async () => { throw REFUSED; });

    for (let i = 0; i < 3; i++) await expect(pm.getAuth('anthropic')).rejects.toThrow();

    expect(events.map((event) => event.state)).toEqual(['expired']);
    expect(pm.getCredentialStatus('anthropic')?.state).toBe('expired');
  });

  it('reports ok again once a request resolves after a new login', async () => {
    const { pm, credentials, events } = await manager(oauth(Date.now() - 1000), async () => { throw REFUSED; });
    await expect(pm.getAuth('anthropic')).rejects.toThrow();

    // A login elsewhere (another process, or /login writing the store) replaces it.
    await credentials.modify('anthropic', async () => oauth(Date.now() + 8 * HOUR));
    await pm.getAuth('anthropic');
    await pm.getAuth('anthropic');

    expect(events.map((event) => event.state)).toEqual(['expired', 'ok']);
  });

  it('leaves the status alone when a request fails on the network', async () => {
    const { pm, events } = await manager(oauth(Date.now() + HOUR));
    await pm.getAuth('anthropic');
    await pm.getAuth('anthropic');
    // Precondition: one ok was recorded, and repeats were dropped.
    expect(events.map((event) => event.state)).toEqual(['ok']);

    const { pm: flaky, events: flakyEvents } = await manager(oauth(Date.now() - 1000), async () => {
      throw new TypeError('fetch failed');
    });
    await expect(flaky.getAuth('anthropic')).rejects.toThrow();
    expect(flakyEvents).toEqual([]);
    expect(flaky.getCredentialStatus('anthropic')).toBeUndefined();
  });

  it('reports missing after logout', async () => {
    const { pm, events } = await manager({ type: 'api_key', key: 'sk-ant-test' });
    await pm.getAuth('anthropic');
    await pm.logout('anthropic');
    expect(events.map((event) => event.state)).toEqual(['ok', 'missing']);
  });

  it('keeps resolving auth when a listener throws', async () => {
    const { pm } = await manager({ type: 'api_key', key: 'sk-ant-test' });
    pm.onCredentialStatusChange(() => { throw new Error('consumer bug'); });
    await expect(pm.getAuth('anthropic')).resolves.toMatchObject({ apiKey: 'sk-ant-test' });
  });
});
