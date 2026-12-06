import { describe, expect, it } from 'vitest';
import type { AnyRecord, HelloMessage } from '@animus-labs/cortex/inspector';
import { Store } from '../src/store/store.js';
import { Sessions } from '../src/model/sessions.js';
import { cacheReport, normalizeCause } from '../src/analysis/cache-report.js';
import type { CallState } from '../src/model/state.js';

const SESSION = 'gates-cache';

function session(records: Array<[string, unknown, string?]>, blobs: Array<{ hash: string; json: string }> = []) {
  const store = new Store(':memory:');
  const hello: HelloMessage = { t: 'hello', pid: 1, appName: 'g', cortexVersion: '0', platform: 'darwin', nodeVersion: 'v24', startedAt: 0, agents: [], loops: [], recording: false };
  store.insertBlobs(blobs);
  store.openSession(SESSION, hello, 'recording', 0);
  store.insertRecords(SESSION, records.map(([kind, data, loopPath], i) => ({ v: 1, seq: i + 1, ts: 1000 + i * 10, hr: 0, scope: { agentId: 'a1', loopPath: loopPath ?? 'main' }, kind, data }) as unknown as AnyRecord));
  return new Sessions(store).get(SESSION)!.queries;
}

const start = (id: string, tool: string, args = 'args') => ['tool.call_start', { toolCallId: id, toolName: tool, args }] as [string, unknown];
const end = (id: string, tool: string) => ['tool.call_end', { toolCallId: id, toolName: tool, result: 'args', isError: false, durationMs: 1 }] as [string, unknown];

describe('gates report', () => {
  it('counts tool calls at each gate, once per call', () => {
    const q = session(
      [
        start('ok', 'Read'), ['permission.decision', { toolCallId: 'ok', toolName: 'Read', decision: 'allow', decidedBy: 'hook', askId: 'k1' }], end('ok', 'Read'),
        start('denied', 'Write'), ['permission.decision', { toolCallId: 'denied', toolName: 'Write', decision: 'deny', decidedBy: 'hook', reason: 'no', askId: 'k2' }], end('denied', 'Write'),
        start('blocked', 'Bash'), ['permission.decision', { toolCallId: 'blocked', toolName: 'Bash', decision: 'allow', decidedBy: 'hook' }],
        ['safety.bash', { toolCallId: 'blocked', command: 'rm -rf /', decision: 'block', layer: 'catastrophic' }],
        ['safety.bash', { toolCallId: 'blocked', command: 'rm -rf /', decision: 'block', layer: 'catastrophic' }], end('blocked', 'Bash'),
        start('boxed', 'Bash'), ['safety.sandbox', { toolCallId: 'boxed', kind: 'network', detail: 'example.com', escalatable: true }], end('boxed', 'Bash'),
        start('cut', 'Bash'),
        ['permission.ask', { askId: 'k2', kind: 'write', state: 'opened' }],
        ['permission.ask', { askId: 'k2', kind: 'write', state: 'voiced' }],
        ['permission.ask', { askId: 'k2', kind: 'write', state: 'settled' }],
      ],
      [{ hash: 'args', json: JSON.stringify({ file_path: '/etc/hosts', limit: 5 }) }],
    );
    const gates = q.gates();
    expect(gates.funnel).toEqual({ requested: 5, permissionDenied: 1, safetyBlocked: 1, executed: 2, unfinished: 1, sandboxDenied: 1 });
    // The headline argument, not the JSON.
    expect(gates.decisions.find((d) => d.toolCallId === 'ok')!.args).toBe('/etc/hosts');
    expect(gates.decisions.find((d) => d.kind === 'safety')!.args).toBe('rm -rf /');
    expect(gates.asks).toEqual([expect.objectContaining({ askId: 'k2', kind: 'write', voicedAt: expect.any(Number), settledAt: expect.any(Number), decision: 'deny' })]);
  });
});

const call = (over: Partial<CallState> & { callId: string }): CallState =>
  ({ loopPath: 'main', purpose: 'turn', modelId: 'm', startedAt: 0, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 }, cache: null, ...over }) as CallState;
const cache = (verdict: string, extra: Record<string, unknown> = {}) => ({ verdict, read: 0, written: 0, uncached: 0, lostTokens: 0, divergence: null, expired: null, ...extra }) as unknown as CallState['cache'];

describe('cache report', () => {
  it('groups breaks by cause without message indices, ranked by tokens lost', () => {
    const report = cacheReport(
      [
        call({ callId: 'c1', startedAt: 1, cache: cache('break', { lostTokens: 100, divergence: { index: 3, cause: "The previous turn's ephemeral block at message 3 was dropped" } }) }),
        call({ callId: 'c2', startedAt: 2, cache: cache('break', { lostTokens: 200, divergence: { index: 9, cause: "The previous turn's ephemeral block at message 9 was dropped" } }) }),
        call({ callId: 'c3', startedAt: 3, cache: cache('break', { lostTokens: 5000, divergence: { index: 1, cause: 'Slot "memory" changed' } }) }),
        call({ callId: 'c4', startedAt: 4, cache: cache('hit', { read: 900, divergence: { index: 1, cause: 'The volatile tail changed, as designed' } }) }),
        call({ callId: 'c5', startedAt: 5, cache: cache('miss', { expired: { idleMs: 600_000, retentionMs: 300_000 } }) }),
      ],
      [],
    );
    expect(report.causes).toEqual([
      { cause: 'Slot "memory" changed', breaks: 1, lostTokens: 5000, callIds: ['c3'] },
      { cause: "The previous turn's ephemeral block was dropped", breaks: 2, lostTokens: 300, callIds: ['c1', 'c2'] },
      { cause: 'The cache expired while idle', breaks: 1, lostTokens: 0, callIds: ['c5'] },
    ]);
    expect(report.expired).toEqual({ count: 1, maxIdleMs: 600_000, retentionMs: 300_000 });
    expect(report.calls.find((c) => c.callId === 'c4')!.cause).toBeNull();
  });

  it('names models that never cached and splits cost by loop', () => {
    const cached = { input: 10, output: 1, cacheRead: 50, cacheWrite: 0, costUsd: 0.5 };
    const report = cacheReport(
      [
        call({ callId: 'a', modelId: 'never', loopPath: 'main/sub' }),
        call({ callId: 'b', modelId: 'never', loopPath: 'main/sub' }),
        call({ callId: 'c', modelId: 'once', usage: cached }),
        call({ callId: 'd', modelId: 'once' }),
        call({ callId: 'e', modelId: 'single' }),
      ],
      [],
    );
    expect(report.uncachedModels).toEqual([{ modelId: 'never', calls: 2 }]);
    expect(report.byLoop).toEqual([
      { loopPath: 'main', calls: 3, costUsd: 0.52, read: 50, input: 80 },
      { loopPath: 'main/sub', calls: 2, costUsd: 0.02, read: 0, input: 20 },
    ]);
  });

  it('normalizes every message index in a cause', () => {
    expect(normalizeCause('a at message 12 then at message 3')).toBe('a then');
  });
});
