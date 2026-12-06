/**
 * The compact, in-place background-retry line.
 *
 * There is one countdown line and, under duplex, two loops that can retry.
 * The line therefore remembers which loop owns it: without that stamp, a
 * talker retry resolving would wipe the reasoner's countdown, leaving the user
 * staring at nothing through a long backoff on the work they are actually
 * waiting for.
 */

import type { ClassifiedError, RetryScheduledInfo } from '@animus-labs/cortex';
import type { App } from '../tui/app.js';
import type { TranscriptManager } from '../tui/transcript.js';

/** The slice of the TUI the retry line draws on. */
export type RetryStatusApp = Pick<App, 'hideStatusSpinner'> & {
  transcript: Pick<TranscriptManager, 'setRetryStatus' | 'clearRetryStatus'>;
};

const VISIBLE_RETRY_DELAY_MS = 10_000;

export class RetryStatusLine {
  private readonly attemptsByLoop = new Map<string, number>();
  /** The countdown currently shown in the activity area. */
  private retryState: { info: RetryScheduledInfo; loopPath: string } | null = null;
  /** 1s ticker that refreshes the countdown. */
  private retryTicker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly getApp: () => RetryStatusApp | null) {}

  /**
   * Begin (or update) the countdown. Replaces the "thinking" spinner with a
   * single line that ticks down to the next attempt; a 1s timer keeps the
   * countdown live.
   */
  start(info: RetryScheduledInfo, loopPath: string): void {
    this.attemptsByLoop.set(loopPath, info.attempt);
    if (info.delayMs < VISIBLE_RETRY_DELAY_MS) {
      this.noteProgress(loopPath);
      return;
    }

    this.stopTicker();
    this.retryState = { info, loopPath };
    // A retry wait is not "thinking"; swap the spinner for the status line.
    this.getApp()?.hideStatusSpinner();
    this.renderWaiting();
    this.retryTicker = setInterval(() => this.renderWaiting(), 1000);
  }

  /**
   * Retries are over (exhausted or disabled): collapse to the terminal
   * 'failed' line, keeping the attempt count the countdown had reached.
   */
  fail(error: ClassifiedError, loopPath: string): boolean {
    const attempts = this.attemptsByLoop.get(loopPath) ?? 0;
    this.attemptsByLoop.delete(loopPath);
    if (this.retryState && this.retryState.loopPath !== loopPath) return false;

    this.stopTicker();
    this.retryState = null;
    this.getApp()?.transcript.setRetryStatus({
      phase: 'failed',
      attempt: attempts,
      category: error.category,
      ...(error.causeDetail ? { detail: error.causeDetail } : {}),
      ...(error.retryAfterMs ? { secondsRemaining: error.retryAfterMs / 1000 } : {}),
    });
    return true;
  }

  /** A new prompt dismisses a previous failure while any live countdown continues. */
  clearFailure(): void {
    if (!this.retryState) this.getApp()?.transcript.clearRetryStatus();
  }

  /**
   * Tear down the retry UI only if the loop reporting the resolution is the
   * one whose countdown is on screen. The other loop's retry is not the one
   * the user is watching, and clearing on it would blank a live countdown.
   */
  clearFor(loopPath: string): void {
    this.attemptsByLoop.delete(loopPath);
    this.noteProgress(loopPath);
  }

  /**
   * The agent produced output (text or a tool call) after a retry was pending,
   * which means we reconnected: drop the retry line immediately rather than
   * waiting for the whole turn to resolve.
   */
  noteProgress(loopPath?: string): void {
    if (!this.retryState || (loopPath !== undefined && loopPath !== this.retryState.loopPath)) return;
    this.stopTicker();
    this.retryState = null;
    this.getApp()?.transcript.clearRetryStatus();
  }

  /** Stop the ticker so it cannot fire after teardown. */
  stopTicker(): void {
    if (this.retryTicker) {
      clearInterval(this.retryTicker);
      this.retryTicker = null;
    }
  }

  /** Render the current waiting/reconnecting line from retryState. */
  private renderWaiting(): void {
    const app = this.getApp();
    if (!this.retryState || !app) return;
    const { info } = this.retryState;
    const secondsRemaining = Math.max(0, (info.nextAttemptAt - Date.now()) / 1000);
    app.transcript.setRetryStatus(
      secondsRemaining > 0
        ? {
            phase: 'waiting',
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
            category: info.category,
            secondsRemaining,
            providerWait: (info.retryAfterMs ?? 0) >= info.delayMs,
            ...(info.causeDetail ? { detail: info.causeDetail } : {}),
          }
        : { phase: 'reconnecting', attempt: info.attempt, maxAttempts: info.maxAttempts },
    );
  }
}
