/**
 * The session stream's event schema (docs/cortex/session-stream.md).
 *
 * Every event is a plain JSON-serializable object. Additive changes (a new
 * event type, a new optional field) keep SESSION_STREAM_VERSION; readers
 * ignore what they do not know. A breaking change bumps it.
 */

import type { ResidentLoopInfo } from '../cortex-agent.js';
import type { CortexAgentMode } from '../facade/config.js';
import type { ResolutionNote } from '../resolution-report.js';
import type { SessionLogEntry, SessionLogGap, SessionLogReset } from '../session-log.js';
import type {
  MemoryErrorInfo,
  MemoryGapInfo,
  MemoryRecoveredInfo,
  ObservationEvent,
} from '../compaction/observational/types.js';

/** MemoryErrorInfo with its Error reduced to what survives JSON. */
export interface StreamMemoryErrorInfo extends Omit<MemoryErrorInfo, 'error'> {
  error: { name: string; message: string };
}

/** MemoryGapInfo with its Dates as epoch ms. */
export interface StreamMemoryGapInfo extends Omit<MemoryGapInfo, 'from' | 'to'> {
  from: number | null;
  to: number | null;
}

export const SESSION_STREAM_VERSION = 1;

interface EventBase<T extends string> {
  v: typeof SESSION_STREAM_VERSION;
  type: T;
  /** Epoch ms when the stream emitted the event. */
  ts: number;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface SessionOpenedEvent extends EventBase<'session.opened'> {
  sessionId: string | null;
  mode: CortexAgentMode;
  loops: ResidentLoopInfo[];
  resolutionNotes: ResolutionNote[];
  cortexVersion: string;
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

export interface LogEntryEvent extends EventBase<'log.entry'> {
  entry: SessionLogEntry;
}

export interface LogGapEvent extends EventBase<'log.gap'> {
  fromSeq: SessionLogGap['fromSeq'];
  toSeq: SessionLogGap['toSeq'];
  dropped: SessionLogGap['dropped'];
}

export interface LogResetEvent extends EventBase<'log.reset'> {
  entries: SessionLogReset['entries'];
  gaps: SessionLogReset['gaps'];
  nextSeq: SessionLogReset['nextSeq'];
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export interface ToolCallStartEvent extends EventBase<'tool.call_start'> {
  loopPath: string;
  toolCallId: string;
  toolName: string;
  /** Arguments, string values over the configured cap truncated. */
  args: Record<string, unknown>;
}

export interface ToolCallEndEvent extends EventBase<'tool.call_end'> {
  loopPath: string;
  toolCallId: string;
  toolName: string;
  isError: boolean;
  error?: string;
  /** Execution time; 0 when the tool never ran (a blocked call). */
  durationMs: number;
  /** Result text, capped. */
  output: string;
  /** Length of the result text before the cap. */
  outputChars: number;
}

export interface MemorySwapEvent extends EventBase<'memory.swap'> {
  loopPath: string;
  trigger: ObservationEvent['trigger'];
  removedCount: number;
  tokensBefore: number;
  tokensAfter: number;
}

export interface MemoryReflectionEvent extends EventBase<'memory.reflection'> {
  loopPath: string;
  generation: number;
  compressionLevel: number;
  /** ReflectionEvent carries text, not token counts: lengths, not estimates. */
  charsBefore: number;
  charsAfter: number;
}

export interface MemoryErrorEvent extends EventBase<'memory.error'> {
  loopPath: string;
  info: StreamMemoryErrorInfo;
}

export interface MemoryRecoveredEvent extends EventBase<'memory.recovered'> {
  loopPath: string;
  info: MemoryRecoveredInfo;
}

export interface MemoryGapEvent extends EventBase<'memory.gap'> {
  loopPath: string;
  info: StreamMemoryGapInfo;
}

export interface ReasoningEvent extends EventBase<'reasoning'> {
  loopPath: string;
  /** `working`: working-tag content. `thinking`: provider thinking text. */
  source: 'working' | 'thinking';
  text: string;
}

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------

export interface UsageTotals {
  costUsd: number;
  providerReportedCostUsd?: number;
  turns: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface UtilityTotals {
  calls: number;
  costUsd: number;
  tokens: UsageTotals['tokens'];
}

export interface SettledUsage {
  total: UsageTotals;
  /** 'talker', 'reasoner', 'lookups': whichever produced spend. */
  perLoop: Record<string, UsageTotals>;
  /** Utility spend by category ('observer', 'reflector', ...). */
  utility: Record<string, UtilityTotals>;
}

export interface SettledEvent extends EventBase<'settled'> {
  /** First log seq of the span, or null if the span logged nothing. */
  fromLogSeq: number | null;
  /** Last log seq of the span, or null if the span logged nothing. */
  toLogSeq: number | null;
  /** The last thing the user was told in the span. */
  finalReply: { seq: number; content: string } | null;
  replyCount: number;
  /** From the span's first utterance to its first reply, when it had both. */
  firstReplyMs: number | null;
  durationMs: number;
  /** The last fatal `error` entry of the span. */
  fatalError: SessionLogEntry | null;
  usage: SettledUsage;
}

export type SessionStreamEvent =
  | SessionOpenedEvent
  | LogEntryEvent
  | LogGapEvent
  | LogResetEvent
  | ToolCallStartEvent
  | ToolCallEndEvent
  | MemorySwapEvent
  | MemoryReflectionEvent
  | MemoryErrorEvent
  | MemoryRecoveredEvent
  | MemoryGapEvent
  | ReasoningEvent
  | SettledEvent;

export type SessionStreamEventType = SessionStreamEvent['type'];

/** An event before the stream stamps `v` and `ts` on it. */
export type UnstampedEvent = SessionStreamEvent extends infer E
  ? E extends SessionStreamEvent ? Omit<E, 'v' | 'ts'> : never
  : never;
