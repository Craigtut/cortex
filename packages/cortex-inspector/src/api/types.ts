/**
 * The hub's HTTP API shapes, shared with the web app (imported as types only)
 * and returned by the MCP tools. Plain JSON: epoch ms, no Dates, no classes.
 */

import type { AgentInfo, CallPurpose, LoopRole, MemoryThresholds, UsageData } from '@animus-labs/cortex/inspector';

/** Context parts as the UI draws them: the manifest's segments, with tools split out of the system head. */
export type PartKind =
  | 'system'
  | 'tools'
  | 'slot'
  | 'observations'
  | 'history'
  | 'stable_injection'
  | 'headline'
  | 'volatile_injection'
  | 'tick';

export type SessionState = 'attached' | 'connected' | 'ended' | 'recorded';

export type CacheVerdict = 'cold' | 'hit' | 'partial' | 'miss' | 'break' | 'none';

export type EntityRef =
  | { type: 'call'; id: string }
  | { type: 'tool'; id: string }
  | { type: 'exchange'; id: string }
  | { type: 'loop'; id: string }
  | { type: 'memory'; id: string }
  | { type: 'log'; id: number };

export interface SessionListItem {
  id: string;
  appName: string;
  pid: number;
  source: 'live' | 'recording';
  state: SessionState;
  startedAt: number;
  endedAt: number | null;
  cortexVersion: string;
  calls: number;
  costUsd: number;
}

export interface MemoryGauges {
  observationTokens: number;
  generation: number;
  bufferedChunks: number;
  thresholds: MemoryThresholds;
  /** Latest context use as a share of the window (0-1), when known. */
  utilization: number | null;
  /** Observation tokens at which reflection fires. */
  reflectionAt: number | null;
  swaps: number;
  reflections: number;
  observerRuns: number;
  running: 'observer' | 'reflector' | null;
}

export interface LoopSummary {
  loopPath: string;
  agentId: string;
  role: LoopRole;
  modelId: string | null;
  provider: string | null;
  contextWindow: number | null;
  parentLoopPath: string | null;
  depth: number;
  label: string;
  calls: number;
  costUsd: number;
  /**
   * How full the loop's context is: Cortex's published figure (its next
   * request's size), or the latest turn call's context before Cortex has
   * published one.
   */
  lastContextTokens: number | null;
  /** Where Cortex's figure came from; null when it is the latest call's instead. */
  contextBasis: 'measured' | 'anchored' | 'estimate' | null;
  lastParts: PartTokens[];
  cacheReadShare: number | null;
  inFlight: boolean;
  memory: MemoryGauges | null;
  disposed: boolean;
}

export type AlertSeverity = 'warning' | 'serious' | 'critical';

/** An app the hub won't inspect because its inspector protocol doesn't match. */
export interface RefusedConnection {
  /** The protocol version the app sent; null when it sent something that isn't one. */
  version: number | null;
  supported: number[];
  /** Which side to update: the inspector when the app is newer, the app's Cortex when it is older. */
  update: 'inspector' | 'app';
  /** From the app's hello, when it got through the key check; null when the handshake failed. */
  appName: string | null;
  pid: number | null;
  /** The hub is holding the app's connection open (unattached) rather than refusing it. */
  connected: boolean;
  firstAt: number;
  lastAt: number;
  attempts: number;
}

export interface Alert {
  id: string;
  severity: AlertSeverity;
  /** `probe_error`: Cortex's own instrumentation failed, so records around it may be missing. */
  kind: 'cache_break' | 'error' | 'retry' | 'memory_error' | 'safety_block' | 'sandbox_denial' | 'stream_gap' | 'dead_letter' | 'permission_denied' | 'probe_error';
  message: string;
  ts: number;
  loopPath: string | null;
  target: EntityRef | null;
}

/** Where a session's spend went. See analysis/cost.ts. */
export interface CostBreakdown {
  /** Sum of the recorded calls' cost: everything since the hub attached. */
  recordedUsd: number;
  byPurpose: Array<{ purpose: string; calls: number; costUsd: number }>;
  /** Calls that used tokens but carried no price (pi has no pricing for the model). */
  unpricedCalls: number;
  /** Cortex's own accounting at attach plus calls recorded since. Null until a usage snapshot arrives. */
  lifetime: { costUsd: number; beforeAttachUsd: number } | null;
}

export interface SessionTotals {
  /** Recorded calls only (since attach). `cost.lifetime` includes earlier spend. */
  costUsd: number;
  cost: CostBreakdown;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
  toolCalls: number;
  /** Share of all input tokens read from cache (0-1). */
  cacheReadShare: number | null;
}

export interface SessionSummary {
  session: SessionListItem;
  agents: Array<AgentInfo & { cortexVersion?: string }>;
  loops: LoopSummary[];
  totals: SessionTotals;
  alerts: Alert[];
  /** Highest record seq folded; changes whenever anything changes. */
  version: number;
  gaps: Array<{ dropped: number; fromSeq: number; toSeq: number; reason: string }>;
}

export interface PartTokens {
  kind: PartKind;
  name?: string;
  /** Calibrated estimate. */
  tokens: number;
}

export interface WorkActivity {
  /** No completion has been recorded and the session is live. */
  inFlight: boolean;
  /** No completion was recorded and the session is no longer live. */
  completionMissing: boolean;
}

export interface CallListItem extends WorkActivity {
  callId: string;
  seq: number;
  agentId: string | null;
  loopPath: string | null;
  runId: string | null;
  purpose: CallPurpose;
  provider: string;
  modelId: string;
  startedAt: number;
  durationMs: number | null;
  ttftMs: number | null;
  usage: UsageData | null;
  stopReason: string | null;
  error: string | null;
  parts: PartTokens[];
  /** Calibrated total input tokens (measured when the response arrived). */
  totalTokens: number;
  verdict: CacheVerdict;
  exchangeId: string | null;
  toolCallIds: string[];
  /** For a call a tool made (Bash classifier, WebFetch summary): that tool call. */
  parentToolCallId: string | null;
  sentence: string;
}

export interface MessageRow {
  index: number;
  ref: string;
  /** Content identity without recording metadata (pi's per-message timestamp). Compare messages by this. */
  key: string;
  role: string;
  tokens: number;
  partIndex: number;
  preview: string;
  /** Not present in the previous call of this cache stream. */
  isNew: boolean;
  /** Microcompaction trimmed it in this request. */
  trimmed?: { action: string; savedTokens: number };
}

export interface CallPart extends PartTokens {
  range: [number, number];
  changed: boolean;
}

export interface CacheAnalysis {
  verdict: CacheVerdict;
  previousCallId: string | null;
  /** Messages shared with the previous call, from the front. */
  commonPrefix: number;
  /** Calibrated tokens a prefix cache could have reused. */
  expectedReusable: number;
  read: number;
  written: number;
  uncached: number;
  divergence: {
    index: number;
    partKind: PartKind | null;
    partName?: string;
    /** The part this position held in the previous call, when it differs. */
    previousPartKind?: PartKind;
    previousPartName?: string;
    cause: string;
  } | null;
  /** Set when the cache had expired: idle past retention and (almost) nothing was read. */
  expired: { idleMs: number; retentionMs: number } | null;
  /** Tokens that were cached before and had to be written again. */
  lostTokens: number;
  hints: string[];
  sentence: string;
}

export interface HttpAttempt {
  attempt: number;
  status: number;
  retryAfter?: string;
}

export interface CallDetail extends CallListItem {
  httpAttempts: HttpAttempt[];
  callParts: CallPart[];
  messages: MessageRow[];
  cache: CacheAnalysis;
  previousCallId: string | null;
  nextCallId: string | null;
  systemRef: string | null;
  payloadRef: string | null;
  responseRef: string | null;
  breakpoints: { slotEnd: number; boundary: number; api?: { bp2: number; bp3: number } } | null;
  removed: { microcompacted: number; failsafeHidden: number };
  contextWindow: number | null;
  activationTokens: number | null;
  tools: ToolCallItem[];
  /** Memory events in this loop since the previous call of the stream. */
  memoryBefore: MemoryEventItem[];
}

export interface ToolCallItem extends WorkActivity {
  toolCallId: string;
  toolName: string;
  loopPath: string | null;
  callId: string | null;
  startedAt: number;
  durationMs: number | null;
  isError: boolean;
  argsRef: string | null;
  resultRef: string | null;
  permission: { decision: 'allow' | 'deny'; decidedBy: string; waitMs: number | null } | null;
  safety: { decision: 'allow' | 'block'; layer: string | null; reason: string | null } | null;
  persisted: { mode: string; originalSize: number; keptSize: number } | null;
  /** Model calls the tool made itself, with what they cost. */
  sideCalls: Array<{ callId: string; purpose: string; costUsd: number | null }>;
  summary: string;
}

export type MemoryEventKind = 'observer' | 'reflector' | 'swap' | 'activation' | 'reflection' | 'error' | 'recovered' | 'gap' | 'overflow_drop';

export interface MemoryEventItem {
  id: string;
  kind: MemoryEventKind;
  loopPath: string | null;
  ts: number;
  endTs: number | null;
  outcome: string | null;
  trigger: string | null;
  callId: string | null;
  sentence: string;
  refs: { observations?: string; previous?: string; next?: string };
  numbers: Record<string, number>;
}

export type StepKind = 'utterance' | 'speech' | 'directive' | 'run' | 'delivery' | 'subagent' | 'lifecycle' | 'memory' | 'ask';

export interface ExchangeStep {
  kind: StepKind;
  ts: number;
  loopPath: string | null;
  label: string;
  text?: string;
  textRef?: string;
  ref?: EntityRef;
  run?: {
    runId: string;
    outcome: string | null;
    endTs: number | null;
    calls: Array<WorkActivity & { callId: string; startedAt: number; verdict: CacheVerdict; durationMs: number | null; purpose: CallPurpose }>;
    tools: Array<{ toolCallId: string; callId: string | null; name: string; durationMs: number | null; isError: boolean; blocked: boolean }>;
    costUsd: number;
  };
  delivery?: { wake: string | null; via: string | null; heldMs: number | null };
}

export interface Exchange extends WorkActivity {
  id: string;
  index: number;
  startedAt: number;
  endedAt: number | null;
  userText: string | null;
  /** The last thing the agent said for this exchange. */
  replyText: string | null;
  replyRef: string | null;
  steps: ExchangeStep[];
  loops: string[];
  tools: Array<{ name: string; count: number }>;
  stats: {
    calls: number;
    toolCalls: number;
    costUsd: number;
    durationMs: number | null;
    cacheReadShare: number | null;
    memoryEvents: number;
    alerts: number;
    /** Calls outside any run (background observer and reflector work) counted in this exchange. */
    backgroundCalls: number;
  };
  sentence: string;
}

export interface LogLine {
  seq: number;
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  loopPath: string | null;
  message: string;
  data?: unknown;
}

/** A gate's verdict: a permission ruling, a Bash safety check, or a sandbox denial. */
export interface Decision {
  seq: number;
  ts: number;
  kind: 'permission' | 'safety' | 'sandbox';
  loopPath: string | null;
  toolCallId: string | null;
  toolName: string;
  decision: 'allow' | 'deny' | 'block';
  /** Permission: who decided (hook, auto, sandbox). Safety: the layer that blocked. Sandbox: the denied dimension. */
  by: string | null;
  reason: string | null;
  waitMs: number | null;
  askId: string | null;
  /** The Bash command, for safety checks and sandbox denials. */
  command: string | null;
}

export interface AskItem {
  askId: string;
  /** The permission asked about. */
  kind: string;
  loopPath: string | null;
  openedAt: number;
  voicedAt: number | null;
  settledAt: number | null;
  /** The ruling with the same askId, once there is one. */
  decision: 'allow' | 'deny' | null;
}

/** The Gates view: how tool calls fared at each gate. */
export interface GatesReport {
  funnel: {
    requested: number;
    permissionDenied: number;
    safetyBlocked: number;
    executed: number;
    /** Started with no result recorded: still running, or cut off when the process ended. */
    unfinished: number;
    sandboxDenied: number;
  };
  decisions: Array<Decision & { args: string | null }>;
  asks: AskItem[];
}

export interface CacheCallRow {
  callId: string;
  loopPath: string | null;
  purpose: CallPurpose;
  modelId: string;
  startedAt: number;
  verdict: CacheVerdict;
  read: number;
  written: number;
  uncached: number;
  lostTokens: number;
  /** Why it diverged from the previous call, normalized for grouping. */
  cause: string | null;
  costUsd: number;
}

/** The Cache view: verdicts per call, breaks by cause, and money by loop and purpose. */
export interface CacheReport {
  calls: CacheCallRow[];
  causes: Array<{ cause: string; breaks: number; lostTokens: number; callIds: string[] }>;
  byLoop: Array<{ loopPath: string; calls: number; costUsd: number; read: number; input: number }>;
  byPurpose: CostBreakdown['byPurpose'];
  /** Models that never reported a cache read or write across at least two calls. */
  uncachedModels: Array<{ modelId: string; calls: number }>;
  expired: { count: number; maxIdleMs: number; retentionMs: number | null };
}

/** The latest snapshot of a state domain, as the app reported it. */
export interface StateSnapshot {
  agentId: string | null;
  loopPath: string | null;
  domain: string;
  ts: number;
  data: unknown;
}

/** A duplex session log entry with its handoff edges. */
export interface DuplexLogEntry {
  /** Per agent: entries of different agents can share a seq. */
  seq: number;
  agentId: string | null;
  ts: number;
  type: string;
  loopPath: string;
  text: string | null;
  textRef: string | null;
  data: Record<string, unknown> | null;
  exchangeId: string | null;
  causedBy: number | null;
  /** Entries this one caused. */
  causes: number[];
  /** The run this entry was written in. */
  writtenIn: { loopPath: string; runId: string } | null;
  /** Runs it started (their cause tags name it), each with its first model call. */
  started: Array<{ loopPath: string; runId: string; firstCallId: string | null }>;
  /** For a delivery: when it landed, how, and the talker call that first carried it. */
  delivered: { ts: number; via: string | null; heldMs: number | null; inCallId: string | null } | null;
  /** For a directive: the talker tool call that issued it (matched by tool name and time). */
  issuedBy: { toolCallId: string; toolName: string } | null;
}

export interface SearchHit {
  /** `log` is the duplex session log; `console` is the app's logger output (`logSeq` is its record seq). */
  kind: 'message' | 'response' | 'tool_args' | 'tool_result' | 'log' | 'console' | 'observations';
  /** For log hits: whose log (seqs count per agent). */
  agentId: string | null;
  ref: string;
  callId: string | null;
  index: number | null;
  toolCallId: string | null;
  logSeq: number | null;
  memoryEventId: string | null;
  loopPath: string | null;
  ts: number;
  snippet: string;
}

export interface Selection {
  sessionId: string | null;
  view: string | null;
  entity: EntityRef | null;
  loopPath: string | null;
  range: [number, number] | null;
  updatedAt: number;
}

/** Pushed on /live. */
export type LiveNotice =
  | { t: 'session'; sessionId: string; version: number; kinds: string[] }
  | { t: 'sessions' };

export interface MemoryView {
  loopPath: string;
  contextWindow: number | null;
  state: {
    observationsRef: string;
    observationTokens: number;
    generation: number;
    bufferedChunks: Array<{ endIndex?: number; tokensObserved: number; createdAt: number }>;
    observedPrefix: number | null;
    thresholds: MemoryThresholds;
    utilization: number | null;
    ts: number;
  } | null;
  gauges: MemoryGauges | null;
  events: MemoryEventItem[];
  /** Context tokens and observation tokens per turn call, for the memory chart. */
  series: Array<{ callId: string; ts: number; total: number; observations: number; history: number; head: number; turn: number }>;
}
