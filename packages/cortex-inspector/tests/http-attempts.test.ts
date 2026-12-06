import { expect, it } from 'vitest';
import { SessionModel } from '../src/model/session-model.js';
import { SessionQueries } from '../src/model/queries.js';

it('keeps retried HTTP responses with their call, including records from older probes', () => {
  const model = new SessionModel({ blob: () => undefined });
  const base = { v: 1 as const, ts: 100, hr: 0, scope: { agentId: null } };
  model.ingest([
    { ...base, seq: 1, kind: 'llm.request', data: { callId: 'c1', purpose: 'turn', provider: 'test', api: 'test', modelId: 'model', messages: [], tools: [] } },
    { ...base, seq: 2, kind: 'llm.response_headers', data: { callId: 'c1', status: 429, headers: { 'retry-after': '5' } } },
    { ...base, seq: 3, kind: 'llm.response_headers', data: { callId: 'c1', attempt: 2, status: 200, headers: {} } },
  ]);
  expect(new SessionQueries(model).call('c1')?.httpAttempts).toEqual([
    { attempt: 1, status: 429, retryAfter: '5' }, { attempt: 2, status: 200 },
  ]);
});

it('raises an alert when the app reports that its own instrumentation failed', () => {
  const model = new SessionModel({ blob: () => undefined });
  model.ingest([{ v: 1, ts: 100, hr: 0, seq: 1, scope: { agentId: 'a1', loopPath: 'main' }, kind: 'probe.error', data: { site: 'emit:llm.payload', message: 'circular structure' } }]);
  expect(new SessionQueries(model).alerts()).toMatchObject([{ kind: 'probe_error', severity: 'warning', loopPath: 'main', message: expect.stringContaining('emit:llm.payload: circular structure') }]);
});

it('links a model call a tool made to that tool call, both ways, even when the call comes first', () => {
  const model = new SessionModel({ blob: () => undefined });
  const base = { v: 1 as const, hr: 0, scope: { agentId: 'a1', loopPath: 'main' } };
  const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.002 };
  model.ingest([
    { ...base, ts: 100, seq: 1, kind: 'llm.request', data: { callId: 'c2', purpose: 'bash_classifier', provider: 'p', api: 'a', modelId: 'm', messages: [], tools: [], parentToolCallId: 'toolu_1' } },
    { ...base, ts: 110, seq: 2, kind: 'llm.response', data: { callId: 'c2', message: 'r', stopReason: 'stop', usage, durationMs: 10 } },
    { ...base, ts: 120, seq: 3, kind: 'tool.call_start', data: { toolCallId: 'toolu_1', toolName: 'Bash', args: 'a', callId: 'c1' } },
    { ...base, ts: 130, seq: 4, kind: 'llm.request', data: { callId: 'c3', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm', messages: [], tools: [] } },
  ] as never);
  const q = new SessionQueries(model);
  expect(q.tool('toolu_1')).toMatchObject({ toolName: 'Bash', sideCalls: [{ callId: 'c2', purpose: 'bash_classifier', costUsd: 0.002 }] });
  expect(q.calls().map((c) => [c.callId, c.parentToolCallId])).toEqual([['c2', 'toolu_1'], ['c3', null]]);
});
