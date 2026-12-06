import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InspectorProbe } from '../../../src/inspector/probe.js';
import { inspectorPaths, writeInspectorConfig, writeInspectorKey } from '../../../src/inspector/key-file.js';
import { INSPECTOR_PROTOCOL_VERSION } from '../../../src/inspector/protocol/version.js';
import { startFakeHub } from '../../helpers/inspector-hub.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe('protocol version mismatch', () => {
  it('stays dormant against a hub that refuses its version, then attaches once the hub accepts it', async () => {
    const paths = inspectorPaths(mkdtempSync(join(tmpdir(), 'cortex-inspector-')));
    const hub = await startFakeHub(writeInspectorKey(paths));
    cleanup.push(() => hub.close());
    writeInspectorConfig(paths, { port: hub.port });
    // A hub that has dropped this probe's protocol version.
    hub.acceptVersion = (v) => v > INSPECTOR_PROTOCOL_VERSION;
    const probe = new InspectorProbe({ paths, env: {}, appName: 'version-test', connection: { dialIntervalMs: 20, maxBackoffMs: 40, authTimeoutMs: 500 } });
    cleanup.push(() => probe.resetForTesting());
    probe.registerAgent({ mode: 'passthrough' });

    // Refused more than once: the probe keeps retrying rather than giving up or crashing.
    await hub.waitFor(() => hub.upgrades >= 2);
    const challenges = hub.messages.filter((m) => m.t === 'auth.challenge');
    expect(challenges.length).toBeGreaterThanOrEqual(2);
    expect(challenges.every((m) => m.t === 'auth.challenge' && m.v === INSPECTOR_PROTOCOL_VERSION)).toBe(true);
    // Nothing past the challenge: no proof, no hello, no records.
    expect(new Set(hub.messages.map((m) => m.t))).toEqual(new Set(['auth.challenge']));
    expect(probe.isAttached).toBe(false);
    expect(probe.active).toBe(false);

    // Positive precondition for the above: the same probe, against a hub that accepts it, attaches.
    hub.acceptVersion = () => true;
    await hub.waitFor(() => hub.hello() !== undefined);
    hub.command('enable');
    await hub.waitFor(() => probe.isAttached);
    expect(probe.active).toBe(true);
  });
});
