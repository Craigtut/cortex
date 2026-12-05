import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { InspectorProbe, type ProbeOptions } from '../../../src/inspector/probe.js';
import { inspectorPaths, writeInspectorKey, writeInspectorConfig, readInspectorKey } from '../../../src/inspector/key-file.js';
import { startFakeHub, type FakeHub } from '../../helpers/inspector-hub.js';

const FAST = { dialIntervalMs: 20, maxBackoffMs: 40, authTimeoutMs: 500 };

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function tempPaths() {
  return inspectorPaths(mkdtempSync(join(tmpdir(), 'cortex-inspector-')));
}

async function hubWithKey(paths: ReturnType<typeof tempPaths>, key?: Buffer): Promise<FakeHub> {
  const hubKey = key ?? readInspectorKey(paths) ?? writeInspectorKey(paths);
  const hub = await startFakeHub(hubKey);
  writeInspectorConfig(paths, { port: hub.port });
  cleanup.push(() => hub.close());
  return hub;
}

function probe(options: ProbeOptions): InspectorProbe {
  const p = new InspectorProbe({ appName: 'test-app', connection: FAST, env: {}, ...options });
  cleanup.push(() => p.resetForTesting());
  return p;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('InspectorProbe connection', () => {
  it('never dials when the key file does not exist', async () => {
    const paths = tempPaths();
    const hub = await startFakeHub(randomBytes(32));
    cleanup.push(() => hub.close());
    writeInspectorConfig(paths, { port: hub.port });
    const p = probe({ paths });
    p.registerAgent({ mode: 'passthrough' });
    await sleep(150);
    expect(hub.upgrades).toBe(0);

    // Positive precondition: once the key exists the same probe dials, with no restart.
    writeInspectorKey(paths);
    await hub.waitFor(() => hub.upgrades > 0);
  });

  it('starts nothing until an agent registers', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths });
    await sleep(100);
    expect(hub.upgrades).toBe(0);
    expect(p.connectionState).toBe('off');
    p.registerAgent({ mode: 'passthrough' });
    await hub.waitFor(() => hub.hello() !== undefined);
  });

  it('authenticates, announces topology, and stays inactive until enabled', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths });
    const agent = p.registerAgent({ label: 'Animus', mode: 'duplex' });
    agent.registerLoop({ loopPath: 'talker', role: 'talker', modelId: 'fast' });
    await hub.waitFor(() => hub.hello()?.loops.length === 1);
    expect(hub.authenticated).toBe(true);
    expect(hub.hello()).toMatchObject({ appName: 'test-app', agents: [{ agentId: 'a1', label: 'Animus', mode: 'duplex' }] });
    expect(p.active).toBe(false);

    p.emit('log.line', { agentId: 'a1' }, { level: 'info', message: 'before attach' });
    await sleep(80);
    expect(hub.records()).toHaveLength(0);
  });

  it('sends nothing but the challenge to a hub that cannot prove the key', async () => {
    const paths = tempPaths();
    writeInspectorKey(paths);
    const rogue = await hubWithKey(paths, randomBytes(32));
    const p = probe({ paths });
    p.registerAgent({ mode: 'passthrough' });
    await rogue.waitFor(() => rogue.upgrades >= 2);
    expect(rogue.messages.length).toBeGreaterThan(0);
    expect(new Set(rogue.messages.map((m) => m.t))).toEqual(new Set(['auth.challenge']));
    expect(p.isAttached).toBe(false);
  });

  it('streams records with their blobs once enabled, starting with topology and snapshots', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths });
    const states: string[] = [];
    p.onStateChange((s) => states.push(s));
    const agent = p.registerAgent({ mode: 'passthrough' });
    agent.registerLoop({ loopPath: 'main', role: 'main' });
    agent.setSnapshotProvider(() => [
      { domain: 'context', loopPath: 'main', build: (blob) => ({ messages: [blob({ role: 'user', content: 'hi' })] }) },
    ]);
    await hub.waitFor(() => hub.hello() !== undefined);

    hub.command('enable');
    await hub.waitFor(() => p.isAttached);
    expect(p.active).toBe(true);
    p.emit('tool.call_end', { agentId: 'a1', loopPath: 'main' }, (blob) => ({
      toolCallId: 't1', toolName: 'Read', result: blob({ text: 'file contents' }), isError: false,
    }));
    await hub.waitFor(() => hub.records().some((r) => r.kind === 'tool.call_end'));

    const kinds = hub.records().map((r) => r.kind);
    expect(kinds.slice(0, 4)).toEqual(['probe.state', 'agent.registered', 'loop.created', 'state.snapshot']);
    const snapshot = hub.records().find((r) => r.kind === 'state.snapshot')!;
    expect(snapshot.scope).toEqual({ agentId: 'a1', loopPath: 'main' });
    const ref = (snapshot.data.data as { messages: string[] }).messages[0]!;
    expect(JSON.parse(hub.blobs.get(ref)!)).toEqual({ content: 'hi', role: 'user' });
    const end = hub.records().find((r) => r.kind === 'tool.call_end')!;
    expect(hub.blobs.has((end.data as { result: string }).result)).toBe(true);
    expect(states).toEqual(['attached']);
  });

  it('every record arrives after the blobs it references', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths });
    p.registerAgent({ mode: 'passthrough' });
    await hub.waitFor(() => hub.hello() !== undefined);
    hub.command('enable');
    await hub.waitFor(() => p.isAttached);
    for (let i = 0; i < 20; i++) {
      p.emit('tool.call_end', { agentId: 'a1' }, (blob) => ({ toolCallId: `t${i % 5}`, toolName: 'x', result: blob({ i: i % 5 }), isError: false }));
    }
    await hub.waitFor(() => hub.records().filter((r) => r.kind === 'tool.call_end').length === 20);
    const seen = new Set<string>();
    for (const msg of hub.messages) {
      if (msg.t === 'blobs') for (const item of msg.items) seen.add(item.hash);
      if (msg.t === 'records') {
        for (const r of msg.items) {
          if (r.kind === 'tool.call_end') expect(seen.has((r.data as { result: string }).result)).toBe(true);
        }
      }
    }
    // Five distinct results, each sent once.
    const sentBlobs = hub.messages.flatMap((m) => (m.t === 'blobs' ? m.items : []));
    expect(sentBlobs).toHaveLength(5);
  });

  it('goes inactive on disable and on disconnect, then reconnects', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths });
    const states: string[] = [];
    p.onStateChange((s) => states.push(s));
    p.registerAgent({ mode: 'passthrough' });
    await hub.waitFor(() => hub.hello() !== undefined);
    hub.command('enable');
    await hub.waitFor(() => p.isAttached);
    hub.command('disable');
    await hub.waitFor(() => !p.isAttached);
    expect(p.active).toBe(false);

    hub.command('enable');
    await hub.waitFor(() => p.isAttached);
    const upgradesBefore = hub.upgrades;
    hub.dropConnection();
    await hub.waitFor(() => !p.isAttached);
    expect(p.active).toBe(false);
    await hub.waitFor(() => hub.upgrades > upgradesBefore && p.connectionState === 'connected');
    expect(states).toEqual(['attached', 'detached', 'attached', 'detached']);
  });

  it('drops whole entries under backpressure and reports the gap', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths, connection: { ...FAST, queueCapBytes: 64 * 1024 } });
    p.registerAgent({ mode: 'passthrough' });
    await hub.waitFor(() => hub.hello() !== undefined);
    hub.command('enable');
    await hub.waitFor(() => p.isAttached);

    hub.pause();
    const big = 'x'.repeat(16 * 1024);
    for (let i = 0; i < 400; i++) {
      p.emit('tool.call_end', { agentId: 'a1' }, (blob) => ({ toolCallId: `t${i}`, toolName: 'x', result: blob({ i, big }), isError: false }));
    }
    hub.resume();
    await sleep(200);
    p.emit('log.line', { agentId: 'a1' }, { level: 'info', message: 'after' });
    await hub.waitFor(() => hub.records().some((r) => r.kind === 'log.line'), 5000);

    const ends = hub.records().filter((r) => r.kind === 'tool.call_end');
    const gaps = hub.records().filter((r) => r.kind === 'stream.gap');
    expect(ends.length).toBeLessThan(400);
    expect(gaps).toHaveLength(1);
    expect((gaps[0]!.data as { dropped: number }).dropped).toBe(400 - ends.length);
    for (const r of ends) expect(hub.blobs.has((r.data as { result: string }).result)).toBe(true);
  });
});

describe('InspectorProbe switches', () => {
  it('hard off ignores CORTEX_INSPECT=record and never dials', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths, env: { CORTEX_INSPECT: 'record' } });
    p.disable();
    p.registerAgent({ mode: 'passthrough' });
    await sleep(100);
    expect(hub.upgrades).toBe(0);
    expect(p.active).toBe(false);
    expect(existsSync(paths.recordings)).toBe(false);
  });

  it('CORTEX_INSPECT=off behaves as hard off', async () => {
    const paths = tempPaths();
    const hub = await hubWithKey(paths);
    const p = probe({ paths, env: { CORTEX_INSPECT: 'off' } });
    p.registerAgent({ mode: 'passthrough' });
    await sleep(100);
    expect(hub.upgrades).toBe(0);
  });

  it('CORTEX_INSPECT_DIR redirects recordings', () => {
    const paths = tempPaths();
    const target = mkdtempSync(join(tmpdir(), 'cortex-inspector-dir-'));
    const p = probe({ paths, env: { CORTEX_INSPECT: 'record', CORTEX_INSPECT_DIR: target } });
    p.registerAgent({ mode: 'passthrough' });
    expect(p.recordingDir?.startsWith(target)).toBe(true);
    p.resetForTesting();
    expect(readdirSync(target)).toHaveLength(1);
    expect(existsSync(paths.recordings)).toBe(false);
  });

  it('CORTEX_INSPECT=record writes a recording without a hub', () => {
    const paths = tempPaths();
    const p = probe({ paths, env: { CORTEX_INSPECT: 'record' } });
    const agent = p.registerAgent({ mode: 'passthrough' });
    agent.registerLoop({ loopPath: 'main', role: 'main' });
    expect(p.active).toBe(true);
    p.emit('tool.call_end', { agentId: 'a1' }, (blob) => ({ toolCallId: 't', toolName: 'x', result: blob({ out: 1 }), isError: false }));
    p.resetForTesting();

    const [dir] = readdirSync(paths.recordings);
    const root = join(paths.recordings, dir!);
    const meta = JSON.parse(readFileSync(join(root, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ appName: 'test-app', recording: true });
    const records = readFileSync(join(root, 'records.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(records.map((r: { kind: string }) => r.kind)).toEqual(['probe.state', 'agent.registered', 'loop.created', 'tool.call_end']);
    const ref = records[3].data.result as string;
    expect(JSON.parse(readFileSync(join(root, 'blobs', ref.slice(0, 2), `${ref}.json`), 'utf8'))).toEqual({ out: 1 });
  });
});
