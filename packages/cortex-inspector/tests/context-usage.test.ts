import { expect, it } from 'vitest';
import { SessionModel } from '../src/model/session-model.js';
import { SessionQueries } from '../src/model/queries.js';
import { calibrate, messageSize } from '../src/analysis/tokens.js';

const base = { v: 1 as const, hr: 0, scope: { agentId: 'a1', loopPath: 'main' } };

function usage(tokens: number, ratio: number, basis: 'measured' | 'anchored' | 'estimate') {
  return {
    tokens, window: 100_000, modelWindow: 200_000, utilization: tokens / 100_000, basis, calibrated: ratio !== 1,
    measured: basis === 'estimate' ? null : { tokens, at: 1 }, ratio, parts: [{ kind: 'tick', tokens }],
  };
}

it('reports the published context tokens and effective window instead of the latest call and model window', () => {
  const model = new SessionModel({ blob: () => undefined });
  model.ingest([
    { ...base, ts: 100, seq: 1, kind: 'loop.created', data: { agentId: 'a1', loopPath: 'main', role: 'main', contextWindow: 200_000 } },
    { ...base, ts: 110, seq: 2, kind: 'llm.request', data: { callId: 'c1', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: [], tools: [] } },
    { ...base, ts: 120, seq: 3, kind: 'llm.response', data: { callId: 'c1', message: 'r', stopReason: 'stop', usage: { input: 1_000, output: 1, cacheRead: 0, cacheWrite: 0 }, durationMs: 10 } },
    { ...base, ts: 130, seq: 4, kind: 'context.usage', data: usage(42_000, 1.4, 'anchored') },
  ] as never);

  const [loop] = new SessionQueries(model).loops();

  expect(loop).toMatchObject({ lastContextTokens: 42_000, contextWindow: 100_000, contextBasis: 'anchored' });
});

it('falls back to the latest call and model window without published context usage', () => {
  const model = new SessionModel({ blob: () => undefined });
  model.ingest([
    { ...base, ts: 100, seq: 1, kind: 'loop.created', data: { agentId: 'a1', loopPath: 'main', role: 'main', contextWindow: 200_000 } },
    { ...base, ts: 110, seq: 2, kind: 'llm.request', data: { callId: 'c1', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: [], tools: [] } },
    { ...base, ts: 120, seq: 3, kind: 'llm.response', data: { callId: 'c1', message: 'r', stopReason: 'stop', usage: { input: 1_000, output: 1, cacheRead: 0, cacheWrite: 0 }, durationMs: 10 } },
  ] as never);

  const [loop] = new SessionQueries(model).loops();

  expect(loop).toMatchObject({ lastContextTokens: 1_000, contextWindow: 200_000, contextBasis: null });
});

it("sizes an in-flight call at the loop's learned ratio", () => {
  const user = messageSize(JSON.stringify({ role: 'user', content: 'z'.repeat(1000) }));
  const segments = [{ kind: 'tick' as const, range: [0, 1] as [number, number], estTokens: 250 }];

  expect(calibrate({ system: null, messages: [user], segments, usage: null, ratio: 1.4 }).total).toBe(350);
  // Measured, the provider's figure wins whatever the ratio.
  expect(calibrate({ system: null, messages: [user], segments, usage: { input: 300, output: 1, cacheRead: 0, cacheWrite: 0 }, ratio: 1.4 }).total).toBe(300);
});

it('applies the ratio Cortex published before the call to its in-flight estimate', () => {
  const blobs = new Map([['m1', JSON.stringify({ role: 'user', content: 'z'.repeat(1000) })]]);
  const model = new SessionModel({ blob: (ref: string) => blobs.get(ref) });
  model.ingest([
    { ...base, ts: 100, seq: 1, kind: 'context.usage', data: usage(5_000, 1.5, 'anchored') },
    { ...base, ts: 101, seq: 2, kind: 'context.manifest', data: { callId: 'c1', segments: [{ kind: 'tick', range: [0, 1], estTokens: 200 }], breakpoints: [], removed: [] } },
    { ...base, ts: 102, seq: 3, kind: 'llm.request', data: { callId: 'c1', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: ['m1'], tools: [] } },
  ] as never);

  expect(model.calls.get('c1')?.calibration?.total).toBe(300);
});
