import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INSPECTOR_PROTOCOL_VERSION, appProof, createNonce, hubProof, readInspectorKey } from '@animus-labs/cortex/inspector';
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

/** A hand-driven app socket on the hub's /app endpoint, for handshake tests. */
function rawApp(port: number) {
  const socket = connect(port, '127.0.0.1');
  cleanup.push(() => void socket.destroy());
  let received = '';
  let open = true;
  const closed = new Promise<void>((resolve) => socket.on('close', () => ((open = false), resolve())));
  socket.on('data', (c: Buffer) => (received += c.toString()));
  socket.on('error', () => undefined);
  socket.write(`GET /app HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: cortex-inspector\r\nConnection: Upgrade\r\n\r\n`);
  const upgraded = waitFor(() => received.includes('\r\n\r\n'));
  return {
    closed,
    received: () => received,
    isOpen: () => open,
    destroy: () => socket.destroy(),
    send(message: unknown) {
      void upgraded.then(() => socket.write(JSON.stringify(message) + '\n'));
    },
    async next(t: string): Promise<Record<string, unknown>> {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        const body = received.slice(received.indexOf('\r\n\r\n') + 4);
        found = body.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).find((m) => m['t'] === t);
        return found !== undefined;
      });
      return found!;
    },
  };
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

  it('holds an app on an unsupported protocol open, unattached, and shows it by name until it exits', async () => {
    const h = await hub();
    const login = await http(h, '/api/auth', { method: 'POST', body: { token: h.auth.mintToken() } });
    const cookie = login.setCookie!.split(';')[0]!;
    const refusedList = async () => JSON.parse((await http(h, '/api/refused', { cookie })).body) as Array<{ version: number | null; appName: string | null; pid: number | null; connected: boolean; update: string; attempts: number }>;
    const key = readInspectorKey(h.paths)!;

    const app = rawApp(h.port);
    const nonceA = createNonce();
    app.send({ t: 'auth.challenge', v: INSPECTOR_PROTOCOL_VERSION + 1, nonceA });
    const response = (await app.next('auth.response')) as { nonceH: string; proofH: string };
    expect(response.proofH).toBe(hubProof(key, nonceA, response.nonceH));
    app.send({ t: 'auth.confirm', proofA: appProof(key, nonceA, response.nonceH) });
    await app.next('auth.ok');
    app.send({ t: 'hello', pid: 4242, appName: 'mismatched-app', cortexVersion: '9.0.0', platform: 'darwin', nodeVersion: 'v24', startedAt: Date.now(), agents: [], loops: [], recording: false, somethingNew: true });

    let list = await refusedList();
    for (let i = 0; i < 100 && list.length === 0; i++) list = await new Promise((r) => setTimeout(r, 10)).then(refusedList);
    expect(list).toMatchObject([{ version: INSPECTOR_PROTOCOL_VERSION + 1, appName: 'mismatched-app', pid: 4242, connected: true, update: 'inspector' }]);
    // No session, nothing attached, and the socket stays open so the app stops redialing.
    expect(h.sessions.list()).toEqual([]);
    // Larger than the pre-authentication cap: a parked app's traffic is dropped, not buffered.
    app.send({ t: 'records', items: [{ junk: 'x'.repeat(16 * 1024) }] });
    await new Promise((r) => setTimeout(r, 50));
    expect(app.isOpen()).toBe(true);
    expect(h.sessions.list()).toEqual([]);

    app.destroy();
    await waitFor(() => h.connections().length === 0);
    expect(await refusedList()).toEqual([]);
  });

  it('stops showing outstanding work as live when an app disconnects without recording completion', async () => {
    const h = await hub();
    const key = readInspectorKey(h.paths)!;
    const app = rawApp(h.port);
    const nonceA = createNonce();
    app.send({ t: 'auth.challenge', v: INSPECTOR_PROTOCOL_VERSION, nonceA });
    const response = (await app.next('auth.response')) as { nonceH: string };
    app.send({ t: 'auth.confirm', proofA: appProof(key, nonceA, response.nonceH) });
    await app.next('auth.ok');
    const startedAt = Date.now();
    const sessionId = `${startedAt}-77`;
    app.send({ t: 'hello', pid: 77, appName: 'closing-app', cortexVersion: '0.0.0', platform: 'darwin', nodeVersion: 'v24', startedAt, agents: [], loops: [], recording: false });
    await waitFor(() => h.sessions.isConnected(sessionId));
    const base = { v: 1, hr: 0, scope: { agentId: 'a1', loopPath: 'main', runId: '1' } };
    const requestData = { purpose: 'turn', provider: 'test', api: 'test', modelId: 'model', messages: [], tools: [] };
    app.send({ t: 'records', items: [
      { ...base, ts: startedAt + 1, seq: 1, kind: 'loop.run_start', data: { runId: '1', attempt: 1 } },
      { ...base, ts: startedAt + 2, seq: 2, kind: 'llm.request', data: { ...requestData, callId: 'c1' } },
      { ...base, ts: startedAt + 3, seq: 3, kind: 'llm.response', data: { callId: 'c1', message: 'response', stopReason: 'toolUse', usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, durationMs: 1 } },
      { ...base, ts: startedAt + 4, seq: 4, kind: 'tool.call_start', data: { toolCallId: 't1', toolName: 'Read', args: 'args', callId: 'c1' } },
      { ...base, ts: startedAt + 5, seq: 5, kind: 'llm.request', data: { ...requestData, callId: 'c2' } },
      { ...base, ts: startedAt + 6, seq: 6, kind: 'memory.observer_start', data: { runId: 'm1', trigger: 'buffer' } },
    ] });
    const { model, queries } = h.sessions.get(sessionId)!;
    await waitFor(() => model.version === 6);
    expect(queries.call('c2')).toMatchObject({ inFlight: true, completionMissing: false });
    expect(queries.tool('t1')).toMatchObject({ inFlight: true, completionMissing: false });
    expect(queries.exchanges()[0]).toMatchObject({ inFlight: true, completionMissing: false });
    expect(queries.loops()[0]?.inFlight).toBe(true);
    expect(queries.memoryEvents('main')[0]?.sentence).toContain('running');

    const notices: unknown[] = [];
    h.sessions.onChange((notice) => notices.push(notice));
    app.destroy();
    await waitFor(() => h.connections().length === 0);
    expect(h.sessions.summary(sessionId)?.session.state).toBe('ended');
    expect(notices).toContainEqual({ sessionId, version: 6, kinds: [] });
    expect(model.version).toBe(6);
    expect(queries.call('c2')).toMatchObject({ inFlight: false, completionMissing: true, durationMs: null, responseRef: null, error: null, sentence: expect.stringContaining('no completion recorded') });
    expect(queries.call('c1')).toMatchObject({ inFlight: false, completionMissing: false, durationMs: 1, responseRef: 'response' });
    expect(queries.tool('t1')).toMatchObject({ inFlight: false, completionMissing: true, durationMs: null, resultRef: null });
    expect(queries.exchanges()[0]).toMatchObject({ inFlight: false, completionMissing: true, endedAt: null, stats: { durationMs: null }, sentence: expect.stringContaining('no completion recorded') });
    const run = queries.exchanges()[0]?.steps.find((step) => step.run)?.run;
    expect(run).toMatchObject({ endTs: null, outcome: null });
    expect(run?.calls.find((call) => call.callId === 'c2')).toMatchObject({ inFlight: false, completionMissing: true, durationMs: null });
    expect(queries.loops()[0]?.inFlight).toBe(false);
    expect(queries.memoryEvents('main')[0]).toMatchObject({ endTs: null, outcome: null, sentence: expect.stringContaining('no completion recorded') });
  });

  it('shuts down cleanly with a live app connected, ending its session before the store closes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cortex-inspector-hub-'));
    const h = await startHub({ home, port: 0, storePath: ':memory:' });
    const key = readInspectorKey(h.paths)!;
    const app = rawApp(h.port);
    const nonceA = createNonce();
    app.send({ t: 'auth.challenge', v: INSPECTOR_PROTOCOL_VERSION, nonceA });
    const response = (await app.next('auth.response')) as { nonceH: string };
    app.send({ t: 'auth.confirm', proofA: appProof(key, nonceA, response.nonceH) });
    await app.next('auth.ok');
    app.send({ t: 'hello', pid: 78, appName: 'shutdown-app', cortexVersion: '0.0.0', platform: 'darwin', nodeVersion: 'v24', startedAt: Date.now(), agents: [], loops: [], recording: false });
    await waitFor(() => h.sessions.list().some((s) => s.state === 'connected'));
    const errors: unknown[] = [];
    const onError = (err: unknown) => errors.push(err);
    process.on('uncaughtException', onError);
    try {
      await h.close();
      await app.closed;
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off('uncaughtException', onError);
    }
    expect(errors).toEqual([]);
  });

  it('falls back to the version alone, counted per retry, when a mismatched app fails the handshake', async () => {
    const h = await hub();
    const login = await http(h, '/api/auth', { method: 'POST', body: { token: h.auth.mintToken() } });
    const cookie = login.setCookie!.split(';')[0]!;
    const refusedList = async () => JSON.parse((await http(h, '/api/refused', { cookie })).body) as Array<{ version: number; appName: string | null; connected: boolean; update: string; attempts: number }>;
    const failHandshake = async (v: number) => {
      const app = rawApp(h.port);
      app.send({ t: 'auth.challenge', v, nonceA: createNonce() });
      await app.next('auth.response');
      app.send({ t: 'auth.confirm', proofA: 'a-different-handshake' });
      await app.closed;
      return app;
    };
    // Positive precondition: a supported version that fails the handshake is not a protocol refusal.
    await failHandshake(INSPECTOR_PROTOCOL_VERSION);
    expect(await refusedList()).toEqual([]);

    const first = await failHandshake(INSPECTOR_PROTOCOL_VERSION + 1);
    expect(first.received()).toContain('authentication failed');
    await failHandshake(INSPECTOR_PROTOCOL_VERSION + 1);
    expect(await refusedList()).toMatchObject([{ version: INSPECTOR_PROTOCOL_VERSION + 1, appName: null, connected: false, update: 'inspector', attempts: 2 }]);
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
