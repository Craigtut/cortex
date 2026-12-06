/**
 * The hub's node:http server on 127.0.0.1: static web assets, the JSON API,
 * the browser auth exchange, and upgrades for /app (Cortex processes) and
 * /live (the web app's change feed). Every request passes the Host check
 * first; the API and /live also need the session cookie (or, for read-only
 * API requests, the MCP server's key-derived bearer).
 */

import type { PruneResult } from '../store/retention.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { INSPECTOR_UPGRADE_PROTOCOL } from '@animus-labs/cortex/inspector';
import { readJson, sendJson } from './api.js';
import type { BrowserAuth } from './browser-auth.js';

export interface HttpServerDeps {
  auth: BrowserAuth;
  api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
  onApp(socket: Socket): void;
  onLive(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** A one-time UI link when the request carries a valid key-file proof, else null. */
  mintLinkForCli(req: IncomingMessage): string | null;
  /** Apply retention when the request carries a valid key-file proof, else null. */
  pruneForCli(req: IncomingMessage): PruneResult | null;
  /** True for a read-only API request from the MCP server (key-derived bearer, no Origin). */
  mcpAllowed(req: IncomingMessage): boolean;
  webDir: string | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function createHubServer(deps: HttpServerDeps): Server {
  const server = createServer((req, res) => {
    void handle(deps, req, res);
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!deps.auth.hostAllowed(req)) return reject(socket, 403);
    if (url.pathname === '/app') {
      if (String(req.headers.upgrade).toLowerCase() !== INSPECTOR_UPGRADE_PROTOCOL) return reject(socket, 400);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${INSPECTOR_UPGRADE_PROTOCOL}\r\nConnection: Upgrade\r\n\r\n`);
      if (head.length > 0) socket.unshift(head);
      deps.onApp(socket as Socket);
      return;
    }
    if (url.pathname === '/live') {
      if (!deps.auth.originAllowed(req, true) || !deps.auth.isAuthenticated(req)) return reject(socket, 401);
      deps.onLive(req, socket, head);
      return;
    }
    reject(socket, 404);
  });
  return server;
}

async function handle(deps: HttpServerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!deps.auth.hostAllowed(req)) return sendJson(res, 403, { error: 'host not allowed' });
  if (!deps.auth.originAllowed(req, false)) return sendJson(res, 403, { error: 'origin not allowed' });
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (url.pathname === '/api/auth' && req.method === 'POST') {
    const body = (await readJson(req).catch(() => null)) as { token?: unknown } | null;
    const cookie = deps.auth.exchange(body?.token);
    if (!cookie) return sendJson(res, 401, { error: 'token invalid or spent; run `cortex-inspector open` for a fresh link' });
    return sendJson(res, 200, { ok: true }, { 'set-cookie': deps.auth.cookieHeader(cookie) });
  }
  if (url.pathname === '/api/link' && req.method === 'POST') {
    // Command line only: browsers always send an Origin on POST, the CLI never does.
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'origin not allowed' });
    const link = deps.mintLinkForCli(req);
    if (!link) return sendJson(res, 401, { error: 'invalid key proof' });
    return sendJson(res, 200, { url: link });
  }
  if (url.pathname === '/api/prune' && req.method === 'POST') {
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'origin not allowed' });
    const result = deps.pruneForCli(req);
    if (!result) return sendJson(res, 401, { error: 'invalid key proof' });
    return sendJson(res, 200, result);
  }
  if (url.pathname === '/api/whoami') return sendJson(res, 200, { authenticated: deps.auth.isAuthenticated(req) });
  if (url.pathname.startsWith('/api/')) {
    if (!deps.auth.isAuthenticated(req) && !deps.mcpAllowed(req)) return sendJson(res, 401, { error: 'not authenticated' });
    return deps.api(req, res, url);
  }
  serveStatic(deps.webDir, url.pathname, res);
}

function serveStatic(webDir: string | null, pathname: string, res: ServerResponse): void {
  if (!webDir || !existsSync(webDir)) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('The inspector web app is not built. Run `npm run build:web -w packages/cortex-inspector`.');
    return;
  }
  const root = resolve(webDir);
  let file = resolve(join(root, normalize(decodeURIComponent(pathname))));
  if (!file.startsWith(root)) {
    res.writeHead(403);
    res.end();
    return;
  }
  // Client-side routes fall back to the app shell.
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
  const type = MIME[extname(file)] ?? 'application/octet-stream';
  const immutable = file.includes(`${join(root, 'assets')}`);
  res.writeHead(200, {
    'content-type': type,
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(readFileSync(file));
}

function reject(socket: Duplex, status: number): void {
  socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}
