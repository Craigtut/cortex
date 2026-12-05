import { describe, expect, it, vi } from 'vitest';
import { BufferingCoordinator } from '../../../../src/compaction/observational/buffering.js';
import { MemoryCallError } from '../../../../src/compaction/observational/calls.js';
import { MemoryTrace, type MemoryTraceEvent } from '../../../../src/compaction/observational/trace.js';
import type { CompleteFn } from '../../../../src/compaction/observational/types.js';
import type { AgentMessage } from '../../../../src/context-manager.js';

const userMsg = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 0 });
const OBSERVER_OUTPUT =
  '<observations>\n* TRACED-OBSERVATION\n</observations>\n\n' +
  '<current-task>\nt\n</current-task>\n\n<suggested-response>\nr\n</suggested-response>';
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function traced(): { trace: MemoryTrace; events: MemoryTraceEvent[] } {
  const trace = new MemoryTrace();
  const events: MemoryTraceEvent[] = [];
  trace.on((event) => events.push(event));
  return { trace, events };
}

describe('MemoryTrace', () => {
  it('reports start and end once, unwrapping a MemoryCallError to its attempt error', () => {
    const { trace, events } = traced();
    const span = trace.start({ operation: 'observe', trigger: 'buffer', messageCount: 2 });
    span.end('error', { error: new MemoryCallError(new Error('provider down'), 3, false) });
    span.end('ok');
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ phase: 'start', operation: 'observe', runId: 1, messageCount: 2 });
    expect(events[1]).toMatchObject({ phase: 'end', runId: 1, outcome: 'error', error: 'provider down' });
  });

  it('does nothing without a handler, and survives a throwing one', () => {
    const quiet = new MemoryTrace();
    quiet.start({ operation: 'observe', trigger: 'buffer', messageCount: 1 }).end('ok');
    const warn = vi.fn();
    const noisy = new MemoryTrace(warn);
    const seen: MemoryTraceEvent[] = [];
    noisy.on(() => { throw new Error('bad handler'); });
    noisy.on((event) => seen.push(event));
    noisy.start({ operation: 'observe', trigger: 'buffer', messageCount: 1 }).end('ok');
    expect(seen).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bad handler'));
    // Run ids are only consumed while traced.
    expect(seen[0]).toMatchObject({ runId: 1 });
  });

  it('traces a buffered observer from launch to its landed output and range', async () => {
    const { trace, events } = traced();
    const coordinator = new BufferingCoordinator({ trace });
    const complete = vi.fn<CompleteFn>().mockResolvedValue(OBSERVER_OUTPUT);
    coordinator.launchObserver(complete, [userMsg('a'), userMsg('b')], 7, null, { previousObserverTokens: 2000 });
    expect(events).toEqual([expect.objectContaining({ phase: 'start', range: [5, 7], trigger: 'buffer' })]);
    await flush();
    expect(events[1]).toMatchObject({ phase: 'end', outcome: 'ok' });
    expect((events[1] as { output?: string }).output).toContain('TRACED-OBSERVATION');
  });

  it('marks an observer invalidated mid-flight as stale', async () => {
    const { trace, events } = traced();
    const coordinator = new BufferingCoordinator({ trace });
    coordinator.launchObserver(vi.fn<CompleteFn>().mockResolvedValue(OBSERVER_OUTPUT), [userMsg('a')], 1, null, {
      previousObserverTokens: 2000,
    });
    coordinator.invalidateObserver();
    await flush();
    expect(events[1]).toMatchObject({ phase: 'end', outcome: 'stale' });
    expect(coordinator.hasCompletedChunks()).toBe(false);
  });

  it('traces a failed buffered observer as an error', async () => {
    const { trace, events } = traced();
    const coordinator = new BufferingCoordinator({ trace });
    coordinator.launchObserver(vi.fn<CompleteFn>().mockRejectedValue(new Error('API failure')), [userMsg('a')], 1, null, {
      previousObserverTokens: 2000,
    });
    await flush();
    expect(events[1]).toMatchObject({ phase: 'end', outcome: 'error', error: 'API failure' });
  });
});
