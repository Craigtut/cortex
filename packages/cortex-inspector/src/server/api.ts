/**
 * The hub's JSON API under /api, consumed by the web app through TanStack
 * Query. Routes are matched by a small table; every handler returns JSON.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Decision, RefusedConnection, Selection } from '../api/types.js';
import { causalTree } from '../analysis/duplex-log.js';
import { searchSession } from '../analysis/search.js';
import type { Sessions } from '../model/sessions.js';
import type { Store } from '../store/store.js';
import type { BrowserAuth } from './browser-auth.js';

export interface ApiDeps {
  store: Store;
  sessions: Sessions;
  auth: BrowserAuth;
  /** Apps refused for a protocol mismatch, still retrying. */
  refused(): RefusedConnection[];
  attach(sessionId: string, attached: boolean): Promise<{ ok: boolean; error?: string }>;
  /** Ask an attached app for fresh state snapshots (they otherwise date from attach). */
  refreshState(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  selection: { get(): Selection; set(next: Partial<Selection>): Selection };
}

type Params = Record<string, string>;
type Handler = (ctx: { req: IncomingMessage; params: Params; query: URLSearchParams; body: unknown }) => unknown | Promise<unknown>;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function createApi(deps: ApiDeps): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> {
  const session = (id: string | undefined) => {
    const loaded = id ? deps.sessions.get(id) : null;
    if (!loaded) throw new HttpError(404, `No session ${id}`);
    return loaded;
  };

  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler }> = [];
  const route = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' + path.replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
        keys.push(key);
        return '([^/]+)';
      }) + '$',
    );
    routes.push({ method, pattern, keys, handler });
  };

  route('GET', '/api/sessions', () => deps.sessions.list());
  route('GET', '/api/refused', () => deps.refused());
  route('GET', '/api/sessions/:id', ({ params }) => {
    const summary = deps.sessions.summary(params['id']!);
    if (!summary) throw new HttpError(404, `No session ${params['id']}`);
    return summary;
  });
  route('GET', '/api/sessions/:id/exchanges', ({ params }) => session(params['id']).queries.exchanges());
  route('GET', '/api/sessions/:id/calls', ({ params, query }) => {
    const filter: { loopPath?: string; purpose?: string } = {};
    const loop = query.get('loop');
    const purpose = query.get('purpose');
    if (loop) filter.loopPath = loop;
    if (purpose) filter.purpose = purpose;
    return session(params['id']).queries.calls(filter);
  });
  route('GET', '/api/sessions/:id/calls/:callId', ({ params }) => {
    const call = session(params['id']).queries.call(params['callId']!);
    if (!call) throw new HttpError(404, `No call ${params['callId']}`);
    return call;
  });
  route('GET', '/api/sessions/:id/tools', ({ params }) => session(params['id']).queries.tools());
  route('GET', '/api/sessions/:id/tools/:toolCallId', ({ params }) => {
    const tool = session(params['id']).queries.tool(params['toolCallId']!);
    if (!tool) throw new HttpError(404, `No tool call ${params['toolCallId']}`);
    return tool;
  });
  route('GET', '/api/sessions/:id/memory/:loop', ({ params }) => {
    const memory = session(params['id']).queries.memory(params['loop']!);
    if (!memory) throw new HttpError(404, `No loop ${params['loop']}`);
    return memory;
  });
  route('GET', '/api/sessions/:id/memory-events', ({ params, query }) => session(params['id']).queries.memoryEvents(query.get('loop') ?? undefined));
  route('GET', '/api/sessions/:id/logs', ({ params, query }) => {
    const after = Number(query.get('after') ?? 0);
    return session(params['id']).model.logs.filter((line) => line.seq > after).slice(-5000);
  });
  route('GET', '/api/sessions/:id/decisions', ({ params, query }) => {
    const filter: { loopPath?: string; deniedOnly?: boolean; kind?: Decision['kind'] } = {};
    if (query.get('loop')) filter.loopPath = query.get('loop')!;
    if (query.get('denied') === '1') filter.deniedOnly = true;
    const kind = query.get('kind');
    if (kind === 'permission' || kind === 'safety' || kind === 'sandbox') filter.kind = kind;
    return session(params['id']).queries.decisions(filter);
  });
  route('GET', '/api/sessions/:id/gates', ({ params }) => session(params['id']).queries.gates());
  route('GET', '/api/sessions/:id/cache', ({ params }) => session(params['id']).queries.cacheReport());
  route('GET', '/api/sessions/:id/state', ({ params, query }) => {
    const filter: { domain?: string; loopPath?: string } = {};
    if (query.get('domain')) filter.domain = query.get('domain')!;
    if (query.get('loop')) filter.loopPath = query.get('loop')!;
    return session(params['id']).queries.state(filter);
  });
  route('GET', '/api/sessions/:id/duplex-log', ({ params, query }) => {
    const entries = session(params['id']).queries.duplexLog();
    const root = query.get('root');
    return root ? causalTree(entries, Number(root), query.get('agent') ?? undefined) : entries;
  });
  route('GET', '/api/sessions/:id/search', ({ params, query }) => {
    const q = query.get('q') ?? '';
    if (q.trim().length < 2) throw new HttpError(400, 'search needs at least 2 characters');
    return searchSession(session(params['id']).model, deps.store, q, Math.min(Number(query.get('limit') ?? 50) || 50, 500));
  });
  route('GET', '/api/sessions/:id/alerts', ({ params }) => session(params['id']).queries.alerts());
  route('POST', '/api/sessions/:id/attach', ({ params }) => deps.attach(params['id']!, true));
  route('POST', '/api/sessions/:id/detach', ({ params }) => deps.attach(params['id']!, false));
  route('POST', '/api/sessions/:id/snapshot', ({ params }) => deps.refreshState(params['id']!));
  route('GET', '/api/blobs/:hash', ({ params }) => {
    const json = deps.store.blob(params['hash']!);
    if (json === undefined) throw new HttpError(404, `No blob ${params['hash']}`);
    return JSON.parse(json) as unknown;
  });
  route('GET', '/api/selection', () => deps.selection.get());
  route('PUT', '/api/selection', ({ body }) => deps.selection.set((body ?? {}) as Partial<Selection>));

  return async (req, res, url) => {
    const method = req.method ?? 'GET';
    for (const r of routes) {
      if (r.method !== method) continue;
      const match = r.pattern.exec(url.pathname);
      if (!match) continue;
      const params: Params = {};
      r.keys.forEach((key, i) => (params[key] = decodeURIComponent(match[i + 1]!)));
      try {
        const body = method === 'GET' ? undefined : await readJson(req);
        const result = await r.handler({ req, params, query: url.searchParams, body });
        sendJson(res, 200, result);
      } catch (err) {
        if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
        else sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(json);
}

const MAX_BODY = 1024 * 1024;

export function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
