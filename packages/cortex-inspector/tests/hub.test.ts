import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { connect } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNonce } from '@animus-labs/cortex/inspector';
import { inspectorProbe } from '../../cortex/src/inspector/probe.js';
import { startHub, type Hub } from '../src/hub.js';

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

function http(h: Hub, path: string, opts: { method?: string; host?: string; origin?: string; cookie?: string; body?: unknown } = {}): Promise<{ status: number; body: string; setCookie?: string }> {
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
});
