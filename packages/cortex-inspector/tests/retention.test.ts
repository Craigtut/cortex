import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInspectorKey, writeInspectorKey, type AnyRecord, type HelloMessage } from '@animus-labs/cortex/inspector';
import { inspectorProbe } from '../../cortex/src/inspector/probe.js';
import { Store } from '../src/store/store.js';
import { applyRetention, pruneRecordings } from '../src/store/retention.js';
import { startHub, type Hub } from '../src/hub.js';
import { LINK_PROOF_HEADER, makeLinkProof } from '../src/server/link-proof.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  inspectorProbe.resetForTesting();
});

const DAY = 86_400_000;
const NOW = 100 * DAY;
const hello = (startedAt: number): HelloMessage => ({ t: 'hello', pid: 1, appName: 'retention', cortexVersion: '0', platform: 'darwin', nodeVersion: 'v24', startedAt, agents: [], loops: [], recording: false });

/** A session whose one record refers to `blobs`. */
function addSession(store: Store, id: string, endedAt: number, blobs: string[]): void {
  store.openSession(id, hello(endedAt - 1000), 'recording', endedAt - 1000);
  const record = { v: 1, seq: 1, ts: endedAt, hr: 0, scope: { agentId: null }, kind: 'llm.request', data: { callId: 'c1', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: blobs, tools: [] } };
  store.insertRecords(id, [record as unknown as AnyRecord]);
  store.endSession(id, endedAt);
}
const ref = (n: number) => `blob${String(n).padStart(18, '0')}`; // 22 base64url characters

describe('retention', () => {
  it('prunes sessions past the age limit, keeps connected ones, and collects blobs only they used', () => {
    const store = new Store(':memory:');
    store.insertBlobs([ref(1), ref(2), ref(3)].map((hash) => ({ hash, json: JSON.stringify({ text: hash }) })));
    addSession(store, 'old', NOW - 20 * DAY, [ref(1), ref(2)]);
    addSession(store, 'old-but-live', NOW - 30 * DAY, [ref(3)]);
    addSession(store, 'new', NOW - DAY, [ref(2)]);

    const result = applyRetention(store, { now: NOW, protect: new Set(['old-but-live']) });

    expect(result.deletedSessions).toEqual(['old']);
    expect(store.sessions().map((s) => s.id).sort()).toEqual(['new', 'old-but-live']);
    // ref(1) was only the old session's; ref(2) is shared with a kept session.
    expect(store.hasBlob(ref(1))).toBe(false);
    expect(store.hasBlob(ref(2))).toBe(true);
    expect(store.hasBlob(ref(3))).toBe(true);
    expect(result.deletedBlobs).toBe(1);
  });

  it('keeps blobs a referenced tool list points at', () => {
    const store = new Store(':memory:');
    const list = ref(9);
    store.insertBlobs([{ hash: list, json: JSON.stringify([ref(4), ref(5)]) }, { hash: ref(4), json: '{"name":"Read"}' }, { hash: ref(5), json: '{"name":"Bash"}' }]);
    store.insertBlobs([{ hash: ref(6), json: '{"text":"only the expired session"}' }]);
    addSession(store, 'kept', NOW, [list]);
    addSession(store, 'expired', NOW - 20 * DAY, [ref(6)]);
    const result = applyRetention(store, { now: NOW });
    // Positive precondition: collection ran and took the expired session's blob.
    expect(result.deletedBlobs).toBe(1);
    expect(store.hasBlob(ref(6))).toBe(false);
    expect([list, ref(4), ref(5)].every((h) => store.hasBlob(h))).toBe(true);
  });

  it('drops the oldest sessions until the store fits the size limit', () => {
    const store = new Store(':memory:');
    const big = 'x'.repeat(10_000);
    for (let i = 0; i < 5; i++) {
      store.insertBlobs([{ hash: ref(i), json: JSON.stringify({ text: big }) }]);
      addSession(store, `s${i}`, NOW - (5 - i) * 1000, [ref(i)]);
    }
    const result = applyRetention(store, { now: NOW, policy: { maxAgeMs: 30 * DAY, maxBytes: 25_000 } });
    expect(result.remainingBytes).toBeLessThanOrEqual(25_000);
    expect(store.sessions().map((s) => s.id).sort()).toEqual(['s3', 's4']);
  });

  it('prunes old recordings and never touches a directory that is not one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-inspector-recordings-'));
    const make = (name: string, ageMs: number, meta = true) => {
      const path = join(dir, name);
      mkdirSync(path);
      writeFileSync(join(path, meta ? 'meta.json' : 'notes.txt'), '{}');
      const t = (Date.now() - ageMs) / 1000;
      utimesSync(join(path, meta ? 'meta.json' : 'notes.txt'), t, t);
      return path;
    };
    const old = make('old', 20 * DAY);
    const fresh = make('fresh', DAY);
    const stranger = make('stranger', 40 * DAY, false);
    const { deleted } = pruneRecordings(dir);
    expect(deleted).toEqual([old]);
    expect(existsSync(fresh) && existsSync(stranger)).toBe(true);
  });

  it('creates the store owner-only', () => {
    if (process.platform === 'win32') return;
    const path = join(mkdtempSync(join(tmpdir(), 'cortex-inspector-store-')), 'store.db');
    const store = new Store(path);
    cleanup.push(() => store.close());
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('hub retention and key rotation', () => {
  async function hub(storePath = ':memory:'): Promise<Hub> {
    const home = mkdtempSync(join(tmpdir(), 'cortex-inspector-hub-'));
    const h = await startHub({ home, port: 0, storePath });
    cleanup.push(() => h.close());
    return h;
  }
  const post = (h: Hub, path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: h.port, path, method: 'POST', headers: { host: `127.0.0.1:${h.port}`, ...headers } }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });

  it('prunes on request from the command line only with a key proof', async () => {
    const h = await hub();
    addSession(h.store, 'ancient', Date.now() - 60 * DAY, []);
    expect((await post(h, '/api/prune', {})).status).toBe(401);
    expect(h.store.session('ancient')).toBeDefined();
    const res = await post(h, '/api/prune', { [LINK_PROOF_HEADER]: makeLinkProof(readInspectorKey(h.paths)!) });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).deletedSessions).toEqual(['ancient']);
    expect(h.store.session('ancient')).toBeUndefined();
  });

  it('drops connected apps when the key rotates, and they come back with the new key', async () => {
    const h = await hub();
    inspectorProbe.resetForTesting({ paths: h.paths, env: {}, appName: 'rotate', connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
    inspectorProbe.registerAgent({ mode: 'standalone', label: 'rotating' });
    const waitFor = async (p: () => boolean) => {
      const start = Date.now();
      while (!p()) {
        if (Date.now() - start > 8000) throw new Error('timed out');
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitFor(() => h.connections().some((c) => c.ready));
    const first = h.connections().find((c) => c.ready)!;
    writeInspectorKey(h.paths);
    await waitFor(() => !h.connections().includes(first));
    await waitFor(() => h.connections().some((c) => c.ready));
  }, 15_000);
});
