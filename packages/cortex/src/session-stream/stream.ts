/**
 * The session stream: a stable, serializable record of what a CortexAgent
 * said and did (docs/cortex/session-stream.md).
 *
 * Built only from the facade's public surfaces: the session log, the
 * (merged) event bridge, the observation and reflection callbacks, and
 * composite usage. Cortex owns the projection and the schema; a consumer
 * owns the transport.
 */

import type { CortexAgent } from '../cortex-agent.js';
import type { CortexEvent } from '../event-bridge.js';
import { payloadOf } from '../event-payloads.js';
import type { CortexLogger } from '../types.js';
import { NOOP_LOGGER } from '../noop-logger.js';
import { cortexPackageVersion } from '../package-version.js';
import type { SessionLogEvent } from '../session-log.js';
import {
  SESSION_STREAM_VERSION,
  type SessionStreamEvent,
  type UnstampedEvent,
} from './events.js';
import {
  capArgs,
  capText,
  eventLoopPath,
  memoryErrorInfo,
  memoryGapInfo,
  toolResultText,
  turnReasoning,
} from './projection.js';
import { SpanTracker } from './span-tracker.js';

export interface SessionStreamOptions {
  /** Emit `reasoning` events (working-tag text and thinking). Default false. */
  includeReasoning?: boolean;
  /** Cap on each tool result's text. Default 8,000 characters. */
  maxToolOutputChars?: number;
  /** Cap on each string value in tool arguments. Default 8,000 characters. */
  maxToolArgChars?: number;
  /** Where a throwing subscriber is reported. Default: silent. */
  logger?: CortexLogger;
}

export interface SubscribeOptions {
  /**
   * Replay retained log entries from this seq (gaps included) before live
   * events, so a reconnecting reader resumes where it left off.
   */
  fromSeq?: number;
}

export type SessionStreamListener = (event: SessionStreamEvent) => void;

export type SessionStreamAgent = Pick<
  CortexAgent,
  | 'mode'
  | 'getResidentLoops'
  | 'getResolutionReport'
  | 'getSessionId'
  | 'getEventBridge'
  | 'subscribeLog'
  | 'getLogEvents'
  | 'onObservation'
  | 'onReflection'
  | 'waitForWorkSettled'
  | 'workSettled'
  | 'state'
  | 'getUsageBreakdown'
>;

const DEFAULT_CAP = 8_000;

export class SessionStream {
  private readonly listeners = new Set<SessionStreamListener>();
  private readonly includeReasoning: boolean;
  private readonly maxToolOutputChars: number;
  private readonly maxToolArgChars: number;
  private readonly logger: CortexLogger;
  private readonly spans: SpanTracker;
  private detachSources: (() => void) | null = null;
  /**
   * The facade's observation and reflection callbacks cannot be removed, so
   * they are registered once per stream and gated on this flag.
   */
  private memoryCallbacksRegistered = false;

  constructor(private readonly agent: SessionStreamAgent, options: SessionStreamOptions = {}) {
    this.includeReasoning = options.includeReasoning ?? false;
    this.maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_CAP;
    this.maxToolArgChars = options.maxToolArgChars ?? DEFAULT_CAP;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.spans = new SpanTracker(agent, (event) => this.publish(event));
  }

  /**
   * Receive events: `session.opened` first, then any replay, then live
   * events. Listeners are called synchronously, in order of occurrence.
   * Returns the unsubscribe function.
   */
  subscribe(listener: SessionStreamListener, options: SubscribeOptions = {}): () => void {
    this.deliver(listener, this.stamp(this.openedEvent()));
    if (options.fromSeq !== undefined) {
      // Read and joined in one synchronous frame, so no entry can land
      // between the replay and the live subscription.
      for (const event of this.agent.getLogEvents(options.fromSeq)) {
        const mapped = this.logEvent(event);
        if (mapped) this.deliver(listener, this.stamp(mapped));
      }
    }
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.attach();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.detach();
    };
  }

  private openedEvent(): UnstampedEvent {
    return {
      type: 'session.opened',
      sessionId: this.agent.getSessionId(),
      mode: this.agent.mode,
      loops: this.agent.getResidentLoops(),
      resolutionNotes: this.agent.getResolutionReport(),
      cortexVersion: cortexPackageVersion(),
    };
  }

  private get workLoopPath(): string {
    const loops = this.agent.getResidentLoops();
    return (loops.find((loop) => loop.role === 'reasoner') ?? loops[0])?.loopPath ?? 'reasoner';
  }

  private attach(): void {
    this.registerMemoryCallbacks();
    this.spans.start();
    const bridge = this.agent.getEventBridge();
    const detachers = [
      this.agent.subscribeLog((event) => {
        if (event.kind === 'entry') this.spans.noteLogEntry(event.entry);
        const mapped = this.logEvent(event);
        if (mapped) this.publish(mapped);
      }),
      bridge.on('tool_call_start', (event) => this.onToolStart(event)),
      bridge.on('tool_call_end', (event) => this.onToolEnd(event)),
      bridge.on('memory', (event) => this.onMemory(event)),
      bridge.on('turn_end', (event) => this.onTurnEnd(event)),
    ];
    this.detachSources = () => {
      for (const detach of detachers) detach();
    };
  }

  private detach(): void {
    this.detachSources?.();
    this.detachSources = null;
    this.spans.stop();
  }

  private registerMemoryCallbacks(): void {
    if (this.memoryCallbacksRegistered) return;
    this.memoryCallbacksRegistered = true;
    this.agent.onObservation((event, origin) => {
      if (this.listeners.size === 0) return;
      // An observe-only pass records without removing anything: not a swap.
      if (event.removedMessages.length === 0) return;
      this.spans.noteActivity();
      this.publish({
        type: 'memory.swap',
        loopPath: origin.loopPath,
        trigger: event.trigger,
        removedCount: event.removedMessages.length,
        tokensBefore: event.tokensBefore,
        tokensAfter: event.tokensAfter,
      });
    });
    this.agent.onReflection((event, origin) => {
      if (this.listeners.size === 0) return;
      this.spans.noteActivity();
      this.publish({
        type: 'memory.reflection',
        loopPath: origin.loopPath,
        generation: event.generationCount,
        compressionLevel: event.compressionLevel,
        charsBefore: event.previousObservations.length,
        charsAfter: event.newObservations.length,
      });
    });
  }

  private logEvent(event: SessionLogEvent): UnstampedEvent | null {
    switch (event.kind) {
      case 'entry':
        return { type: 'log.entry', entry: event.entry };
      case 'gap':
        return { type: 'log.gap', fromSeq: event.fromSeq, toSeq: event.toSeq, dropped: event.dropped };
      case 'reset':
        return { type: 'log.reset', entries: event.entries, gaps: event.gaps, nextSeq: event.nextSeq };
      default:
        return null;
    }
  }

  private onToolStart(event: CortexEvent): void {
    const payload = payloadOf(event, 'tool_call_start');
    if (!payload) return;
    this.spans.noteActivity();
    this.publish({
      type: 'tool.call_start',
      loopPath: eventLoopPath(event, this.workLoopPath),
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      args: capArgs(payload.args, this.maxToolArgChars),
    });
  }

  private onToolEnd(event: CortexEvent): void {
    const payload = payloadOf(event, 'tool_call_end');
    if (!payload) return;
    this.spans.noteActivity();
    const output = capText(toolResultText(payload.result), this.maxToolOutputChars);
    this.publish({
      type: 'tool.call_end',
      loopPath: eventLoopPath(event, this.workLoopPath),
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      isError: payload.isError,
      ...(payload.error !== undefined ? { error: payload.error } : {}),
      durationMs: payload.durationMs,
      output: output.text,
      outputChars: output.chars,
    });
  }

  private onMemory(event: CortexEvent): void {
    const payload = payloadOf(event, 'memory');
    if (!payload) return;
    this.spans.noteActivity();
    const loopPath = eventLoopPath(event, this.workLoopPath);
    switch (payload.kind) {
      case 'error':
        this.publish({ type: 'memory.error', loopPath, info: memoryErrorInfo(payload.info) });
        break;
      case 'recovered':
        this.publish({ type: 'memory.recovered', loopPath, info: payload.info });
        break;
      case 'gap':
        this.publish({ type: 'memory.gap', loopPath, info: memoryGapInfo(payload.info) });
        break;
      default:
        break;
    }
  }

  private onTurnEnd(event: CortexEvent): void {
    this.spans.noteActivity();
    if (!this.includeReasoning) return;
    const loopPath = eventLoopPath(event, this.workLoopPath);
    for (const part of turnReasoning(event)) {
      this.publish({ type: 'reasoning', loopPath, source: part.source, text: part.text });
    }
  }

  private publish(event: UnstampedEvent): void {
    if (this.listeners.size === 0) return;
    const stamped = this.stamp(event);
    for (const listener of [...this.listeners]) this.deliver(listener, stamped);
  }

  private stamp(event: UnstampedEvent): SessionStreamEvent {
    return { v: SESSION_STREAM_VERSION, ts: Date.now(), ...event } as SessionStreamEvent;
  }

  private deliver(listener: SessionStreamListener, event: SessionStreamEvent): void {
    try {
      listener(event);
    } catch (error) {
      // A reader's failure must never reach the agent that produced the event.
      this.logger.warn('[SessionStream] listener threw', {
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Create a session stream over an agent (docs/cortex/session-stream.md). */
export function createSessionStream(agent: SessionStreamAgent, options?: SessionStreamOptions): SessionStream {
  return new SessionStream(agent, options);
}
