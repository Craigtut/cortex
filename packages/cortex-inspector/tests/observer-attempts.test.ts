import { expect, it } from 'vitest';
import { SessionModel } from '../src/model/session-model.js';
import { SessionQueries } from '../src/model/queries.js';

it('groups retries by observer batch and leaves historical attempt counts unknown', () => {
  const model = new SessionModel({ blob: () => undefined });
  const base = { v: 1 as const, ts: 100, hr: 0, scope: { agentId: null, loopPath: 'main' } };
  model.ingest([
    { ...base, seq: 1, kind: 'memory.observer_start', data: { runId: 'm1', trigger: 'buffer' } },
    { ...base, seq: 2, kind: 'memory.observer_start', data: { runId: 'm2', trigger: 'buffer', tracksAttempts: true } },
    { ...base, seq: 3, kind: 'memory.observer_retry', data: { runId: 'm2', attempt: 2, reason: 'provider busy', messageCount: 17 } },
    { ...base, seq: 4, kind: 'memory.observer_end', data: { runId: 'm2', outcome: 'ok', durationMs: 10 } },
  ]);
  const events = new SessionQueries(model).memoryEvents('main');
  expect(events).toHaveLength(2);
  expect(events.find(e => e.id === 'main:m1')?.numbers.attempts).toBeUndefined();
  expect(events.find(e => e.id === 'main:m2')).toMatchObject({
    numbers: { attempts: 2 }, sentence: expect.stringContaining('provider busy'),
  });
});
