/**
 * Observation while a caller waits: the activation pass catching up to the
 * verbatim tail, and explicit observation a consumer asked for.
 *
 * The observer already running in the background goes first: it is the
 * cheapest way to cover its messages, and starting another over them would
 * observe them twice. Then the rest, one piece at a time, each piece whole
 * units within the observer's input cap and recorded in the ledger as it
 * lands. A failed piece ends the catch-up; the pieces before it stay
 * recorded, so nothing is observed twice. Failures go to the memory
 * health, except an abort, which is the caller's choice.
 */

import type { CompleteFn } from './types.js';
import type { AgentMessage } from '../../context-manager.js';
import { chunkFromOutput } from './buffering.js';
import type { BufferingCoordinator } from './buffering.js';
import { MemoryCallError, reasonOf } from './calls.js';
import type { CallPolicy } from './calls.js';
import type { MemoryCallTrigger, MemoryHealth } from './health.js';
import { runObserver } from './observer.js';
import { pieceEnd } from './units.js';
import { observableHistoryTokens } from '../message-tokens.js';
import { failureOutcome } from './trace.js';
import type { ObserverOutput } from './types.js';

export interface InBandPorts {
  buffering: BufferingCoordinator;
  health: MemoryHealth;
  completeFn(): CompleteFn | null;
  /** Recent buffered notes, or the activated log when the buffer is empty. */
  previousNotes(): string;
  /** The observer's config; `maxInputTokens` also bounds each piece. */
  observerConfig(): { previousObserverTokens: number; observerInstruction?: string; maxInputTokens: number };
  policy(): CallPolicy;
  logger(): { warn: (msg: string) => void } | null;
}

/** How a catch-up ended. */
export interface CatchUpResult {
  /** Whether any piece was observed here. */
  observed: boolean;
  /** Why it stopped short of its end; null when it got there. */
  error: Error | null;
}

export class InBandObserver {
  constructor(private readonly ports: InBandPorts) {}

  /**
   * Observe [watermark, end) of `history` while the caller waits. Stops at
   * `end`, a failed call, `signal`, or an abandoned pass (`isStale`); what
   * a stale pass observed after it was abandoned is not recorded.
   */
  async catchUp(
    history: AgentMessage[],
    end: number,
    trigger: MemoryCallTrigger,
    signal: AbortSignal,
    isStale?: () => boolean,
  ): Promise<CatchUpResult> {
    const { buffering } = this.ports;
    let observed = false;
    const stop = (error: Error): CatchUpResult => ({ observed, error });
    while (buffering.getWatermark() < end) {
      if (buffering.isObserverInFlight()) {
        // A foreground deadline releases the waiter. The worker may start the next piece as it lands.
        if (!(await buffering.observerSettledUnless(signal, trigger === 'activation'))) {
          return stop(signal.aborted ? reasonOf(signal) : new Error('Background observer is still running'));
        }
        continue;
      }
      if (signal.aborted) return stop(reasonOf(signal));
      if (trigger === 'activation' && buffering.ledger.paused) {
        return stop(this.ports.health.lastError ?? new Error('Background observation is paused'));
      }
      if (isStale?.()) return stop(new Error('The pass was abandoned'));
      const from = buffering.getWatermark();
      const to = Math.min(pieceEnd(history, from, this.ports.observerConfig().maxInputTokens), end);
      if (to <= from) return stop(new Error('The history ends before the range to observe'));
      const messages = history.slice(from, to);
      const output = await this.observe(messages, trigger, signal, [from, to]);
      if (output instanceof Error) return stop(output);
      if (isStale?.()) return stop(new Error('The pass was abandoned'));
      buffering.ledger.record(chunkFromOutput(output, messages), to);
      observed = true;
    }
    return { observed, error: null };
  }

  /**
   * One observer call over `messages`, under the full policy. The error
   * when it produced nothing usable; the failure is recorded.
   */
  async observe(
    messages: AgentMessage[],
    trigger: MemoryCallTrigger,
    signal?: AbortSignal,
    range?: [number, number],
  ): Promise<ObserverOutput | Error> {
    const completeFn = this.ports.completeFn();
    if (!completeFn) return new Error('No memory model is configured');
    const span = this.ports.buffering.trace.start({
      operation: 'observe',
      trigger,
      ...(range ? { range } : {}),
      messageCount: messages.length,
      inputTokens: observableHistoryTokens(messages),
    });
    try {
      const output = await runObserver(
        span.traced(completeFn),
        messages,
        this.ports.previousNotes() || null,
        this.ports.observerConfig(),
        { policy: { ...this.ports.policy(), onAttempt: (n, error) => span.attempt(n, error, messages.length) }, ...(signal ? { signal } : {}) },
      );
      this.ports.health.succeeded();
      span.end('ok', { output: output.observations });
      return output;
    } catch (err) {
      span.end(failureOutcome(err), { error: err });
      return this.recordFailure(trigger, err);
    }
  }

  /**
   * Record a waited-on call that produced no result. Nothing it would have
   * recorded changes: the log stays, and unobserved messages stay in the
   * source. An abort is the caller's choice, not the memory model's failure.
   */
  private recordFailure(trigger: MemoryCallTrigger, err: unknown): Error {
    const error = err instanceof MemoryCallError ? err.lastError : err instanceof Error ? err : new Error(String(err));
    this.ports.logger()?.warn(`Observer call failed (${trigger}): ${error.message}`);
    if (err instanceof MemoryCallError && err.aborted) return error;
    this.ports.health.failed({
      operation: 'observe',
      trigger,
      error,
      attempts: err instanceof MemoryCallError ? err.attempts : 1,
    });
    return error;
  }
}
