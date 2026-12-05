/**
 * The session stream over a real CortexAgent (docs/cortex/session-stream.md).
 *
 * Driven through the scripted-pi scenario harness in both modes, so every
 * event comes from the facade's real log, bridge, callbacks and settlement
 * predicate. What these pin down:
 *
 * - order: session.opened first, log entries and tool calls as they happen,
 *   settled last;
 * - settlement in duplex means the relayed result, not the acknowledgment;
 * - usage on `settled` is the span's spend, attributed per loop;
 * - loop identity is filled in where the passthrough bridge leaves it out.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createSessionStream } from '../../src/session-stream/index.js';
import type {
  SessionStreamEvent,
  SettledEvent,
  ToolCallEndEvent,
  ToolCallStartEvent,
} from '../../src/session-stream/index.js';
import {
  createDuplexScenario,
  createPassthroughScenario,
  destroyLiveFacades,
  settle,
  waitUntil,
} from './duplex-scenario-harness.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await destroyLiveFacades();
});

function collect(): { events: SessionStreamEvent[]; listener: (event: SessionStreamEvent) => void } {
  const events: SessionStreamEvent[] = [];
  return { events, listener: (event) => { events.push(event); } };
}

function ofType<T extends SessionStreamEvent['type']>(
  events: SessionStreamEvent[],
  type: T,
): Array<Extract<SessionStreamEvent, { type: T }>> {
  return events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);
}

function logTypes(events: SessionStreamEvent[]): string[] {
  return ofType(events, 'log.entry').map((event) => event.entry.type);
}

describe('session stream: passthrough', () => {
  it('opens with the session, records the exchange, and settles with its reply and spend', async () => {
    const h = createPassthroughScenario();
    h.reasonerPi.emitToolEvents = true;
    h.reasonerPi.script = [
      { text: 'Checking.', calls: [{ name: 'NoSuchTool', args: { path: 'a.ts' } }], cost: 0.01 },
      { text: 'All done.', cost: 0.02 },
    ];
    const stream = createSessionStream(h.facade);
    const { events, listener } = collect();
    stream.subscribe(listener);

    await h.facade.prompt('fix it');
    await waitUntil(() => ofType(events, 'settled').length === 1, 2000, 'settled');

    // session.opened comes first and describes the one loop.
    const opened = events[0]!;
    expect(opened.type).toBe('session.opened');
    if (opened.type !== 'session.opened') throw new Error('unreachable');
    expect(opened.mode).toBe('passthrough');
    expect(opened.loops).toHaveLength(1);
    expect(opened.loops[0]!.role).toBe('reasoner');
    expect(opened.v).toBe(1);

    // The exchange in order: the utterance, the two replies, then settled.
    expect(logTypes(events)).toEqual(['utterance', 'reply', 'reply']);
    expect(events.at(-1)!.type).toBe('settled');

    // The tool call carries the loop path the passthrough bridge left out.
    const start = ofType(events, 'tool.call_start')[0] as ToolCallStartEvent;
    const end = ofType(events, 'tool.call_end')[0] as ToolCallEndEvent;
    expect(start.toolName).toBe('NoSuchTool');
    expect(start.loopPath).toBe(opened.loops[0]!.loopPath);
    expect(start.args).toEqual({ path: 'a.ts' });
    expect(end.toolCallId).toBe(start.toolCallId);
    expect(end.isError).toBe(true);
    expect(end.output).toContain('Unknown tool');

    const settled = ofType(events, 'settled')[0] as SettledEvent;
    expect(settled.finalReply?.content).toBe('All done.');
    expect(settled.replyCount).toBe(2);
    expect(settled.fatalError).toBeNull();
    expect(settled.firstReplyMs).not.toBeNull();
    expect(settled.usage.total.turns).toBe(2);
    expect(settled.usage.total.costUsd).toBeCloseTo(0.03, 6);
    expect(settled.usage.perLoop['reasoner']?.costUsd).toBeCloseTo(0.03, 6);
    expect(settled.usage.perLoop['talker']).toBeUndefined();
  });

  it('reports each exchange as its own span', async () => {
    const h = createPassthroughScenario();
    h.reasonerPi.script = [{ text: 'first', cost: 0.01 }, { text: 'second', cost: 0.05 }];
    const stream = createSessionStream(h.facade);
    const { events, listener } = collect();
    stream.subscribe(listener);

    await h.facade.prompt('one');
    await waitUntil(() => ofType(events, 'settled').length === 1, 2000, 'first settled');
    await h.facade.prompt('two');
    await waitUntil(() => ofType(events, 'settled').length === 2, 2000, 'second settled');

    const [first, second] = ofType(events, 'settled');
    expect(first!.finalReply?.content).toBe('first');
    expect(second!.finalReply?.content).toBe('second');
    // Each span counts only its own spend, not the running session total.
    expect(first!.usage.total.costUsd).toBeCloseTo(0.01, 6);
    expect(second!.usage.total.costUsd).toBeCloseTo(0.05, 6);
    expect(second!.fromLogSeq).toBeGreaterThan(first!.toLogSeq!);
  });

  it('caps long tool output and says how long it was', async () => {
    const h = createPassthroughScenario();
    h.reasonerPi.emitToolEvents = true;
    h.reasonerPi.script = [
      { text: '', calls: [{ name: 'NoSuchTool', args: { content: 'x'.repeat(50) } }] },
      { text: 'done' },
    ];
    const stream = createSessionStream(h.facade, { maxToolOutputChars: 5, maxToolArgChars: 10 });
    const { events, listener } = collect();
    stream.subscribe(listener);

    await h.facade.prompt('go');
    await waitUntil(() => ofType(events, 'settled').length === 1, 2000, 'settled');

    const start = ofType(events, 'tool.call_start')[0]!;
    expect(String(start.args['content'])).toContain('[truncated: 40 more characters]');
    const end = ofType(events, 'tool.call_end')[0]!;
    expect(end.outputChars).toBeGreaterThan(5);
    expect(end.output).toContain('[truncated:');
  });

  it('stops delivering after unsubscribe and never lets a throwing reader reach the agent', async () => {
    const h = createPassthroughScenario();
    h.reasonerPi.script = [{ text: 'first' }, { text: 'second' }];
    const stream = createSessionStream(h.facade);
    const thrown: SessionStreamEvent[] = [];
    stream.subscribe((event) => {
      thrown.push(event);
      throw new Error('reader broke');
    });
    const { events, listener } = collect();
    const unsubscribe = stream.subscribe(listener);

    await h.facade.prompt('one');
    await waitUntil(() => ofType(events, 'settled').length === 1, 2000, 'first settled');
    // The throwing reader saw the same events, and the prompt completed anyway.
    expect(ofType(thrown, 'settled')).toHaveLength(1);

    unsubscribe();
    const seen = events.length;
    await h.facade.prompt('two');
    await waitUntil(() => ofType(thrown, 'settled').length === 2, 2000, 'second settled');
    expect(ofType(thrown, 'settled')[1]!.finalReply?.content).toBe('second');
    expect(events).toHaveLength(seen);
  });

  it('carries memory failures and gaps as plain JSON', async () => {
    const h = createPassthroughScenario();
    const stream = createSessionStream(h.facade);
    const { events, listener } = collect();
    stream.subscribe(listener);

    const bridge = h.facade.getEventBridge();
    bridge.emitMemory({
      kind: 'error',
      info: {
        operation: 'observe',
        trigger: 'buffer',
        error: new Error('observer timed out'),
        attempts: 3,
        consecutiveFailures: 1,
        outcome: 'retry-later',
      },
    });
    bridge.emitMemory({
      kind: 'gap',
      info: {
        droppedMessages: 4,
        from: new Date(1_000),
        to: null,
        reason: 'context overflow',
        note: 'four messages were not observed',
      },
    });

    // What a JSONL reader gets back is what was emitted.
    const roundTripped = JSON.parse(JSON.stringify(events)) as SessionStreamEvent[];
    const error = ofType(roundTripped, 'memory.error')[0]!;
    expect(error.info.error).toEqual({ name: 'Error', message: 'observer timed out' });
    expect(error.loopPath).toBe(h.facade.getResidentLoops()[0]!.loopPath);
    const gap = ofType(roundTripped, 'memory.gap')[0]!;
    expect(gap.info.from).toBe(1_000);
    expect(gap.info.to).toBeNull();
    expect(gap.info.droppedMessages).toBe(4);
  });

  it('replays the log from a seq for a reader that reconnects', async () => {
    const h = createPassthroughScenario();
    await h.facade.prompt('earlier');
    const stream = createSessionStream(h.facade);
    const { events, listener } = collect();
    stream.subscribe(listener, { fromSeq: 1 });

    expect(events[0]!.type).toBe('session.opened');
    expect(logTypes(events)).toEqual(['utterance', 'reply']);
  });
});

describe('session stream: duplex', () => {
  it('streams the acknowledgment first and settles only after the relayed result', async () => {
    const h = createDuplexScenario();
    h.talkerPi.emitToolEvents = true;
    h.talkerPi.script = [
      { text: 'On it.', calls: [{ name: 'spawn_task', args: { instructions: 'fix the test' } }], cost: 0.001 },
      { text: 'Done: the fixture was stale.', cost: 0.001 },
    ];
    h.reasonerPi.hold = true;
    h.reasonerPi.script = [{
      text: '',
      calls: [{ name: 'Deliver', args: { content: 'Fixed: stale fixture.', wake: 'interrupt' } }],
      cost: 0.05,
    }, { text: '', cost: 0 }];
    const stream = createSessionStream(h.facade);
    const { events, listener } = collect();
    stream.subscribe(listener);

    await h.facade.prompt('the test is failing');
    await waitUntil(() => h.reasonerPi.promptCalls.length === 1, 2000, 'work started');

    // The conversation is idle, which is exactly when a settle keyed on the
    // talker's turn would fire. Give one the chance to, then check that the
    // acknowledgment is out and nothing has settled: the work still runs.
    await waitUntil(() => h.facade.conversationIdle && !h.facade.workSettled, 2000, 'talker idle, work running');
    await settle(10);
    const replies = ofType(events, 'log.entry').filter((event) => event.entry.type === 'reply');
    expect(replies.map((event) => event.entry.content)).toEqual(['On it.']);
    expect(ofType(events, 'settled')).toHaveLength(0);

    h.reasonerPi.releaseRun();
    await waitUntil(() => ofType(events, 'settled').length === 1, 3000, 'settled');

    const opened = events[0]!;
    if (opened.type !== 'session.opened') throw new Error('session.opened must come first');
    expect(opened.mode).toBe('duplex');
    expect(opened.loops.map((loop) => loop.role)).toEqual(['reasoner', 'talker']);

    expect(logTypes(events)).toEqual(expect.arrayContaining(['utterance', 'reply', 'directive', 'delivery']));
    const settled = ofType(events, 'settled')[0]!;
    expect(settled.finalReply?.content).toBe('Done: the fixture was stale.');
    expect(settled.replyCount).toBe(2);
    expect(events.at(-1)!.type).toBe('settled');

    // The talker's control tool is in the record, labeled with its loop.
    const spawn = ofType(events, 'tool.call_start').find((event) => event.toolName === 'spawn_task');
    expect(spawn?.loopPath).toBe('talker');

    // Spend is attributed to the loop that produced it.
    expect(settled.usage.perLoop['reasoner']?.costUsd).toBeCloseTo(0.05, 6);
    expect(settled.usage.perLoop['talker']?.costUsd).toBeCloseTo(0.002, 6);
  });

  it('includes reasoning only when asked', async () => {
    const h = createPassthroughScenario();
    h.facade.setWorkingTagsEnabled(true);
    h.reasonerPi.script = [{ text: '<working>check the config first</working>Done.' }];
    const plain = collect();
    const withReasoning = collect();
    createSessionStream(h.facade).subscribe(plain.listener);
    createSessionStream(h.facade, { includeReasoning: true }).subscribe(withReasoning.listener);

    await h.facade.prompt('go');
    await waitUntil(() => ofType(withReasoning.events, 'settled').length === 1, 2000, 'settled');

    expect(ofType(plain.events, 'reasoning')).toHaveLength(0);
    const reasoning = ofType(withReasoning.events, 'reasoning');
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]!.source).toBe('working');
    expect(reasoning[0]!.text).toContain('check the config first');
  });
});
