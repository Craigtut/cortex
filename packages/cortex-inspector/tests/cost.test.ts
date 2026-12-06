import { describe, expect, it } from 'vitest';
import type { AnyRecord } from '@animus-labs/cortex/inspector';
import { costBreakdown, usageBaselines, type CostCall } from '../src/analysis/cost.js';
import { SessionModel } from '../src/model/session-model.js';
import { SessionQueries } from '../src/model/queries.js';

const usage = (costUsd?: number, tokens = 100) => ({ input: tokens, output: 10, cacheRead: 0, cacheWrite: 0, ...(costUsd !== undefined ? { costUsd } : {}) });
const call = (purpose: CostCall['purpose'], startedAt: number, costUsd?: number, agentId: string | null = 'a1'): CostCall => ({ agentId, purpose, startedAt, usage: usage(costUsd) });
const snapshot = (totalCostUsd: number) => ({ totalCostUsd, turns: 3, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, byCategory: {} });

describe('cost breakdown', () => {
  it('splits recorded spend by purpose, observer and reflector included', () => {
    const cost = costBreakdown([call('turn', 1, 0.5), call('observer', 2, 0.25), call('reflector', 3, 0.1), call('turn', 4, 0.5)], []);
    expect(cost.recordedUsd).toBeCloseTo(1.35);
    expect(cost.byPurpose).toEqual([
      { purpose: 'turn', calls: 2, costUsd: 1 },
      { purpose: 'observer', calls: 1, costUsd: 0.25 },
      { purpose: 'reflector', calls: 1, costUsd: 0.1 },
    ]);
    expect(cost.lifetime).toBeNull();
  });

  it('counts calls that used tokens without a price as unpriced, not free', () => {
    const cost = costBreakdown([call('turn', 1, 0.5), call('observer', 2), { ...call('turn', 3), usage: null }], []);
    expect(cost.unpricedCalls).toBe(1);
  });

  it('adds calls recorded after attach to Cortex\'s own accounting for a lifetime total', () => {
    // Cortex had spent $2 when the hub attached at t=10. A call in flight at attach
    // (started at 5) is already inside that $2 and must not count twice.
    const cost = costBreakdown(
      [call('turn', 5, 0.3), call('turn', 12, 0.5), call('observer', 15, 0.2), call('utility', 16, 0.1, null)],
      [{ agentId: 'a1', ts: 10, usage: snapshot(2) }],
    );
    expect(cost.recordedUsd).toBeCloseTo(1.1);
    expect(cost.lifetime!.costUsd).toBeCloseTo(2 + 0.5 + 0.2 + 0.1);
    expect(cost.lifetime!.beforeAttachUsd).toBeCloseTo(2.8 - 1.1);
  });
});

describe('usage baselines', () => {
  const snap = (agentId: string, loopPath: string | null, totalCostUsd: number, ts = 1) => ({ agentId, loopPath, domain: 'usage', ts, data: snapshot(totalCostUsd) });

  it('prefers an agent\'s own total, and sums top-level loops otherwise, skipping child loops', () => {
    const parents: Record<string, string> = { 'main/sub-1': 'main' };
    const baselines = usageBaselines(
      [snap('facade', null, 5), snap('facade', 'talker', 1), snap('facade', 'reasoner', 4), snap('solo', 'main', 2), snap('solo', 'main/sub-1', 0.5)],
      (loopPath) => parents[loopPath],
    );
    expect(Object.fromEntries(baselines.map((b) => [b.agentId, b.usage.totalCostUsd]))).toEqual({ facade: 5, solo: 2 });
  });
});

describe('exchange cost', () => {
  it('charges a background observer call to the exchange under way when it ran', () => {
    const model = new SessionModel({ blob: () => undefined });
    let seq = 0;
    const rec = (ts: number, kind: string, data: unknown, scope: Record<string, unknown> = {}) =>
      ({ v: 1, seq: ++seq, ts, hr: 0, scope: { agentId: 'a1', loopPath: 'main', ...scope }, kind, data }) as unknown as AnyRecord;
    const response = (callId: string, ts: number, costUsd: number) => rec(ts, 'llm.response', { callId, stopReason: 'stop', usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd }, durationMs: 5 });
    const request = (callId: string, ts: number, purpose: string, runId?: string) =>
      rec(ts, 'llm.request', { callId, purpose, provider: 'p', api: 'a', modelId: 'm', messages: [], tools: [] }, runId ? { runId } : {});
    model.ingest([
      rec(100, 'loop.run_start', { runId: 'r1', attempt: 1 }, { runId: 'r1' }),
      request('c1', 101, 'turn', 'r1'),
      response('c1', 110, 0.5),
      rec(111, 'loop.run_end', { runId: 'r1', outcome: 'ok' }, { runId: 'r1' }),
      // Between runs: the observer works in the background, outside any run.
      request('c2', 150, 'observer'),
      response('c2', 160, 0.2),
    ]);
    const queries = new SessionQueries(model);
    const [exchange] = queries.exchanges();
    expect(exchange!.stats.costUsd).toBeCloseTo(0.7);
    expect(exchange!.stats.backgroundCalls).toBe(1);
    expect(queries.calls({}).find((c) => c.callId === 'c2')!.exchangeId).toBe(exchange!.id);
  });
});
