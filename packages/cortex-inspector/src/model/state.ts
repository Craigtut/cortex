/**
 * The session model's internal state: what the fold keeps per entity. The API
 * shapes in api/types.ts are built from these by the queries.
 */

import type { ContextUsage } from '@animus-labs/cortex/inspector';
import type {
  AgentInfo,
  CallPurpose,
  LoopInfo,
  ManifestBreakpoints,
  ManifestRemoved,
  ManifestSegment,
  MemoryChunkInfo,
  MemoryThresholds,
  SessionLogEntryData,
  UsageData,
} from '@animus-labs/cortex/inspector';
import type { CacheAnalysis, HttpAttempt } from '../api/types.js';
import type { Calibration } from '../analysis/tokens.js';

/** Where content lives: the hub store. */
export interface BlobSource {
  blob(hash: string): string | undefined;
}

export interface CallState {
  callId: string;
  seq: number;
  agentId: string | null;
  loopPath: string | null;
  runId: string | null;
  purpose: CallPurpose;
  provider: string;
  modelId: string;
  cacheRetention?: string;
  startedAt: number;
  systemRef: string | null;
  messageRefs: string[];
  manifest: {
    segments: ManifestSegment[];
    breakpoints: ManifestBreakpoints;
    removed: ManifestRemoved;
  } | null;
  httpAttempts: HttpAttempt[];
  payloadRef: string | null;
  responseRef: string | null;
  firstTokenMs: number | null;
  durationMs: number | null;
  endedAt: number | null;
  usage: UsageData | null;
  stopReason: string | null;
  error: string | null;
  calibration: Calibration | null;
  cache: CacheAnalysis | null;
  /** The previous call of this cache stream (same loop, purpose, model). */
  previousCallId: string | null;
  nextCallId: string | null;
  toolCallIds: string[];
  /** For a call a tool made (Bash classifier, WebFetch summary): that tool call. */
  parentToolCallId: string | null;
}

export interface ToolState {
  toolCallId: string;
  toolName: string;
  agentId: string | null;
  loopPath: string | null;
  runId: string | null;
  callId: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  argsRef: string | null;
  resultRef: string | null;
  isError: boolean;
  permission: { decision: 'allow' | 'deny'; decidedBy: string; waitMs: number | null; reason?: string } | null;
  safety: { decision: 'allow' | 'block'; layer: string | null; reason: string | null; command: string } | null;
  sandbox: { kind: string; detail: string } | null;
  persisted: { mode: string; originalSize: number; keptSize: number } | null;
  /** Model calls this tool made itself (a Bash safety classifier, a WebFetch summary). */
  sideCallIds: string[];
}

export interface AskState {
  askId: string;
  kind: string;
  loopPath: string | null;
  openedAt: number;
  voicedAt: number | null;
  settledAt: number | null;
}

export interface DecisionState {
  seq: number;
  ts: number;
  kind: 'permission' | 'safety' | 'sandbox';
  loopPath: string | null;
  toolCallId: string | null;
  toolName: string;
  decision: 'allow' | 'deny' | 'block';
  by: string | null;
  reason: string | null;
  waitMs: number | null;
  askId: string | null;
  command: string | null;
}

export interface RunState {
  key: string;
  agentId: string | null;
  loopPath: string;
  runId: string;
  startedAt: number;
  endedAt: number | null;
  outcome: string | null;
  error: string | null;
  causeTags: Array<{ kind: string; seq: number }>;
  callIds: string[];
  toolCallIds: string[];
}

export interface LoopState {
  info: LoopInfo;
  disposed: boolean;
  callIds: string[];
  memory: MemorySnapshot | null;
  /** Cortex's latest published usage for this loop (its `context.usage` record). */
  contextUsage: (ContextUsage & { ts: number }) | null;
}

export interface MemorySnapshot {
  observationsRef: string;
  observationTokens: number;
  generation: number;
  bufferedChunks: MemoryChunkInfo[];
  bufferWatermark: number | null;
  observedPrefix: number | null;
  thresholds: MemoryThresholds;
  utilization: number | null;
  ts: number;
}

export interface MemoryRunState {
  retries: Array<{ attempt: number; reason: string; messageCount: number }> | null;
  id: string;
  operation: 'observer' | 'reflector';
  loopPath: string | null;
  runId: string | null;
  startedAt: number;
  endedAt: number | null;
  trigger: string;
  outcome: string | null;
  error: string | null;
  callId: string | null;
  inputRange: [number, number] | null;
  inputTokens: number | null;
  generation: number | null;
  outputRef: string | null;
  previousRef: string | null;
  nextRef: string | null;
  tokensBefore: number | null;
  tokensAfter: number | null;
}

export interface MemoryMoment {
  id: string;
  kind: 'swap' | 'activation' | 'reflection' | 'error' | 'recovered' | 'gap' | 'overflow_drop';
  loopPath: string | null;
  runId: string | null;
  ts: number;
  data: Record<string, unknown>;
}

export interface LogEntryState extends SessionLogEntryData {
  recordTs: number;
  /** The agent whose log this is. Log seqs (and `causedBy`, cause tags) count per agent. */
  agentId: string | null;
}

export interface DeliveryDecision {
  ts: number;
  agentId: string | null;
  decision: 'delivered' | 'dropped';
  wake: string | null;
  via: string | null;
  heldMs: number | null;
  count: number | null;
}

export interface AgentState extends AgentInfo {
  cortexVersion?: string;
  disposed: boolean;
}
