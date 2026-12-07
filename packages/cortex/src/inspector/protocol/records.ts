/**
 * Inspector record types: the contract between the probe and the hub.
 *
 * Every shape here is plain JSON (epoch ms, never Date) and self-contained,
 * so the hub and the web app can import these types without pulling in pi or
 * the rest of Cortex. Reference: docs/inspector/protocol.md.
 */

import type { ContextUsage } from '../../context-account.js';

// The context account's published shape, carried as-is (type-only: no runtime import).
export type { ContextUsage, ContextUsageBasis, ContextUsagePart } from '../../context-account.js';

/** Content-addressed blob id: base64url of the first 128 bits of SHA-256 over canonical JSON. */
export type BlobRef = string;

/** Why an LLM call happened. */
export type CallPurpose =
  | 'turn'
  | 'observer'
  | 'reflector'
  | 'webfetch'
  | 'action_classifier'
  | 'bash_classifier' // Legacy recordings only.
  | 'utility'
  | 'structured'
  | 'direct'
  | 'key_validation'
  | 'other';

export type LoopRole = 'talker' | 'reasoner' | 'main' | 'subagent' | 'lookup';

export interface RecordScope {
  /** Null for process-level records and calls made outside any agent. */
  agentId: string | null;
  loopPath?: string;
  runId?: string;
}

export interface RecordEnvelope<K extends RecordKind = RecordKind> {
  v: number;
  /** Per process, monotonic, never reused. */
  seq: number;
  /** Epoch ms. */
  ts: number;
  /** Monotonic nanoseconds since the probe started, for ordering within a millisecond. */
  hr: number;
  kind: K;
  scope: RecordScope;
  data: RecordDataMap[K];
}

/** Any envelope, discriminated by `kind`. */
export type AnyRecord = { [K in RecordKind]: RecordEnvelope<K> }[RecordKind];

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

export interface UsageData {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning?: number;
  costUsd?: number;
  totalFromProvider?: boolean;
}

export interface AgentInfo {
  agentId: string;
  label: string;
  mode: 'duplex' | 'passthrough' | 'standalone';
}

export interface LoopInfo {
  agentId: string;
  loopPath: string;
  role: LoopRole;
  modelId?: string;
  provider?: string;
  contextWindow?: number;
  parentLoopPath?: string;
}

export type SegmentKind =
  | 'system'
  | 'slot'
  | 'observations'
  | 'history'
  | 'stable_injection'
  | 'volatile_injection'
  | 'headline'
  | 'tick';

export interface ManifestSegment {
  kind: SegmentKind;
  /** Slot name, or injection label ('ephemeral', 'skill:<name>', 'background_tasks'). */
  name?: string;
  /** Half-open range into the message array handed to pi. */
  range: [start: number, end: number];
  estTokens: number;
}

export interface ManifestBreakpoints {
  /** End of the fixed prefix (system head and slots): the BP2 region. */
  slotEnd: number;
  /** End of the stable prefix (old history, before view injections): the BP3 region. */
  boundary: number;
  /** Stamped API message indices, when the provider takes explicit breakpoints. */
  api?: { bp2: number; bp3: number };
}

/**
 * What compaction shortened or hid in this request. Indices are request
 * message indices. Swaps are `memory.swap` records, not listed here.
 */
export interface ManifestRemoved {
  /** Tool results microcompaction trimmed; `action` is 'full', 'bookend', 'placeholder' or 'clear'. */
  microcompacted: Array<{ index: number; action: string; savedTokens: number }>;
  /** The failsafe hid `hiddenCount` older messages behind the note at `noteIndex`. */
  failsafe?: { noteIndex: number; hiddenCount: number };
}

export interface MemoryThresholds {
  activation: number;
  reflection: number;
  reflectionBufferActivation: number;
  /** The buffer interval in tokens as currently computed. */
  bufferInterval?: number;
}

export interface MemoryChunkInfo {
  endIndex?: number;
  tokensObserved: number;
  createdAt: number;
}

export type MemoryTrigger = 'buffer' | 'activation' | 'idle' | 'compact-now' | 'observe-now' | 'emergency';

export interface SessionLogEntryData {
  seq: number;
  type: string;
  timestamp: number;
  loopPath: string;
  /** Inline when short; otherwise `contentRef`. */
  content?: string;
  contentRef?: BlobRef;
  causedBy?: number;
  wake?: string;
  data?: Record<string, unknown>;
}

/**
 * The `usage` snapshot: Cortex's own lifetime spend accounting, read at
 * attach. Agent-level for a CortexAgent (both loops and quick lookups,
 * children counted once); loop-level for each loop. Calls made before the
 * hub attached are in here and nowhere else.
 */
export interface UsageSnapshot {
  totalCostUsd: number;
  providerReportedCostUsd?: number;
  turns: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Direct and utility spend by category ('observer', 'reflector', 'webfetch', ...). */
  byCategory: Record<string, { calls: number; costUsd: number }>;
}

/**
 * The loop's `context` snapshot: its live transcript as pi would hand it to
 * `transformContext` (system head, slots, history; no view injections), the
 * system prompt sections that transcript declares, and the slot contents.
 */
export interface ContextSnapshot {
  slots: Array<{ name: string; content: BlobRef }>;
  ephemeral?: BlobRef;
  contextWindow: number;
  currentContextTokens: number;
  messages: BlobRef[];
  /** In render order, after replaying every system message. */
  systemSections: Array<{ name: string; content: BlobRef }>;
  toolNames: string[];
  thinkingLevel?: string;
}

/** The loop's `subagents` snapshot: running sub-agents, and the latest that ended (most recent last, capped). */
export interface SubagentsSnapshot {
  active: Array<{
    taskId: string;
    loopPath: string;
    background: boolean;
    status: 'running' | 'waiting-for-permission';
    spawnedAt: number;
    instructions: BlobRef;
    toolCount: number;
    lastToolName: string | null;
    turnsUsed: number;
    costUsd: number;
  }>;
  recent: Array<{ taskId: string; loopPath: string; background?: boolean; status: string; endedAt: number; error?: string }>;
}

/** The loop's `queues` snapshot: content held for delivery to this loop, and what could not be delivered. */
export interface QueuesSnapshot {
  /** Wake deliveries parked until a run takes them. */
  parked: Array<{ deliveryId: string; content: BlobRef; queuedAt: number; deliveryAttempts?: number; causeTag?: string }>;
  /** Silent deliveries waiting to ride along with the next prompt. */
  silent: BlobRef[];
  /** pi's steering and follow-up queues: what the next turn would take (steering first); null when pi cannot say. */
  piNext: BlobRef[] | null;
  /** Background completions waiting to be delivered. */
  background: Array<{ kind: 'subagent' | 'bash'; taskId: string; deliveryAttempts?: number }>;
  /** Content given up on, oldest first (the store is capped). */
  deadLetters: Array<{ kind: string; taskId: string; attempts: number; lastError: string; deadLetteredAt: number; message: BlobRef }>;
}

/** The agent's `resolution` snapshot: where assembly resolved differently from the configuration (`getResolutionReport()`). */
export interface ResolutionSnapshot {
  notes: Array<{ code: string; severity: 'degraded' | 'info'; summary: string; detail: string; remedy: string; data: Record<string, unknown> }>;
}

/** The agent's `duplex` snapshot: the session log as replay events, router state, and asks awaiting a decision. */
export interface DuplexSnapshot {
  log: BlobRef;
  router: unknown;
  asks: Array<{ askId: string; loopPath: string; toolName: string; request: BlobRef; requestedAt: number; voiced: boolean }>;
}

export type SnapshotDomain =
  | 'topology'
  | 'context'
  | 'memory'
  | 'duplex'
  | 'subagents'
  | 'queues'
  | 'mcp'
  | 'skills'
  | 'budget'
  | 'usage'
  | 'resolution';

// ---------------------------------------------------------------------------
// Record data by kind
// ---------------------------------------------------------------------------

export interface RecordDataMap {
  // Process and topology
  'agent.registered': AgentInfo & { cortexVersion: string };
  'agent.disposed': { agentId: string };
  'loop.created': LoopInfo;
  'loop.disposed': { agentId: string; loopPath: string };
  'probe.state': { state: 'attached' | 'detached' | 'recording' };
  'probe.error': { site: string; message: string };
  'stream.gap': { dropped: number; fromSeq: number; toSeq: number; reason: 'backpressure' | 'disk_cap' };

  // Loop and tools
  'loop.run_start': { runId: string; attempt: number; causeTags?: string[] };
  'loop.run_end': { runId: string; outcome: 'ok' | 'error' | 'aborted'; error?: string };
  'loop.turn_start': { turnIndex?: number };
  'loop.turn_end': { turnIndex?: number; callId?: string; stopReason?: string };
  'tool.call_start': { toolCallId: string; toolName: string; args: BlobRef; callId?: string };
  'tool.call_update': { toolCallId: string; partial?: BlobRef };
  'tool.call_end': { toolCallId: string; toolName: string; result: BlobRef; isError: boolean; durationMs?: number };
  /** An oversized result part was persisted to disk or bookended; sizes in characters. */
  'tool.persisted': {
    toolCallId: string;
    toolName: string;
    mode: 'persisted' | 'bookended' | 'persist_failed';
    originalSize: number;
    keptSize: number;
  };
  /** ToolSearch loaded these deferred tools; the next request's tool list changes (a cache break). */
  'tool.deferred_loaded': { toolNames: string[] };

  // LLM calls
  'llm.request': {
    callId: string;
    purpose: CallPurpose;
    parentToolCallId?: string;
    provider: string;
    api: string;
    modelId: string;
    thinkingLevel?: string;
    cacheRetention?: string;
    system?: BlobRef;
    messages: BlobRef[];
    tools: BlobRef[];
    /** Hash of the whole tool list, for cache fingerprints. */
    toolsHash?: BlobRef;
  };
  'llm.payload': { callId: string; payload: BlobRef };
  'llm.response_headers': { callId: string; attempt?: number; status: number; headers: Record<string, string> };
  'llm.first_token': { callId: string; msSinceRequest: number };
  'llm.response': {
    callId: string;
    message?: BlobRef;
    stopReason: string;
    errorMessage?: string;
    usage?: UsageData;
    durationMs: number;
  };

  // Context
  /** The composition of an agentic request; `callId` links it to its `llm.request`. */
  'context.manifest': {
    callId: string;
    segments: ManifestSegment[];
    breakpoints: ManifestBreakpoints;
    removed: ManifestRemoved;
    systemHash?: BlobRef;
    toolsHash?: BlobRef;
    messageCount: number;
    preTransformCount: number;
  };

  /**
   * The loop's context account changed: the size of its next request, by
   * part, against its window (docs/cortex/context-accounting.md). Emitted
   * when a request is built, when one is measured, and on history rewrites.
   */
  'context.usage': ContextUsage;

  // Observational memory
  'memory.state': {
    observations: BlobRef;
    observationTokens: number;
    generation: number;
    bufferedChunks: MemoryChunkInfo[];
    bufferWatermark?: number;
    observedPrefix?: number;
    thresholds: MemoryThresholds;
    utilization?: number;
  };
  'memory.observer_start': { runId: string; tracksAttempts?: boolean; trigger: MemoryTrigger; inputRange?: [number, number]; inputTokens?: number };
  'memory.observer_retry': { runId: string; attempt: number; reason: string; messageCount: number };
  'memory.observer_end': {
    runId: string;
    outcome: 'ok' | 'error' | 'cancelled' | 'stale';
    callId?: string;
    /** The observer's output (a `{ text }` blob), when it produced one. */
    observations?: BlobRef;
    durationMs: number;
    error?: string;
  };
  'memory.reflector_start': { runId: string; trigger: MemoryTrigger; inputTokens?: number; generation: number };
  'memory.reflector_end': {
    runId: string;
    outcome: 'ok' | 'error' | 'cancelled' | 'stale';
    callId?: string;
    previous?: BlobRef;
    next?: BlobRef;
    tokensBefore?: number;
    tokensAfter?: number;
    durationMs: number;
    error?: string;
  };
  'memory.activation': { chunksActivated: number; rangeObserved?: [number, number]; sync: boolean };
  'memory.swap': {
    trigger: MemoryTrigger;
    removedCount: number;
    observedCount: number;
    tokensBefore: number;
    tokensAfter: number;
    utilization: number;
    sync: boolean;
  };
  'memory.reflection': { previous: BlobRef; next: BlobRef; generation: number; compressionLevel?: number };
  'memory.error': {
    operation: 'observe' | 'reflect';
    trigger: MemoryTrigger;
    message: string;
    attempts: number;
    consecutiveFailures: number;
    outcome: string;
  };
  'memory.recovered': { failures: number; degradedForMs: number };
  'memory.gap': { droppedMessages: number; from: number | null; to: number | null; reason: string; note: string };

  // Compaction
  /** Trimming and the failsafe are per request: see `context.manifest` `removed`. */
  'compaction.overflow_drop': { droppedMessages: number };

  // Duplex
  'duplex.log_entry': SessionLogEntryData;
  /**
   * When held talker-waking content landed (and why then), or how many held
   * deliveries were dropped. Admission (absorbed, demoted) is in the log.
   */
  'duplex.delivery_decision':
    | { decision: 'delivered'; wake: 'interrupt' | 'when_idle'; via: 'interrupt' | 'idle' | 'degraded'; heldMs: number }
    | { decision: 'dropped'; count: number };

  // Safety and permissions
  'safety.bash': {
    toolCallId?: string;
    command: string;
    decision: 'allow' | 'block';
    /** The layer that blocked it (a `SafetyLayer`: 'catastrophic', 'system_write', 'concern', 'critical_path', 'write_path', 'obfuscation', 'script_preflight', 'interactive'). */
    layer?: string;
    reason?: string;
  };
  /** A sandboxed command's failure attributed to the sandbox; `kind` is the denied dimension. */
  'safety.sandbox': { toolCallId?: string; kind: string; detail: string; escalatable: boolean };
  'permission.decision': {
    toolCallId?: string;
    toolName: string;
    decision: 'allow' | 'deny';
    /** `hook` is the consumer's resolver (in duplex, the permission broker); `auto` is exempt tools and aborts. */
    decidedBy: 'hook' | 'auto' | 'sandbox';
    reason?: string;
    askId?: string;
    waitMs?: number;
  };
  /** An ask's lifecycle; how it was answered is the matching `permission.decision` (same askId). */
  'permission.ask': {
    askId: string;
    /** The permission name asked about. */
    kind: string;
    state: 'opened' | 'voiced' | 'settled';
  };

  // Sub-agents, errors, logs. Budget, MCP and skills are snapshot domains.
  /** Emitted by the parent loop; the child's own records carry `loopPath`. */
  'subagent.spawned': { taskId: string; loopPath: string; background: boolean; instructions: BlobRef };
  'subagent.completed': { taskId: string; loopPath: string; status: string; result: BlobRef };
  'subagent.failed': { taskId: string; loopPath: string; error: string };
  /** Background work whose result could not be delivered. */
  'subagent.dead_lettered': { taskId: string; kind: string; reason: string };
  'error.classified': { category: string; message: string };
  'retry.scheduled': { attempt: number; delayMs: number; category?: string };
  'retry.succeeded': { attempt: number };
  'retry.exhausted': { attempts: number; category?: string };
  'log.line': { level: 'debug' | 'info' | 'warn' | 'error'; message: string; data?: unknown };

  // Snapshots
  'state.snapshot': { reason: 'attach' | 'command'; domain: SnapshotDomain; data: unknown };
}

export type RecordKind = keyof RecordDataMap;
