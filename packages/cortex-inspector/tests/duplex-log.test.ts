import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryTransport, McpServer, type JSONRPCMessage } from '@modelcontextprotocol/server';
import type { AnyRecord, HelloMessage } from '@animus-labs/cortex/inspector';
import { Store } from '../src/store/store.js';
import { Sessions } from '../src/model/sessions.js';
import { StoreSource } from '../src/mcp/source.js';
import { registerInspectorTools } from '../src/mcp/tools.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const SESSION = 'duplex-log-test';
const text = (role: string, t: string) => JSON.stringify({ role, content: [{ type: 'text', text: t }], timestamp: 1 });

/** Records for one duplex agent, the shape a real session writes. */
function agentRecords(agentId: string, at: number, seqStart: () => number, callDelay = 0): AnyRecord[] {
  const rec = (ts: number, kind: string, data: unknown, loopPath?: string, runId?: string) =>
    ({ v: 1, seq: seqStart(), ts: at + ts, hr: 0, scope: { agentId, ...(loopPath ? { loopPath } : {}), ...(runId ? { runId } : {}) }, kind, data }) as unknown as AnyRecord;
  const log = (ts: number, seq: number, type: string, loopPath: string, extra: Record<string, unknown> = {}) =>
    rec(ts, 'duplex.log_entry', { seq, type, timestamp: at + ts, loopPath, ...extra }, loopPath);
  const call = (ts: number, callId: string, loopPath: string, runId: string) => [
    rec(ts, 'llm.request', { callId, purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: ['u'], tools: [] }, loopPath, runId),
    rec(ts + 5, 'llm.response', { callId, message: 'r', stopReason: 'stop', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, durationMs: 5 }, loopPath, runId),
  ];
  return [
    log(0, 1, 'utterance', 'talker', { content: `question for ${agentId}` }),
    rec(1, 'loop.run_start', { runId: '1', attempt: 1, causeTags: [JSON.stringify({ kind: 'utterance', seq: 1 })] }, 'talker', '1'),
    ...call(2, `${agentId}-c1`, 'talker', '1'),
    rec(10, 'tool.call_start', { toolCallId: `${agentId}-t1`, toolName: 'delegate', args: 'u', callId: `${agentId}-c1` }, 'talker', '1'),
    log(11, 2, 'directive', 'talker', { causedBy: 1, data: { tool: 'delegate', instructions: 'look into the haystack' } }),
    rec(12, 'tool.call_end', { toolCallId: `${agentId}-t1`, toolName: 'delegate', result: 'r', isError: false, durationMs: 2 }, 'talker', '1'),
    rec(13, 'loop.run_end', { runId: '1', outcome: 'ok' }, 'talker', '1'),
    rec(20, 'loop.run_start', { runId: '1', attempt: 1, causeTags: [JSON.stringify({ kind: 'directive', seq: 2 })] }, 'reasoner', '1'),
    ...call(21, `${agentId}-c2`, 'reasoner', '1'),
    log(30, 3, 'delivery', 'reasoner', { causedBy: 2, content: 'found the needle' }),
    rec(31, 'loop.run_end', { runId: '1', outcome: 'ok' }, 'reasoner', '1'),
    rec(40, 'duplex.delivery_decision', { decision: 'delivered', wake: 'when_idle', via: 'idle', heldMs: 9 }),
    rec(40, 'log.line', { level: 'warn', message: 'background needle dead-lettered' }, 'reasoner'),
    rec(41, 'loop.run_start', { runId: '2', attempt: 1 }, 'talker', '2'),
    ...call(42 + callDelay, `${agentId}-c3`, 'talker', '2'),
    rec(60 + callDelay, 'loop.run_end', { runId: '2', outcome: 'ok' }, 'talker', '2'),
    // A later talker turn: the delivery's carrier is the first call after it lands, not any later one.
    rec(80 + callDelay, 'loop.run_start', { runId: '3', attempt: 1 }, 'talker', '3'),
    ...call(81 + callDelay, `${agentId}-c4`, 'talker', '3'),
    rec(90 + callDelay, 'loop.run_end', { runId: '3', outcome: 'ok' }, 'talker', '3'),
  ];
}

/**
 * Agents interleave in time: the second runs 1 ms ahead of the first and
 * its talker answers 10 ms later, so a cross-agent match (the other agent's
 * delivery decision or talker call) is always nearer and would be picked.
 */
function store(agents: string[]): Store {
  const s = new Store(':memory:');
  const hello: HelloMessage = { t: 'hello', pid: 1, appName: 'duplex', cortexVersion: '0', platform: 'darwin', nodeVersion: 'v24', startedAt: 0, agents: [], loops: [], recording: false };
  s.insertBlobs([
    { hash: 'u', json: text('user', 'where is the needle?') },
    { hash: 'r', json: text('assistant', 'The needle is in the haystack, row 7.') },
  ]);
  s.openSession(SESSION, hello, 'recording', 0);
  let seq = 0;
  const next = () => ++seq;
  s.insertRecords(SESSION, agents.flatMap((a, i) => agentRecords(a, 1000 - i, next, i * 10)));
  const rec = (kind: string, data: unknown, loopPath?: string) => ({ v: 1, seq: next(), ts: 500_000, hr: 0, scope: { agentId: agents[0], ...(loopPath ? { loopPath } : {}) }, kind, data }) as unknown as AnyRecord;
  s.insertRecords(SESSION, [
    rec('permission.decision', { toolCallId: 'tp', toolName: 'Write', decision: 'deny', decidedBy: 'hook', reason: 'outside the workspace', waitMs: 1200, askId: 'ask-1' }, 'reasoner'),
    rec('safety.bash', { toolCallId: 'tb', command: 'rm -rf /', decision: 'block', layer: 'catastrophic', reason: 'deletes the root' }, 'reasoner'),
    rec('permission.decision', { toolCallId: 'tr', toolName: 'Read', decision: 'allow', decidedBy: 'auto' }, 'reasoner'),
    rec('state.snapshot', { reason: 'attach', domain: 'budget', data: { maxCostUsd: 5, spentUsd: 1.25 } }, 'reasoner'),
  ]);
  s.endSession(SESSION, 600_000);
  return s;
}

describe('duplex log edges', () => {
  it('links each entry to its cause, effects, run, started runs, landing and issuing tool call', () => {
    const s = store(['a1']);
    const log = new Sessions(s).get(SESSION)!.queries.duplexLog();
    const [utterance, directive, delivery] = log;
    expect(utterance).toMatchObject({ seq: 1, causes: [2], started: [{ loopPath: 'talker', runId: '1', firstCallId: 'a1-c1' }], exchangeId: 'x1' });
    expect(directive).toMatchObject({ seq: 2, causedBy: 1, causes: [3], writtenIn: { loopPath: 'talker', runId: '1' }, issuedBy: { toolCallId: 'a1-t1' } });
    expect(directive!.started).toEqual([{ loopPath: 'reasoner', runId: '1', firstCallId: 'a1-c2' }]);
    // Landed by the scheduler at +40, first carried by the talker call that followed.
    expect(delivery).toMatchObject({ seq: 3, delivered: { via: 'idle', heldMs: 9, inCallId: 'a1-c3' }, exchangeId: 'x1' });
  });

  it('keeps agents apart when several in one process share log seqs and run ids', () => {
    const s = store(['a1', 'a2']);
    const loaded = new Sessions(s).get(SESSION)!;
    const exchanges = loaded.queries.exchanges();
    expect(exchanges.map((x) => x.id).sort()).toEqual(['x1.a1', 'x1.a2']);
    // Each exchange holds its own agent's four calls (the uncaused talker runs follow their agent's delivery).
    expect(exchanges.map((x) => x.stats.calls)).toEqual([4, 4]);
    const log = loaded.queries.duplexLog();
    const second = log.filter((e) => e.agentId === 'a2');
    expect(second.map((e) => e.exchangeId)).toEqual(['x1.a2', 'x1.a2', 'x1.a2']);
    // a2's utterance started a2's run, not a1's run with the same loop and run id.
    expect(second[0]!.started).toEqual([{ loopPath: 'talker', runId: '1', firstCallId: 'a2-c1' }]);
    expect(second[0]!.causes).toEqual([2]);
    expect(second[2]!.delivered).toMatchObject({ ts: 999 + 40, inCallId: 'a2-c3' });
    // a2's talker run opened at the instant a1's utterance was written; a1's own run had not started.
    expect(log.find((e) => e.agentId === 'a1' && e.seq === 1)!.writtenIn).toBeNull();
  });
});

async function mcp(s: Store) {
  const server = new McpServer({ name: 'cortex-inspector', version: 'test' });
  registerInspectorTools(server, async () => new StoreSource(s));
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (m: JSONRPCMessage) => void>();
  client.onmessage = (m) => pending.get((m as { id?: number }).id ?? -1)?.(m);
  await server.connect(serverSide);
  await client.start();
  cleanup.push(() => server.close());
  let next = 0;
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      const id = ++next;
      pending.set(id, resolve);
      void client.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
    });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: { sessionId: SESSION, ...args } });
    return { isError: res.result.isError === true, json: () => JSON.parse(res.result.content[0].text) };
  };
}

describe('state, decisions and search tools', () => {
  it('lists gate decisions, filtered to refusals', async () => {
    const call = await mcp(store(['a1']));
    const all = (await call('list_decisions')).json();
    expect(all).toMatchObject({ total: 3, denied: 2 });
    const denied = (await call('list_decisions', { deniedOnly: true })).json().decisions;
    expect(denied).toEqual([
      expect.objectContaining({ kind: 'permission', decision: 'deny', tool: 'Write', by: 'hook', reason: 'outside the workspace', waitMs: 1200 }),
      expect.objectContaining({ kind: 'safety', decision: 'block', tool: 'Bash', by: 'catastrophic', command: 'rm -rf /' }),
    ]);
  });

  it('reports which state snapshots exist and returns one', async () => {
    const call = await mcp(store(['a1']));
    expect((await call('get_state')).json().available).toEqual([expect.objectContaining({ domain: 'budget', scope: 'loop reasoner' })]);
    expect((await call('get_state', { domain: 'budget' })).json().snapshots[0].data).toEqual({ maxCostUsd: 5, spentUsd: 1.25 });
    expect((await call('get_state', { domain: 'mcp' })).isError).toBe(true);
  });

  it('finds text in messages, responses and log entries, and skips matches only in JSON syntax', async () => {
    const call = await mcp(store(['a1']));
    const needle = (await call('search', { query: 'NEEDLE' })).json().hits;
    const kinds = new Set(needle.map((h: { kind: string }) => h.kind));
    expect(kinds).toEqual(new Set(['message', 'response', 'tool_args', 'tool_result', 'log', 'console']));
    expect(needle.find((h: { kind: string }) => h.kind === 'console')).toMatchObject({ loop: 'reasoner', snippet: 'background needle dead-lettered' });
    expect(needle.find((h: { kind: string }) => h.kind === 'log')).toMatchObject({ logSeq: 3, agentId: 'a1', snippet: 'found the needle' });
    expect(needle.find((h: { kind: string; callId?: string }) => h.kind === 'response' && h.callId === 'a1-c1').snippet).toContain('row 7');
    // "content" is a key in every message blob's JSON, never in its text.
    expect((await call('search', { query: 'content' })).json().hits).toEqual([]);
  });
});
