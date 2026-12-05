import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialStatus, CredentialStatusListener } from '@animus-labs/cortex';
import { CredentialHealth, formatExpiresIn } from '../../src/session/credential-health.js';

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function setup(result: CredentialStatus | (() => Promise<CredentialStatus>), provider = 'anthropic') {
  let listener: CredentialStatusListener | null = null;
  const checkCredential = vi.fn(typeof result === 'function' ? result : async () => result);
  const app = { updateStatus: vi.fn(), transcript: { addNotification: vi.fn() } };
  let current = provider;
  const health = new CredentialHealth({
    providerManager: {
      checkCredential,
      onCredentialStatusChange: (l: CredentialStatusListener) => { listener = l; return () => { listener = null; }; },
    },
    getProvider: () => current,
    getApp: () => app,
    now: () => NOW,
  });
  return {
    health,
    app,
    checkCredential,
    emit: (status: CredentialStatus) => listener?.(status),
    setProvider: (p: string) => { current = p; },
    lastAlert: () => app.updateStatus.mock.calls.at(-1)?.[0].credentialAlert,
    notifications: () => app.transcript.addNotification.mock.calls.map((call) => call[0] as string),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => vi.useRealTimers());

describe('CredentialHealth at startup', () => {
  it('replaces the model with an expired-login alert and says so once', async () => {
    const t = setup({ state: 'expired', provider: 'anthropic', type: 'oauth', message: 'invalid_grant' });
    t.health.start();
    await flush();
    expect(t.lastAlert()).toEqual({ kind: 'expired', provider: 'anthropic' });
    expect(t.notifications()).toEqual(['anthropic login expired']);
    expect(t.app.transcript.addNotification.mock.calls[0]![2]).toMatchObject({ severity: 'error', action: 'run /login to reconnect' });
  });

  it('shows nothing for a working login with no known end', async () => {
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth' });
    t.health.start();
    await flush();
    expect(t.lastAlert()).toBeNull();
    expect(t.notifications()).toEqual([]);
  });

  it('warns with the hours left when the login ends within 24 hours', async () => {
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth', loginExpiresAt: NOW + 5 * HOUR + 10 * 60_000 });
    t.health.start();
    await flush();
    expect(t.lastAlert()).toEqual({ kind: 'expiring', provider: 'anthropic', expiresAt: NOW + 5 * HOUR + 10 * 60_000 });
    expect(t.notifications()).toEqual(['anthropic login expires in 5 hours']);
    t.health.dispose();
  });

  it('does not warn about a login that ends more than 24 hours out', async () => {
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth', loginExpiresAt: NOW + 30 * HOUR });
    t.health.start();
    await flush();
    expect(t.lastAlert()).toBeNull();
    expect(t.notifications()).toEqual([]);
  });

  it('stays quiet when the check cannot reach a verdict', async () => {
    const t = setup({ state: 'unverified', provider: 'anthropic', message: 'fetch failed' });
    t.health.start();
    await flush();
    expect(t.app.updateStatus).not.toHaveBeenCalled();
    expect(t.notifications()).toEqual([]);
  });

  it('skips providers whose models carry their own key', async () => {
    const t = setup({ state: 'missing', provider: 'ollama' }, 'ollama');
    t.health.start();
    await flush();
    expect(t.checkCredential).not.toHaveBeenCalled();
    expect(t.notifications()).toEqual([]);
  });
});

describe('CredentialHealth during a session', () => {
  it('announces a dead login once per prompt, however many calls hit it', async () => {
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth' });
    t.health.start();
    await flush();

    t.health.onUserPrompt();
    // The turn and the terminal title both fail on the refused refresh.
    t.emit({ state: 'expired', provider: 'anthropic', type: 'oauth', message: 'invalid_grant' });
    t.health.reportRejected();
    t.health.reportRejected();
    expect(t.notifications()).toEqual(['anthropic login expired']);

    t.health.onUserPrompt();
    t.health.reportRejected();
    expect(t.notifications()).toEqual(['anthropic login expired', 'anthropic login expired']);
  });

  it('clears the alert when the login works again', async () => {
    const t = setup({ state: 'expired', provider: 'anthropic', type: 'oauth', message: 'x' });
    t.health.start();
    await flush();
    t.emit({ state: 'ok', provider: 'anthropic', type: 'oauth' });
    expect(t.lastAlert()).toBeNull();
  });

  it("ignores status changes for a provider that isn't active", async () => {
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth' });
    t.health.start();
    await flush();
    t.emit({ state: 'expired', provider: 'openai-codex', type: 'oauth', message: 'x' });
    expect(t.lastAlert()).toBeNull();
    expect(t.notifications()).toEqual([]);
  });

  it('drops a check answer that arrives after a provider switch', async () => {
    let resolveFirst!: (status: CredentialStatus) => void;
    const t = setup(() => new Promise<CredentialStatus>((resolve) => { resolveFirst = resolve; }));
    const first = t.health.check();
    t.setProvider('openai-codex');
    t.checkCredential.mockImplementation(async () => ({ state: 'ok', provider: 'openai-codex', type: 'oauth' }));
    await t.health.check();
    resolveFirst({ state: 'expired', provider: 'anthropic', type: 'oauth', message: 'x' });
    await first;
    expect(t.lastAlert()).toBeNull();
    expect(t.notifications()).toEqual([]);
  });

  it('checks again when an announced login reaches its end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    const t = setup({ state: 'ok', provider: 'anthropic', type: 'oauth', loginExpiresAt: NOW + HOUR });
    await t.health.check();
    t.checkCredential.mockImplementation(async () => ({ state: 'expired', provider: 'anthropic', type: 'oauth', message: 'x' }));
    await vi.advanceTimersByTimeAsync(HOUR + 2000);
    expect(t.lastAlert()).toEqual({ kind: 'expired', provider: 'anthropic' });
    t.health.dispose();
  });
});

describe('formatExpiresIn', () => {
  it('counts down in hours, then minutes', () => {
    expect(formatExpiresIn(5 * HOUR + 59 * 60_000)).toBe('in 5 hours');
    expect(formatExpiresIn(HOUR)).toBe('in 1 hour');
    expect(formatExpiresIn(40 * 60_000)).toBe('in 40 minutes');
    expect(formatExpiresIn(30_000)).toBe('in under a minute');
  });
});
