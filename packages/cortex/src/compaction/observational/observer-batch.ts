import type { AgentMessage } from '../../context-manager.js';
import { classifyError } from '../../error-classifier.js';
import { observableHistoryTokens } from '../message-tokens.js';
import { callWithPolicy, MemoryCallTimeoutError, type CallPolicy } from './calls.js';
import { fitMessagesToObserverBudget, formatMessagesForObserver, prepareObserverAttempt } from './observer.js';
import { MemoryReplyError, ObserverTransportError } from './reply.js';
import type { CompleteFn, ObserverOutput } from './types.js';
import { pieceEnd } from './units.js';

/** One owned prefix of history and its provider-attempt budget, independent of foreground turns. */
export class ObserverBatch {
  readonly controller = new AbortController();
  private cap: number;
  /** What the observer reads of the batch as first given, in tokens. */
  readonly inputTokens: number;

  constructor(
    public messages: AgentMessage[],
    private readonly config: { previousObserverTokens: number; observerInstruction?: string; maxInputTokens?: number },
  ) {
    this.inputTokens = observableHistoryTokens(messages);
    this.cap = Math.min(config.maxInputTokens ?? Infinity, Math.max(1, this.inputTokens));
  }

  run(
    complete: CompleteFn,
    previous: string | null,
    policy: CallPolicy,
    resize: (length: number) => void,
  ): Promise<ObserverOutput> {
    const prepare = () => prepareObserverAttempt(complete, this.messages, previous, { ...this.config, maxInputTokens: this.cap });
    let attempt = prepare();
    return callWithPolicy((signal, progress) => attempt(signal, progress), {
      ...policy,
      retryDelay: (error, backoff) => {
        const failure = classifyError(error);
        if (failure.category === 'context_overflow') {
          const cap = Math.floor(this.cap / 2);
          if (cap < 1) return null;
          const count = pieceEnd(this.messages, 0, cap);
          // A single tool group may still fit after bookending its oversized result.
          if (count === this.messages.length) {
            const formatted = (budget: number) => formatMessagesForObserver(fitMessagesToObserverBudget(this.messages, budget));
            if (formatted(cap) === formatted(this.cap)) return null;
          }
          this.cap = cap;
          this.messages = this.messages.slice(0, count);
          resize(count);
          attempt = prepare();
          return 0;
        }
        if (failure.category === 'authentication' || failure.category === 'billing' || failure.category === 'refusal') return null;
        if (error instanceof ObserverTransportError) {
          if (error.retryAfterMs !== undefined) return Math.max(backoff, error.retryAfterMs);
          if (error.status === 429 || (error.status !== undefined && error.status >= 500)) return backoff;
          if (error.status === 200 && failure.category === 'unknown') return Math.max(5_000, backoff);
        }
        if (failure.retryAfterMs !== undefined) return Math.max(backoff, failure.retryAfterMs);
        if (error instanceof MemoryReplyError || error instanceof MemoryCallTimeoutError) return Math.max(5_000, backoff);
        if (['network', 'rate_limit', 'server_error'].includes(failure.category)) return backoff;
        return null;
      },
    }, this.controller.signal);
  }
}
