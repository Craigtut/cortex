/**
 * Start and end of every observer and reflector call, whichever path made
 * it (a background buffer, an in-band catch-up, an async or a sync
 * reflection), and each activation of buffered chunks, for observability. The inspector is the consumer; with no
 * handler registered, tracing costs one length check per call.
 *
 * Distinct from the observation and reflection events, which report work
 * that changed the context. A trace reports the call itself, including
 * calls that failed, were cancelled, or landed nothing because they went
 * stale.
 */

import type { CompleteFn, MemoryCallTrigger } from './types.js';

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
      /** Estimated tokens of the history the observer reads (its text), at the start. */
      inputTokens: number;
    }
  | {
      phase: 'start';
      operation: 'reflect';
      runId: number;
      trigger: MemoryCallTrigger;
      inputTokens: number;
      generation: number;
      sync: boolean;
      /** The log the reflector condenses. */
      input: string;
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
      /** The id the model-call tap gave the call's last request, when it recorded one. */
      callId?: string;
      /** A reflection's input, as on its start: the log it condensed and its tokens. */
      input?: string;
      inputTokens?: number;
    }
  | {
      /** Buffered chunks moved into the log (a swap, observeNow, or an overflow drop). */
      phase: 'activation';
      chunksActivated: number;
      /** Post-slot history range the activated chunks cover, as it was before the move. */
      rangeObserved: [number, number];
      /** Whether memory calls ran while the caller waited to observe for this activation. */
      sync: boolean;
    };

export type MemoryTraceHandler = (event: MemoryTraceEvent) => void;

type StartEvent = Extract<MemoryTraceEvent, { phase: 'start' }>;
type ActivationEvent = Extract<MemoryTraceEvent, { phase: 'activation' }>;
type StartFields = StartEvent extends infer E ? (E extends StartEvent ? Omit<E, 'phase' | 'runId'> : never) : never;

/** The open call a {@link MemoryTrace.start} returns; end it exactly once. */
export interface MemoryTraceSpan {
  attempt(number: number, previous: Error | undefined, messageCount: number): void;
  /** `complete`, telling this span the call id of each request it makes. */
  traced(complete: CompleteFn): CompleteFn;
  end(outcome: MemoryCallOutcome, detail?: { output?: string; error?: unknown }): void;
}

const NOOP_SPAN: MemoryTraceSpan = { end: () => {}, attempt: () => {}, traced: (complete) => complete };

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
    let callId: string | undefined;
    const noteCall = (id: string): void => {
      callId = id;
    };
    return {
      attempt: (attempt, previous, messageCount) => {
        if (previous && !ended) this.dispatch({ phase: 'retry', operation: 'observe', runId, attempt, reason: previous.message, messageCount });
      },
      traced: (complete) => (context, options) => complete(context, { ...options, onCallId: noteCall }),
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
          ...(callId !== undefined ? { callId } : {}),
          ...(fields.operation === 'reflect' ? { input: fields.input, inputTokens: fields.inputTokens } : {}),
        });
      },
    };
  }

  /** Report buffered chunks moving into the log; nothing when none moved. */
  activated(fields: Omit<ActivationEvent, 'phase'>): void {
    if (this.handlers.length === 0 || fields.chunksActivated === 0) return;
    this.dispatch({ phase: 'activation', ...fields });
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
