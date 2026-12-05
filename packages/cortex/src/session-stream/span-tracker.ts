/**
 * Spans of work, from the first activity after a quiet agent to the moment
 * the facade's `workSettled` predicate holds again, and the summary the
 * stream emits as `settled` at the end of each.
 *
 * Settlement is the facade's fact, not this module's: the span closes only
 * when `waitForWorkSettled()` resolves with no activity since the wait
 * began and `workSettled` reads true. In duplex that is after the reasoner
 * has delivered and the talker has relayed it, not when the talker's
 * acknowledgment ends a turn.
 */

import type { CortexAgent } from '../cortex-agent.js';
import type { SessionLogEntry } from '../session-log.js';
import type { SettledEvent, UnstampedEvent } from './events.js';
import { usageBetween, type UsageSnapshot } from './projection.js';

export type SpanAgent = Pick<CortexAgent, 'waitForWorkSettled' | 'workSettled' | 'state' | 'getUsageBreakdown'>;

interface OpenSpan {
  startedAt: number;
  usage: UsageSnapshot;
  fromLogSeq: number | null;
  toLogSeq: number | null;
  firstUtteranceAt: number | null;
  firstReplyAt: number | null;
  finalReply: { seq: number; content: string } | null;
  replyCount: number;
  fatalError: SessionLogEntry | null;
}

export class SpanTracker {
  private span: OpenSpan | null = null;
  /** Bumped on every activity; a settlement wait that spans a bump re-waits. */
  private generation = 0;
  private watching = false;
  private stopped = false;

  constructor(
    private readonly agent: SpanAgent,
    private readonly emit: (event: UnstampedEvent) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** Something happened: open a span if none is open, and watch for its end. */
  noteActivity(): void {
    if (this.stopped) return;
    if (!this.span) {
      this.span = {
        startedAt: this.now(),
        usage: { breakdown: this.agent.getUsageBreakdown() },
        fromLogSeq: null,
        toLogSeq: null,
        firstUtteranceAt: null,
        firstReplyAt: null,
        finalReply: null,
        replyCount: 0,
        fatalError: null,
      };
    }
    this.generation += 1;
    this.watch();
  }

  /** A log entry landed: activity, plus what the summary reads off it. */
  noteLogEntry(entry: SessionLogEntry): void {
    this.noteActivity();
    const span = this.span;
    if (!span) return;
    span.fromLogSeq ??= entry.seq;
    span.toLogSeq = entry.seq;
    switch (entry.type) {
      case 'utterance':
        span.firstUtteranceAt ??= entry.timestamp;
        break;
      case 'reply':
        span.replyCount += 1;
        span.finalReply = { seq: entry.seq, content: entry.content };
        // Only a reply after an utterance answers one; a span opened by a
        // background delivery has no first-reply latency to report.
        if (span.firstUtteranceAt !== null) span.firstReplyAt ??= entry.timestamp;
        break;
      case 'error':
        if (entry.data?.['severity'] === 'fatal') span.fatalError = entry;
        break;
      default:
        break;
    }
  }

  /** Track spans (again, after a stop). */
  start(): void {
    this.stopped = false;
  }

  /** Stop tracking; an open span is abandoned without a summary. */
  stop(): void {
    this.stopped = true;
    this.span = null;
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    void this.awaitSettled().finally(() => {
      this.watching = false;
    });
  }

  private async awaitSettled(): Promise<void> {
    for (;;) {
      const generation = this.generation;
      await this.agent.waitForWorkSettled();
      if (this.stopped) return;
      // A torn-down agent settles nothing further; its span is abandoned.
      if (this.agent.state === 'destroying' || this.agent.state === 'destroyed') {
        this.span = null;
        return;
      }
      if (this.generation !== generation) continue;
      if (!this.agent.workSettled) continue;
      this.close();
      return;
    }
  }

  private close(): void {
    const span = this.span;
    this.span = null;
    if (!span) return;
    const event: Omit<SettledEvent, 'v' | 'ts'> = {
      type: 'settled',
      fromLogSeq: span.fromLogSeq,
      toLogSeq: span.toLogSeq,
      finalReply: span.finalReply,
      replyCount: span.replyCount,
      firstReplyMs: span.firstUtteranceAt !== null && span.firstReplyAt !== null
        ? Math.max(0, span.firstReplyAt - span.firstUtteranceAt)
        : null,
      durationMs: Math.max(0, this.now() - span.startedAt),
      fatalError: span.fatalError,
      usage: usageBetween(span.usage, { breakdown: this.agent.getUsageBreakdown() }),
    };
    this.emit(event);
  }
}
