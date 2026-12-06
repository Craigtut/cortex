import { describe, expect, it } from 'vitest';
import { groupExchanges } from '../src/analysis/exchanges.js';
import type { LogEntryState, RunState } from '../src/model/state.js';

function entry(seq: number, type: string, ts: number, extra: Partial<LogEntryState> = {}): LogEntryState {
  return { seq, type, timestamp: ts, recordTs: ts, agentId: null, loopPath: extra.loopPath ?? 'talker', ...extra };
}

function run(loopPath: string, runId: string, startedAt: number, endedAt: number | null, cause?: { kind: string; seq: number }): RunState {
  return { key: `${loopPath}#${runId}`, agentId: null, loopPath, runId, startedAt, endedAt, outcome: 'ok', error: null, causeTags: cause ? [cause] : [], callIds: [], toolCallIds: [] };
}

describe('groupExchanges', () => {
  // The shape a real duplex session records (see docs/inspector/product-design.md):
  // utterance -> talker run -> directive -> reasoner run -> delivery -> an
  // uncaused talker run that speaks the answer.
  const log = [
    entry(2, 'utterance', 100, { content: 'what is this repo?' }),
    entry(3, 'directive', 110, { causedBy: 2 }),
    entry(4, 'reply', 120, { causedBy: 2, content: 'checking' }),
    entry(5, 'delivery', 300, { causedBy: 3, loopPath: 'reasoner' }),
    entry(6, 'reply', 320, { content: 'it is Cortex' }),
    entry(7, 'utterance', 400, { content: 'and the tests?' }),
    entry(8, 'reply', 420, { causedBy: 7, content: 'vitest' }),
  ];
  const runs = [
    run('talker', '1', 101, 125, { kind: 'utterance', seq: 2 }),
    run('reasoner', '1', 111, 299, { kind: 'directive', seq: 3 }),
    run('talker', '2', 305, 330),
    run('reasoner/task-1', '1', 150, 250),
    run('talker', '3', 401, 425, { kind: 'utterance', seq: 7 }),
  ];

  it('opens one exchange per utterance and follows causation, cause tags and the delivery rule', () => {
    const { groups, byRun, byEntry } = groupExchanges(log, runs);
    expect(groups.map((g) => g.id)).toEqual(['x2', 'x7']);
    expect(byRun.get('talker#1')).toBe('x2');
    expect(byRun.get('reasoner#1')).toBe('x2');
    // No cause tag: woken by the delivery, so it belongs to the delivery's exchange.
    expect(byRun.get('talker#2')).toBe('x2');
    // A sub-agent joins the exchange of its parent's run at the time.
    expect(byRun.get('reasoner/task-1#1')).toBe('x2');
    // The uncaused reply was spoken in talker run 2.
    expect(byEntry.get(':6')).toBe('x2');
    expect(byRun.get('talker#3')).toBe('x7');
    expect(byEntry.get(':8')).toBe('x7');
  });

  it('makes each top-level run its own exchange when there is no session log', () => {
    const { groups } = groupExchanges([], [run('main', '1', 10, 20), run('main', '2', 30, 40)]);
    // The first run opens an exchange; later runs with no log join the latest one.
    expect(groups).toHaveLength(1);
    expect(groups[0]!.runs.map((r) => r.runId)).toEqual(['1', '2']);
  });
});
