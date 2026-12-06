import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport, McpServer, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { readInspectorKey, type AnyRecord, type HelloMessage } from '@animus-labs/cortex/inspector';
import { startHub, type Hub } from '../src/hub.js';
import { Store } from '../src/store/store.js';
import { Sessions } from '../src/model/sessions.js';
import { HubSource, StoreSource, type InspectorSource } from '../src/mcp/source.js';
import { registerInspectorTools } from '../src/mcp/tools.js';
import { MCP_INSTRUCTIONS } from '../src/mcp/server.js';
import { mcpToken } from '../src/server/mcp-token.js';
import { agentLookup, agentReference } from '../src/mcp/reference.js';
import type { EntityRef } from '../src/api/types.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SESSION = 'mcp-test-session';

const msg = (role: string, text: string) => JSON.stringify({ role, content: [{ type: 'text', text }], timestamp: 1 });
const BLOBS = [
  { hash: 'sys', json: msg('user', 'You are a test agent.') },
  { hash: 'slotA', json: msg('user', 'memory:\nalpha\nbeta') },
  { hash: 'slotB', json: msg('user', 'memory:\nalpha\nbeta\ngamma') },
  { hash: 'u1', json: msg('user', 'first question') },
  { hash: 'a1', json: msg('assistant', 'first answer') },
  { hash: 'u2', json: msg('user', 'second question') },
];

/** Two turn calls on one loop; the second edits the memory slot, which breaks the cache. */
function records(): AnyRecord[] {
  const scope = { agentId: 'a1', loopPath: 'main', runId: 'r1' };
  let seq = 0;
  const rec = (ts: number, kind: string, data: unknown) => ({ v: 1, seq: ++seq, ts, hr: 0, scope, kind, data }) as unknown as AnyRecord;
  const call = (callId: string, ts: number, messages: string[], usage: { input: number; cacheRead: number; cacheWrite: number }) => [
    rec(ts, 'context.manifest', {
      callId,
      segments: [
        { kind: 'system', range: [0, 1], estTokens: 100 },
        { kind: 'slot', name: 'memory', range: [1, 2], estTokens: 100 },
        { kind: 'tick', range: [2, messages.length], estTokens: 100 },
      ],
      breakpoints: { slotEnd: 2, boundary: 2 },
      removed: { microcompacted: [] },
      messageCount: messages.length,
      preTransformCount: messages.length,
    }),
    rec(ts, 'llm.request', { callId, purpose: 'turn', provider: 'anthropic', api: 'anthropic-messages', modelId: 'test-model', messages, tools: [] }),
    rec(ts + 50, 'llm.response', { callId, message: 'a1', stopReason: 'stop', usage: { ...usage, output: 10 }, durationMs: 50 }),
  ];
  return [
    ...call('c1', 1000, ['sys', 'slotA', 'u1'], { input: 0, cacheRead: 0, cacheWrite: 3000 }),
    ...call('c2', 2000, ['sys', 'slotB', 'u1', 'a1', 'u2'], { input: 0, cacheRead: 1000, cacheWrite: 4000 }),
  ];
}

function seed(store: Store): void {
  const hello: HelloMessage = { t: 'hello', pid: 42, appName: 'mcp-test', cortexVersion: '0.0.0', platform: 'darwin', nodeVersion: 'v24', startedAt: 900, agents: [], loops: [], recording: false };
  store.insertBlobs(BLOBS);
  store.openSession(SESSION, hello, 'recording', 900);
  store.insertRecords(SESSION, records());
  store.endSession(SESSION, 3000);
}

function storeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-inspector-mcp-'));
  const path = join(dir, 'store.db');
  const store = new Store(path);
  seed(store);
  store.close();
  return path;
}

/** A raw JSON-RPC client over the SDK's in-memory transport: tests the wire, not our wrappers. */
async function connect(source: InspectorSource) {
  const server = new McpServer({ name: 'cortex-inspector', version: 'test' }, { instructions: MCP_INSTRUCTIONS });
  registerInspectorTools(server, async () => source);
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (m: JSONRPCMessage) => void>();
  client.onmessage = (m) => {
    const id = (m as { id?: number }).id;
    if (id !== undefined) pending.get(id)?.(m);
  };
  await server.connect(serverSide);
  await client.start();
  cleanup.push(() => server.close());
  let next = 0;
  const rpc = (method: string, params: unknown) =>
    new Promise<{ result?: any; error?: any }>((resolve) => {
      const id = ++next;
      pending.set(id, (m) => resolve(m as never));
      void client.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
    });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCMessage);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res.result.content[0].text as string;
    return { isError: res.result.isError === true, text, json: () => JSON.parse(text) };
  };
  return { init, rpc, call };
}

describe('inspector MCP server', () => {
  it('lists its tools and tells agents how to use them', async () => {
    const source = StoreSource.open(storeFile())!;
    cleanup.push(() => source.close());
    const { init, rpc } = await connect(source);
    expect(init.result.instructions).toContain('get_selection');
    const tools = (await rpc('tools/list', {})).result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['get_selection', 'list_sessions', 'get_session', 'list_calls', 'get_call', 'diff_calls', 'get_message', 'get_tool', 'get_memory', 'list_memory_events', 'get_memory_event', 'list_alerts', 'get_logs', 'get_blob', 'list_exchanges', 'get_exchange', 'list_decisions', 'get_state', 'get_duplex_log', 'search']));
  });

  it('explains a cache break from the store: verdict, the part that changed, and a line diff', async () => {
    const source = StoreSource.open(storeFile())!;
    cleanup.push(() => source.close());
    const { call } = await connect(source);

    const calls = (await call('list_calls')).json();
    expect(calls.sessionId).toBe(SESSION);
    expect(calls.calls.map((c: { callId: string }) => c.callId)).toEqual(['c1', 'c2']);

    const c2 = (await call('get_call', { callId: 'c2', include: ['messages'] })).json();
    expect(c2.cache.verdict).toBe('break');
    expect(c2.cache.firstDifference).toMatchObject({ message: 1, part: 'slot · memory' });
    expect(c2.promptMap.zones.map((z: { zone: string }) => z.zone)).toEqual(['System head', 'Slots', 'Observations', 'History', 'Ephemeral tail', 'Current turn']);
    expect(c2.messages).toHaveLength(5);

    const diff = (await call('diff_calls', { callId: 'c2' })).json();
    expect(diff.against).toBe('c1');
    expect(diff.edited).toHaveLength(1);
    expect(diff.edited[0].part).toBe('slot · memory');
    expect(diff.edited[0].diff).toContain('+ gamma');
    expect(diff.added.map((m: { index: number }) => m.index)).toEqual([3, 4]);

    const message = (await call('get_message', { callId: 'c2', index: 1 })).json();
    expect(message.content).toBe('memory:\nalpha\nbeta\ngamma');
  });

  it('clips long content and reports a missing entity as a tool error', async () => {
    const source = StoreSource.open(storeFile())!;
    cleanup.push(() => source.close());
    const { call } = await connect(source);
    const clipped = (await call('get_message', { callId: 'c2', index: 0, maxChars: 200 })).json();
    expect(clipped.content).toBe('You are a test agent.');
    const missing = await call('get_call', { callId: 'c99' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/c99/);
    const noHub = (await call('get_selection')).json();
    expect(noHub.selection).toBeNull();
  });

  it('copies references the UI hands to agents that name real tools with valid arguments', async () => {
    const source = StoreSource.open(storeFile())!;
    cleanup.push(() => source.close());
    const { rpc, call } = await connect(source);
    const registered = new Set((await rpc('tools/list', {})).result.tools.map((t: { name: string }) => t.name));
    const refs: EntityRef[] = [
      { type: 'call', id: 'c2' },
      { type: 'tool', id: 'toolu_1' },
      { type: 'memory', id: 'main:m1' },
      { type: 'loop', id: 'main' },
      { type: 'exchange', id: 'x1' },
      { type: 'log', id: 7 },
    ];
    for (const ref of refs) {
      const { tool, args } = agentLookup(SESSION, ref);
      expect(registered.has(tool), tool).toBe(true);
      const res = await call(tool, args);
      // Missing fixtures are fine; a schema rejection is not.
      if (res.isError) expect(res.text, `${tool} ${JSON.stringify(args)}`).toMatch(/not found/);
    }
    expect(agentReference(SESSION, { type: 'call', id: 'c2' })).toBe(`Cortex Inspector: call c2 in session ${SESSION}. Look it up with the cortex-inspector MCP server: get_call {"sessionId":"${SESSION}","callId":"c2"}`);
  });

  it('opens the store read-only', () => {
    const store = new Store(storeFile(), { readOnly: true });
    cleanup.push(() => store.close());
    expect(new Sessions(store).list().map((s) => s.id)).toEqual([SESSION]);
    expect(() => store.insertBlobs([{ hash: 'x', json: '1' }])).toThrow();
  });
});

describe('hub MCP bearer', () => {
  async function hub(): Promise<Hub> {
    const home = mkdtempSync(join(tmpdir(), 'cortex-inspector-mcp-hub-'));
    const h = await startHub({ home, port: 0, storePath: ':memory:' });
    cleanup.push(() => h.close());
    seed(h.store);
    return h;
  }

  function get(h: Hub, path: string, headers: Record<string, string>, method = 'GET'): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: h.port, path, method, headers: { host: `127.0.0.1:${h.port}`, ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('serves read-only API requests to the key-derived bearer, and nothing else', async () => {
    const h = await hub();
    const key = readInspectorKey(h.paths)!;
    const bearer = { authorization: `Bearer ${mcpToken(key)}` };
    expect(await get(h, '/api/sessions', bearer)).toBe(200);
    expect(await get(h, '/api/sessions', {})).toBe(401);
    expect(await get(h, '/api/sessions', { authorization: `Bearer ${mcpToken(Buffer.from('not the key'))}` })).toBe(401);
    // A browser page cannot use it: any Origin disqualifies the bearer.
    expect(await get(h, '/api/sessions', { ...bearer, origin: `http://127.0.0.1:${h.port}` })).toBe(401);
    // It cannot write: attach and selection changes need the browser session.
    expect(await get(h, `/api/sessions/${SESSION}/attach`, bearer, 'POST')).toBe(401);
    expect(await get(h, '/api/selection', bearer, 'PUT')).toBe(401);
  });

  it('answers the same through the hub as from the store', async () => {
    const h = await hub();
    const source = await HubSource.probe(h.port, readInspectorKey(h.paths)!);
    expect(source).not.toBeNull();
    const { call } = await connect(source!);
    const c2 = (await call('get_call', { sessionId: SESSION, callId: 'c2' })).json();
    expect(c2.cache.verdict).toBe('break');
    expect(c2.cache.firstDifference.part).toBe('slot · memory');
    const sel = (await call('get_selection')).json();
    expect(sel.note).toMatch(/Nothing is open/);
  });
});
