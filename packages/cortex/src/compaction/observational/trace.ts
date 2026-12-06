/**
 * Start and end of every observer and reflector call, whichever path made
 * it (a background buffer, an in-band catch-up, an async or a sync
 * reflection), for observability. The inspector is the consumer; with no
 * handler registered, tracing costs one length check per call.
 *
 * Distinct from the observation and reflection events, which report work
 * that changed the context. A trace reports the call itself, including
 * calls that failed, were cancelled, or landed nothing because they went
 * stale.
 */

import type { MemoryCallTrigger } from './types.js';

export type MemoryCallOutcome = 'ok' | 'error' | 'cancelled' | 'stale';

export type MemoryTraceEvent =
  | {
      phase: 'start';
      operation: 'observe';
      runId: number;
      trigger: MemoryCallTrigger;
      /** Post-slot history range the call observes. */
      range?: [number, number];
      messageCount: number;
    }
  | {
      phase: 'start';
      operation: 'reflect';
      runId: number;
      trigger: MemoryCallTrigger;
      inputTokens: number;
      generation: number;
      sync: boolean;
    }
  | {
      phase: 'retry';
      operation: 'observe';
      runId: number;
      attempt: number;
      reason: string;
      messageCount: number;
    }
  | {
      phase: 'end';
      operation: 'observe' | 'reflect';
      runId: number;
      outcome: MemoryCallOutcome;
      durationMs: number;
      /** The observer's or reflector's text, when it produced one. */
      output?: string;
      error?: string;
    };

export type MemoryTraceHandler = (event: MemoryTraceEvent) => void;

type StartEvent = Extract<MemoryTraceEvent, { phase: 'start' }>;
type StartFields = StartEvent extends infer E ? (E extends StartEvent ? Omit<E, 'phase' | 'runId'> : never) : never;

/** The open call a {@link MemoryTrace.start} returns; end it exactly once. */
export interface MemoryTraceSpan {
  attempt(number: number, previous: Error | undefined, messageCount: number): void;
  end(outcome: MemoryCallOutcome, detail?: { output?: string; error?: unknown }): void;
}

const NOOP_SPAN: MemoryTraceSpan = { end: () => {}, attempt: () => {} };

export class MemoryTrace {
  private readonly handlers: MemoryTraceHandler[] = [];
  private nextRunId = 1;

  constructor(private readonly onHandlerError: (message: string) => void = () => {}) {}

  on(handler: MemoryTraceHandler): () => void {
    this.handlers.push(handler);
    return () => {
      const index = this.handlers.indexOf(handler);
      if (index !== -1) this.handlers.splice(index, 1);
    };
  }

  start(fields: StartFields): MemoryTraceSpan {
    if (this.handlers.length === 0) return NOOP_SPAN;
    const runId = this.nextRunId++;
    const startedAt = Date.now();
    this.dispatch({ ...fields, phase: 'start', runId } as MemoryTraceEvent);
    let ended = false;
    return {
      attempt: (attempt, previous, messageCount) => {
        if (previous && !ended) this.dispatch({ phase: 'retry', operation: 'observe', runId, attempt, reason: previous.message, messageCount });
      },
      end: (outcome, detail) => {
        if (ended) return;
        ended = true;
        // A MemoryCallError wraps the attempt's own error; report that.
        const raw = detail?.error;
        const error = (raw as { lastError?: unknown } | null | undefined)?.lastError ?? raw;
        this.dispatch({
          phase: 'end',
          operation: fields.operation,
          runId,
          outcome,
          durationMs: Date.now() - startedAt,
          ...(detail?.output !== undefined ? { output: detail.output } : {}),
          ...(error !== undefined ? { error: error instanceof Error ? error.message : String(error) } : {}),
        });
      },
    };
  }

  private dispatch(event: MemoryTraceEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (err) {
        this.onHandlerError(`Memory trace handler threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/** 'cancelled' for an aborted call, else 'error'. */
export function failureOutcome(err: unknown): MemoryCallOutcome {
  return (err as { aborted?: unknown } | null)?.aborted === true ? 'cancelled' : 'error';
}
