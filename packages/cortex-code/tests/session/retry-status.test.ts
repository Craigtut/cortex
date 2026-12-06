import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetryScheduledInfo } from '@animus-labs/cortex';
import { RetryStatusLine } from '../../src/session/retry-status.js';

function scheduled(delayMs: number, attempt: number, other?: Partial<RetryScheduledInfo>): RetryScheduledInfo {
  return {
    category: 'network', attempt, maxAttempts: 26, delayMs, nextAttemptAt: Date.now() + delayMs,
    originalMessage: 'Network error', ...other,
  };
}

function setup() {
  vi.useFakeTimers();
  const transcript = { setRetryStatus: vi.fn(), clearRetryStatus: vi.fn() };
  const app = { hideStatusSpinner: vi.fn(), transcript };
  const line = new RetryStatusLine(() => app);
  return { app, line, transcript };
}

afterEach(() => vi.useRealTimers());

describe('RetryStatusLine', () => {
  it('keeps quick retries quiet and shows the first longer wait', () => {
    const { app, line, transcript } = setup();
    line.start(scheduled(1_000, 1), 'reasoner');
    line.start(scheduled(2_000, 2), 'reasoner');
    line.start(scheduled(4_000, 3), 'reasoner');
    expect(app.hideStatusSpinner).not.toHaveBeenCalled();
    expect(transcript.setRetryStatus).not.toHaveBeenCalled();

    line.start(scheduled(15_000, 4), 'reasoner');
    expect(transcript.setRetryStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      phase: 'waiting', attempt: 4, secondsRemaining: 15,
    }));
    vi.advanceTimersByTime(15_000);
    expect(transcript.setRetryStatus).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'reconnecting' }));
    line.noteProgress('reasoner');
    expect(transcript.clearRetryStatus).toHaveBeenCalledOnce();
  });

  it('shows a provider-requested wait on the first retry and keeps it through another loop’s progress', () => {
    const { line, transcript } = setup();
    line.start(scheduled(120_000, 1, { category: 'rate_limit', retryAfterMs: 120_000 }), 'reasoner');
    line.start(scheduled(1_000, 1), 'talker');
    line.noteProgress('talker');
    line.clearFor('talker');
    line.clearFailure();
    expect(transcript.clearRetryStatus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(transcript.setRetryStatus).toHaveBeenLastCalledWith(expect.objectContaining({
      category: 'rate_limit', providerWait: true, secondsRemaining: 119,
    }));
  });

  it('reports exhaustion even if all the retry attempts were quiet', () => {
    const { line, transcript } = setup();
    line.start(scheduled(2_000, 2), 'talker');
    line.fail({ category: 'network', severity: 'retry', originalMessage: 'Network error' }, 'talker');
    expect(transcript.setRetryStatus).toHaveBeenCalledOnce();
    expect(transcript.setRetryStatus).toHaveBeenCalledWith({
      phase: 'failed', attempt: 2, category: 'network',
    });
  });
});
