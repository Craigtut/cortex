/**
 * Wraps every frame either screen draws: freeze diagnostics, opt-in render
 * tracing, and recovery from a frame that throws.
 *
 * A render error used to crash the session (pi-tui lets it propagate out of a
 * timer). The guard logs it, resets the screen's diff state, and draws the
 * frame once more from scratch, which is what a resize would do anyway.
 *
 * Both screens own one through the same two hooks, `requestRender` and
 * `doRender`, which are pi-tui's public and protected render entry points.
 * Keystroke frames reach `doRender` without `requestRender` (pi-tui's private
 * immediate path), so they count as completed renders but not requests.
 */

import type { FreezeDiagnostics } from '../../diagnostics/freeze.js';
import { log } from '../../logger.js';

const MAX_TRACE_REASONS = 10;

export class RenderGuard {
  private pendingTraceReasons: string[] = [];

  constructor(private readonly diagnostics?: FreezeDiagnostics) {}

  /** Log the start and end of the next frame, tagged with why it was wanted. */
  trace(reason: string): void {
    if (this.pendingTraceReasons.length >= MAX_TRACE_REASONS) {
      this.pendingTraceReasons.shift();
    }
    this.pendingTraceReasons.push(reason);
  }

  requested(force: boolean): void {
    this.diagnostics?.recordRenderRequested(force);
  }

  /**
   * Draw one frame. `reset` drops the screen's diff state so the retry
   * repaints everything; `describe` adds screen state to the error log.
   */
  run(render: () => void, reset: () => void, describe: () => Record<string, unknown>): void {
    const startedAt = Date.now();
    const reasons = this.pendingTraceReasons.splice(0);
    if (reasons.length > 0) log.debug('[TUI] render start', { reasons });

    try {
      render();
      this.completed(startedAt, reasons);
    } catch (error) {
      log.error('[TUI] render failed', { ...errorData(error), ...describe(), reasons });
      try {
        reset();
        render();
        this.completed(startedAt, reasons);
        log.warn('[TUI] render recovered via forced redraw');
      } catch (retryError) {
        log.error('[TUI] forced redraw failed', { ...errorData(retryError), ...describe(), reasons });
      }
    }
  }

  private completed(startedAt: number, reasons: string[]): void {
    const durationMs = Date.now() - startedAt;
    this.diagnostics?.recordRenderCompleted(durationMs);
    if (reasons.length > 0) log.debug('[TUI] render end', { reasons, durationMs });
  }
}

function errorData(error: unknown): Record<string, unknown> {
  return {
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  };
}
