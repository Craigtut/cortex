import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../../../src/context-manager.js';
import { ObservationalMemoryEngine } from '../../../../src/compaction/observational/index.js';
import { ObserverTransportError } from '../../../../src/compaction/observational/reply.js';
import type { CompleteFn, ObservationalMemoryConfig } from '../../../../src/compaction/observational/types.js';

const note = '- The build passed.';
const message = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 1 });
function setup(complete: CompleteFn, config: Partial<ObservationalMemoryConfig> = {}) {
  const engine = new ObservationalMemoryEngine({ bufferTokenCap: 200, bufferMinTokens: 1, ...config });
  engine.setCompleteFn(complete);
  engine.setContextWindow(20_000);
  return engine;
}

afterEach(() => { vi.useRealTimers(); });

describe('background observer batches', () => {
  it('lets turns accumulate while one worker makes progress, then reads the live tail', async () => {
    vi.useFakeTimers();
    let finish!: (text: string) => void;
    let progress!: () => void;
    const complete = vi.fn<CompleteFn>().mockImplementationOnce((_context, options) => {
      progress = options!.onProgress!;
      return new Promise(resolve => { finish = resolve; });
    }).mockResolvedValue(note);
    const engine = setup(complete, { backgroundObserverStartupMs: 120_000, backgroundObserverStallMs: 30_000 });
    const history = [message('first '.repeat(200))];
    const turn = () => engine.onTurnEnd(1000, 20_000, history, 0, () => history);
    turn();
    await vi.advanceTimersByTimeAsync(90_000);
    history.push(message('second '.repeat(200)));
    for (let i = 0; i < 40; i++) {
      progress();
      turn();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(complete).toHaveBeenCalledTimes(1);
    expect(engine.getState().bufferWatermark).toBe(0);
    finish(note);
    await vi.advanceTimersByTimeAsync(0);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(complete.mock.calls[1]![0].messages)).not.toContain('first first');
    expect(engine.getState().bufferedChunks.map(c => c.endIndex)).toEqual([1, 2]);
    expect(engine.getObservations()).toBe('');
  });

  it('honors a provider reset across turns and stops after exhausting the batch budget', async () => {
    vi.useFakeTimers();
    const complete = vi.fn<CompleteFn>().mockRejectedValue(new ObserverTransportError('too many requests', 429, 90_000));
    const engine = setup(complete, { maxAttempts: 2 });
    const events: string[] = [];
    engine.onTrace(event => { if (event.phase === 'retry') events.push(event.reason); });
    const source = [message('x'.repeat(1200))];
    const turn = () => engine.onTurnEnd(1000, 20_000, source, 0);
    turn();
    await vi.advanceTimersByTimeAsync(89_999);
    turn();
    expect(complete).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 20; i++) turn();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['too many requests']);
    expect(engine.getState().bufferWatermark).toBe(0);
  });

  it('aborts a silent stream, delays the retry, and cancels the retry when restored', async () => {
    vi.useFakeTimers();
    let attemptSignal!: AbortSignal;
    const complete = vi.fn<CompleteFn>().mockImplementation((_context, options) => {
      attemptSignal = options!.signal!;
      options!.onProgress!();
      return new Promise(() => {});
    });
    const engine = setup(complete, { backgroundObserverStallMs: 100 });
    engine.onTurnEnd(1000, 20_000, [message('x'.repeat(1200))], 0);
    await vi.advanceTimersByTimeAsync(100);
    expect(attemptSignal.aborted).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    engine.restoreState(engine.getState());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(engine.getState().bufferedChunks).toHaveLength(0);
  });

  it('shrinks a rejected piece and records only the prefix that actually succeeded', async () => {
    const complete = vi.fn<CompleteFn>()
      .mockRejectedValueOnce(new Error('prompt is too long: 2000 tokens > 1000 maximum'))
      .mockResolvedValue(note);
    const engine = setup(complete, { bufferTokenCap: 230 });
    const source = [message('a'.repeat(400)), message('b'.repeat(400))];
    engine.onTurnEnd(1000, 20_000, source, 0);
    await vi.waitFor(() => expect(engine.getState().bufferWatermark).toBe(1));
    expect(complete).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(complete.mock.calls[1]![0].messages)).not.toContain('bbbb');
  });
});
