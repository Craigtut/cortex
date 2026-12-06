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
