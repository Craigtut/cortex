import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INSPECTOR_PROTOCOL_VERSION, createNonce, readInspectorKey } from '@animus-labs/cortex/inspector';
import { inspectorProbe } from '../../cortex/src/inspector/probe.js';
import { startHub, type Hub } from '../src/hub.js';
import { requestLink } from '../src/running-hub.js';
import { LINK_PROOF_HEADER, makeLinkProof } from '../src/server/link-proof.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  inspectorProbe.resetForTesting();
});

async function hub(): Promise<Hub> {
  const home = mkdtempSync(join(tmpdir(), 'cortex-inspector-hub-'));
  const h = await startHub({ home, port: 0, storePath: ':memory:' });
  cleanup.push(() => h.close());
  return h;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function http(h: Hub, path: string, opts: { method?: string; host?: string; origin?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string; setCookie?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: h.port,
        path,
        method: opts.method ?? 'GET',
        headers: {
          host: opts.host ?? `127.0.0.1:${h.port}`,
          ...(opts.origin ? { origin: opts.origin } : {}),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
          ...(opts.body ? { 'content-type': 'application/json' } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, ...(res.headers['set-cookie'] ? { setCookie: res.headers['set-cookie'][0]! } : {}) }));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

describe('hub', () => {
  it('authenticates a real Cortex probe, opens its session, attaches, and ingests its records', async () => {
    const h = await hub();
    inspectorProbe.resetForTesting({ paths: h.paths, env: {}, appName: 'hub-e2e', connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
    inspectorProbe.registerAgent({ mode: 'standalone', label: 'e2e agent' });
    await waitFor(() => h.connections().some((c) => c.ready));
    const sessionId = h.connections()[0]!.sessionId!;
    expect(h.sessions.list().map((s) => s.appName)).toEqual(['hub-e2e']);
    expect(h.sessions.list()[0]!.state).toBe('connected');

    expect(await h.connections()[0]!.attach()).toBe(true);
    await waitFor(() => inspectorProbe.isAttached);
    // Attaching sends snapshots and topology; the session model folds them.
    await waitFor(() => (h.sessions.summary(sessionId)?.agents.length ?? 0) > 0);
    expect(h.sessions.summary(sessionId)!.agents[0]!.label).toBe('e2e agent');
    expect(h.sessions.list()[0]!.state).toBe('attached');
  });

  it('asks an attached app for fresh state snapshots on request', async () => {
    const h = await hub();
    inspectorProbe.resetForTesting({ paths: h.paths, env: {}, appName: 'hub-e2e', connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
    let asked = 0;
    const handle = inspectorProbe.registerAgent({ mode: 'standalone', label: 'state agent' });
    handle.setSnapshotProvider(() => [{ domain: 'budget', build: () => ({ turns: ++asked }) }]);
    await waitFor(() => h.connections().some((c) => c.ready));
    const sessionId = h.connections()[0]!.sessionId!;
    const turns = () => (h.sessions.get(sessionId)?.queries.state({ domain: 'budget' })[0]?.data as { turns?: number } | undefined)?.turns;
    const login = await http(h, '/api/auth', { method: 'POST', body: { token: h.auth.mintToken() } });
    const cookie = login.setCookie!.split(';')[0]!;

    // Before attach the app refuses: snapshots are only sent while attached.
    expect(JSON.parse((await http(h, `/api/sessions/${sessionId}/snapshot`, { method: 'POST', cookie })).body)).toMatchObject({ ok: false });
    expect(await h.connections()[0]!.attach()).toBe(true);
    await waitFor(() => turns() === 1);
    const res = await http(h, `/api/sessions/${sessionId}/snapshot`, { method: 'POST', cookie });
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    await waitFor(() => turns() === 2);
    expect(JSON.parse((await http(h, '/api/sessions/nope/snapshot', { method: 'POST', cookie })).body)).toEqual({ ok: false, error: 'session is not connected' });
  });

  it('drops an app that cannot prove it holds the key', async () => {
    const h = await hub();
    const socket = connect(h.port, '127.0.0.1');
    cleanup.push(() => void socket.destroy());
    let received = '';
    socket.on('data', (c: Buffer) => (received += c.toString()));
    const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
    socket.write(`GET /app HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nUpgrade: cortex-inspector\r\nConnection: Upgrade\r\n\r\n`);
    await waitFor(() => received.includes('101'));
    socket.write(JSON.stringify({ t: 'auth.challenge', v: 1, nonceA: createNonce() }) + '\n');
    await waitFor(() => received.includes('auth.response'));
    socket.write(JSON.stringify({ t: 'auth.confirm', proofA: 'not-a-real-proof' }) + '\n');
    await closed;
    expect(received).toContain('authentication failed');
    expect(h.sessions.list()).toEqual([]);
  });

  it('shows the UI an app it refuses for a protocol mismatch, once per version, with which side to update', async () => {
    const h = await hub();
    const login = await http(h, '/api/auth', { method: 'POST', body: { token: h.auth.mintToken() } });
    const cookie = login.setCookie!.split(';')[0]!;
    const refusedList = async () => JSON.parse((await http(h, '/api/refused', { cookie })).body) as Array<{ version: number; update: string; attempts: number }>;
    const tryVersion = async (v: number) => {
      const socket = connect(h.port, '127.0.0.1');
      cleanup.push(() => void socket.destroy());
      let received = '';
      socket.on('data', (c: Buffer) => (received += c.toString()));
      const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
      socket.write(`GET /app HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nUpgrade: cortex-inspector\r\nConnection: Upgrade\r\n\r\n`);
      await waitFor(() => received.includes('101'));
      socket.write(JSON.stringify({ t: 'auth.challenge', v, nonceA: createNonce() }) + '\n');
      return { closed, received: () => received };
    };
    // Positive precondition: a supported version is not refused.
    const ok = await tryVersion(INSPECTOR_PROTOCOL_VERSION);
    await waitFor(() => ok.received().includes('auth.response'));
    expect(await refusedList()).toEqual([]);

    const first = await tryVersion(INSPECTOR_PROTOCOL_VERSION + 1);
    await first.closed;
    expect(first.received()).toContain('update cortex-inspector');
    await (await tryVersion(INSPECTOR_PROTOCOL_VERSION + 1)).closed;
    expect(await refusedList()).toMatchObject([{ version: INSPECTOR_PROTOCOL_VERSION + 1, update: 'inspector', attempts: 2 }]);
    expect(h.sessions.list()).toEqual([]);
  });

  it('rejects foreign Host headers, foreign origins, and API calls without a session cookie', async () => {
    const h = await hub();
    expect((await http(h, '/api/sessions', { host: `evil.example:${h.port}` })).status).toBe(403);
    expect((await http(h, '/api/sessions')).status).toBe(401);
    expect((await http(h, '/api/sessions', { origin: 'http://evil.example' })).status).toBe(403);

    const token = h.auth.mintToken();
    const login = await http(h, '/api/auth', { method: 'POST', body: { token } });
    expect(login.status).toBe(200);
    expect(login.setCookie).toMatch(/HttpOnly; SameSite=Strict/);
    const cookie = login.setCookie!.split(';')[0]!;
    expect((await http(h, '/api/sessions', { cookie })).status).toBe(200);
    // The token is spent.
    expect((await http(h, '/api/auth', { method: 'POST', body: { token } })).status).toBe(401);
  });

  it('mints a fresh UI link for a CLI that proves it can read the key file, once per proof', async () => {
    const h = await hub();
    const result = await requestLink(h.paths, h.port);
    expect(result.kind).toBe('link');
    const url = (result as { url: string }).url;
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${h.port}/#token=`));
    // The minted token logs a browser in.
    const token = url.split('#token=')[1]!;
    expect((await http(h, '/api/auth', { method: 'POST', body: { token } })).status).toBe(200);

    const proof = makeLinkProof(readInspectorKey(h.paths)!);
    expect((await http(h, '/api/link', { method: 'POST', headers: { [LINK_PROOF_HEADER]: proof } })).status).toBe(200);
    // Replayed, signed with another key, stale, or sent from a browser: refused.
    expect((await http(h, '/api/link', { method: 'POST', headers: { [LINK_PROOF_HEADER]: proof } })).status).toBe(401);
    const wrong = makeLinkProof(Buffer.alloc(32, 7));
    expect((await http(h, '/api/link', { method: 'POST', headers: { [LINK_PROOF_HEADER]: wrong } })).status).toBe(401);
    const stale = makeLinkProof(readInspectorKey(h.paths)!, Date.now() - 5 * 60_000);
    expect((await http(h, '/api/link', { method: 'POST', headers: { [LINK_PROOF_HEADER]: stale } })).status).toBe(401);
    const fresh = makeLinkProof(readInspectorKey(h.paths)!, Date.now() + 1);
    expect((await http(h, '/api/link', { method: 'POST', origin: `http://127.0.0.1:${h.port}`, headers: { [LINK_PROOF_HEADER]: fresh } })).status).toBe(403);
    expect((await http(h, '/api/link', { method: 'POST' })).status).toBe(401);
  });

  it('reports no hub when nothing listens on the port', async () => {
    const h = await hub();
    const { port, paths } = h;
    await h.close();
    cleanup.length = 0;
    expect(await requestLink(paths, port)).toEqual({ kind: 'none' });
  });
});
