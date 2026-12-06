/**
 * One session's derived model, folded record by record from the stream.
 *
 * The same fold serves a live connection and an imported recording, so both
 * end up identical. Derived values that need a neighbor (calibration and the
 * cache verdict need the previous call of the stream) are computed when the
 * call's response lands, so reading the model never recomputes history.
 */

import type { AnyRecord, LoopInfo, RecordDataMap, RecordEnvelope, RecordKind } from '@animus-labs/cortex/inspector';
import type { Alert, LogLine } from '../api/types.js';
import { analyzeCache, type BetweenEvents, type CacheSide } from '../analysis/cache.js';
import { calibrate, messageSize, type MessageSize } from '../analysis/tokens.js';
import type {
  AgentState,
  AskState,
  BlobSource,
  CallState,
  DecisionState,
  DeliveryDecision,
  LogEntryState,
  LoopState,
  MemoryMoment,
  MemoryRunState,
  RunState,
  ToolState,
} from './state.js';

type Rec<K extends RecordKind> = RecordEnvelope<K>;

export class SessionModel {
  version = 0;
  readonly agents = new Map<string, AgentState>();
  readonly loops = new Map<string, LoopState>();
  readonly calls = new Map<string, CallState>();
  readonly callOrder: string[] = [];
  readonly tools = new Map<string, ToolState>();
  readonly runs = new Map<string, RunState>();
  readonly runOrder: string[] = [];
  readonly log: LogEntryState[] = [];
  readonly deliveries: DeliveryDecision[] = [];
  readonly memoryRuns = new Map<string, MemoryRunState>();
  readonly memoryMoments: MemoryMoment[] = [];
  readonly logs: LogLine[] = [];
  readonly alerts: Alert[] = [];
  readonly decisions: DecisionState[] = [];
  readonly asks = new Map<string, AskState>();
  readonly gaps: Array<{ dropped: number; fromSeq: number; toSeq: number; reason: string }> = [];
  readonly snapshots = new Map<string, { agentId: string | null; domain: string; loopPath: string | null; ts: number; data: unknown }>();
  /** Calls by toolCallId announced in a response, for linking tool calls to the call that asked. */
  private readonly toolCallOwner = new Map<string, string>();
  /** Last call of each cache stream. */
  private readonly streamTail = new Map<string, string>();
  private readonly cachedModels = new Set<string>();
  private readonly sizes = new Map<string, MessageSize>();
  attached = false;

  constructor(readonly blobs: BlobSource) {}

  ingest(records: readonly AnyRecord[]): void {
    for (const record of records) {
      this.apply(record);
      if (record.seq > this.version) this.version = record.seq;
    }
  }

  // -------------------------------------------------------------------------

  private apply(record: AnyRecord): void {
    switch (record.kind) {
      case 'agent.registered':
        this.agents.set(record.data.agentId, { ...record.data, disposed: false });
        return;
      case 'agent.disposed': {
        const agent = this.agents.get(record.data.agentId);
        if (agent) agent.disposed = true;
        return;
      }
      case 'loop.created':
        this.loopFor(record.data.loopPath, record.data);
        return;
      case 'loop.disposed': {
        const loop = this.loops.get(record.data.loopPath);
        if (loop) loop.disposed = true;
        return;
      }
      case 'probe.state':
        this.attached = record.data.state !== 'detached';
        return;
      case 'stream.gap':
        this.gaps.push({ ...record.data });
        this.alert(record, 'stream_gap', 'serious', `${record.data.dropped} records dropped (${record.data.reason})`, null);
        return;
      case 'loop.run_start':
        return this.runStart(record);
      case 'loop.run_end': {
        const run = this.runs.get(runKey(record.scope.agentId, record.scope.loopPath, record.data.runId));
        if (run) {
          run.endedAt = record.ts;
          run.outcome = record.data.outcome;
          run.error = record.data.error ?? null;
        }
        if (record.data.outcome === 'error') {
          this.alert(record, 'error', 'serious', `Run failed: ${record.data.error ?? 'unknown error'}`, null);
        }
        return;
      }
      case 'llm.request':
        return this.callRequest(record);
      case 'context.manifest': {
        this.pendingManifests.set(record.data.callId, record.data);
        return;
      }
      case 'llm.payload': {
        const call = this.calls.get(record.data.callId);
        if (call) call.payloadRef = record.data.payload;
        return;
      }
      case 'llm.response_headers': {
        const { callId, status, headers, attempt } = record.data;
        const call = this.calls.get(callId);
        if (call) {
          const retryAfter = headers['retry-after'];
          call.httpAttempts.push({ attempt: attempt ?? call.httpAttempts.length + 1, status, ...(retryAfter && { retryAfter }) });
        }
        return;
      }
      case 'llm.first_token': {
        const call = this.calls.get(record.data.callId);
        if (call) call.firstTokenMs = record.data.msSinceRequest;
        return;
      }
      case 'llm.response':
        return this.callResponse(record);
      case 'tool.call_start':
        return this.toolStart(record);
      case 'tool.call_end': {
        const tool = this.toolFor(record.data.toolCallId, record);
        tool.endedAt = record.ts;
        tool.durationMs = record.data.durationMs ?? record.ts - tool.startedAt;
        tool.resultRef = record.data.result;
        tool.isError = record.data.isError;
        return;
      }
      case 'tool.persisted': {
        const tool = this.toolFor(record.data.toolCallId, record);
        tool.persisted = { mode: record.data.mode, originalSize: record.data.originalSize, keptSize: record.data.keptSize };
        return;
      }
      case 'permission.ask': {
        const ask = this.asks.get(record.data.askId) ?? { askId: record.data.askId, kind: record.data.kind, loopPath: record.scope.loopPath ?? null, openedAt: record.ts, voicedAt: null, settledAt: null };
        if (record.data.state === 'voiced') ask.voicedAt = record.ts;
        if (record.data.state === 'settled') ask.settledAt = record.ts;
        this.asks.set(ask.askId, ask);
        return;
      }
      case 'permission.decision': {
        this.decisions.push({
          seq: record.seq, ts: record.ts, kind: 'permission', loopPath: record.scope.loopPath ?? null,
          toolCallId: record.data.toolCallId ?? null, toolName: record.data.toolName, decision: record.data.decision,
          by: record.data.decidedBy, reason: record.data.reason ?? null, waitMs: record.data.waitMs ?? null,
          askId: record.data.askId ?? null, command: null,
        });
        if (record.data.toolCallId) {
          const tool = this.toolFor(record.data.toolCallId, record, record.data.toolName);
          tool.permission = {
            decision: record.data.decision,
            decidedBy: record.data.decidedBy,
            waitMs: record.data.waitMs ?? null,
            ...(record.data.reason !== undefined ? { reason: record.data.reason } : {}),
          };
        }
        if (record.data.decision === 'deny') {
          this.alert(record, 'permission_denied', 'warning', `${record.data.toolName} denied by ${record.data.decidedBy}`, record.data.toolCallId ? { type: 'tool', id: record.data.toolCallId } : null);
        }
        return;
      }
      case 'safety.bash': {
        this.decisions.push({
          seq: record.seq, ts: record.ts, kind: 'safety', loopPath: record.scope.loopPath ?? null,
          toolCallId: record.data.toolCallId ?? null, toolName: 'Bash', decision: record.data.decision,
          by: record.data.layer ?? null, reason: record.data.reason ?? null, waitMs: null, askId: null, command: record.data.command,
        });
        if (record.data.toolCallId) {
          const tool = this.toolFor(record.data.toolCallId, record, 'Bash');
          tool.safety = { decision: record.data.decision, layer: record.data.layer ?? null, reason: record.data.reason ?? null, command: record.data.command };
        }
        if (record.data.decision === 'block') {
          this.alert(record, 'safety_block', 'serious', `Bash blocked by ${record.data.layer ?? 'safety'}: ${record.data.reason ?? record.data.command}`, record.data.toolCallId ? { type: 'tool', id: record.data.toolCallId } : null);
        }
        return;
      }
      case 'safety.sandbox': {
        this.decisions.push({
          seq: record.seq, ts: record.ts, kind: 'sandbox', loopPath: record.scope.loopPath ?? null,
          toolCallId: record.data.toolCallId ?? null, toolName: 'Bash', decision: 'deny',
          by: record.data.kind, reason: record.data.detail, waitMs: null, askId: null,
          command: record.data.toolCallId ? this.tools.get(record.data.toolCallId)?.safety?.command ?? null : null,
        });
        if (record.data.toolCallId) this.toolFor(record.data.toolCallId, record, 'Bash').sandbox = { kind: record.data.kind, detail: record.data.detail };
        this.alert(record, 'sandbox_denial', 'warning', `Sandbox denied ${record.data.kind}: ${record.data.detail}`, record.data.toolCallId ? { type: 'tool', id: record.data.toolCallId } : null);
        return;
      }
      case 'context.usage':
        if (record.scope.loopPath) this.loopFor(record.scope.loopPath).contextUsage = { ...record.data, ts: record.ts };
        return;
      case 'memory.state':
        return this.memoryState(record);
      case 'memory.observer_retry': {
        const run = this.memoryRuns.get(`${record.scope.loopPath ?? ''}:${record.data.runId}`);
        run?.retries?.push(record.data);
        return;
      }
      case 'memory.observer_start':
      case 'memory.reflector_start':
      case 'memory.observer_end':
      case 'memory.reflector_end':
        return this.memoryRun(record);
      case 'memory.swap':
      case 'memory.activation':
      case 'memory.reflection':
      case 'memory.recovered':
      case 'memory.gap':
      case 'compaction.overflow_drop':
        this.memoryMoment(record);
        return;
      case 'memory.error':
        this.memoryMoment(record);
        this.alert(record, 'memory_error', 'serious', `Memory ${record.data.operation} failed: ${record.data.message}`, null);
        return;
      case 'duplex.log_entry':
        this.log.push({ ...record.data, recordTs: record.ts, agentId: record.scope.agentId ?? null });
        return;
      case 'duplex.delivery_decision': {
        const d = record.data;
        this.deliveries.push(
          d.decision === 'delivered'
            ? { ts: record.ts, agentId: record.scope.agentId ?? null, decision: 'delivered', wake: d.wake, via: d.via, heldMs: d.heldMs, count: null }
            : { ts: record.ts, agentId: record.scope.agentId ?? null, decision: 'dropped', wake: null, via: null, heldMs: null, count: d.count },
        );
        return;
      }
      case 'subagent.spawned':
        this.loopFor(record.data.loopPath, {
          agentId: record.scope.agentId ?? '',
          loopPath: record.data.loopPath,
          role: 'subagent',
          ...(record.scope.loopPath ? { parentLoopPath: record.scope.loopPath } : {}),
        });
        return;
      case 'subagent.failed':
        this.alert(record, 'error', 'serious', `Sub-agent failed: ${record.data.error}`, { type: 'loop', id: record.data.loopPath });
        return;
      case 'subagent.dead_lettered':
        this.alert(record, 'dead_letter', 'serious', `Undeliverable ${record.data.kind} result: ${record.data.reason}`, null);
        return;
      case 'error.classified':
        this.alert(record, 'error', 'serious', `${record.data.category}: ${record.data.message}`, null);
        return;
      case 'retry.scheduled':
        this.alert(record, 'retry', 'warning', `Retry ${record.data.attempt} in ${record.data.delayMs} ms${record.data.category ? ` (${record.data.category})` : ''}`, null);
        return;
      case 'probe.error':
        // The probe reports its own failures through the stream; the session's data may be incomplete near here.
        this.alert(record, 'probe_error', 'warning', `Inspector instrumentation failed at ${record.data.site}: ${record.data.message}. Records near this point may be missing.`, null);
        return;
      case 'retry.exhausted':
        this.alert(record, 'error', 'critical', `Retries exhausted after ${record.data.attempts} attempts`, null);
        return;
      case 'log.line':
        this.logs.push({
          seq: record.seq,
          ts: record.ts,
          level: record.data.level,
          loopPath: record.scope.loopPath ?? null,
          message: record.data.message,
          ...(record.data.data !== undefined ? { data: record.data.data } : {}),
        });
        return;
      case 'state.snapshot': {
        const loopPath = record.scope.loopPath ?? null;
        const agentId = record.scope.agentId ?? null;
        this.snapshots.set(`${agentId ?? ''}|${loopPath ?? ''}|${record.data.domain}`, { agentId, domain: record.data.domain, loopPath, ts: record.ts, data: record.data.data });
        if (record.data.domain === 'memory' && loopPath) this.memoryFromSnapshot(loopPath, record.data.data, record.ts);
        return;
      }
      default:
        return;
    }
  }

  private readonly pendingManifests = new Map<string, RecordDataMap['context.manifest']>();

  private loopFor(loopPath: string, info?: LoopInfo): LoopState {
    let loop = this.loops.get(loopPath);
    if (!loop) {
      loop = {
        info: info ?? { agentId: '', loopPath, role: loopPath.includes('/') ? 'subagent' : 'main' },
        disposed: false,
        callIds: [],
        memory: null,
        contextUsage: null,
      };
      if (!info && loopPath.includes('/')) loop.info.parentLoopPath = loopPath.slice(0, loopPath.lastIndexOf('/'));
      this.loops.set(loopPath, loop);
    } else if (info) {
      loop.info = { ...loop.info, ...info };
    }
    return loop;
  }

  private runStart(record: Rec<'loop.run_start'>): void {
    const loopPath = record.scope.loopPath ?? 'main';
    const key = runKey(record.scope.agentId, loopPath, record.data.runId);
    const causeTags = (record.data.causeTags ?? []).flatMap((tag) => {
      try {
        const parsed = JSON.parse(tag) as { kind?: unknown; seq?: unknown };
        return typeof parsed.kind === 'string' && typeof parsed.seq === 'number' ? [{ kind: parsed.kind, seq: parsed.seq }] : [];
      } catch {
        return [];
      }
    });
    const existing = this.runs.get(key);
    if (existing) {
      // A retry attempt reopens the same run.
      existing.endedAt = null;
      existing.outcome = null;
      return;
    }
    this.loopFor(loopPath);
    this.runs.set(key, { key, agentId: record.scope.agentId ?? null, loopPath, runId: record.data.runId, startedAt: record.ts, endedAt: null, outcome: null, error: null, causeTags, callIds: [], toolCallIds: [] });
    this.runOrder.push(key);
  }

  private callRequest(record: Rec<'llm.request'>): void {
    const d = record.data;
    const manifest = this.pendingManifests.get(d.callId) ?? null;
    this.pendingManifests.delete(d.callId);
    const loopPath = record.scope.loopPath ?? null;
    const call: CallState = {
      callId: d.callId,
      seq: record.seq,
      agentId: record.scope.agentId,
      loopPath,
      runId: record.scope.runId ?? null,
      purpose: d.purpose,
      provider: d.provider,
      modelId: d.modelId,
      ...(d.cacheRetention !== undefined ? { cacheRetention: d.cacheRetention } : {}),
      startedAt: record.ts,
      systemRef: d.system ?? null,
      messageRefs: d.messages,
      manifest: manifest ? { segments: manifest.segments, breakpoints: manifest.breakpoints, removed: manifest.removed } : null,
      payloadRef: null,
      httpAttempts: [],
      responseRef: null,
      firstTokenMs: null,
      durationMs: null,
      endedAt: null,
      usage: null,
      stopReason: null,
      error: null,
      calibration: null,
      cache: null,
      previousCallId: null,
      nextCallId: null,
      toolCallIds: [],
      parentToolCallId: d.parentToolCallId ?? null,
    };
    // The tool call may not have been seen yet (a classifier runs before the tool starts).
    if (call.parentToolCallId) this.toolFor(call.parentToolCallId, record).sideCallIds.push(call.callId);
    const stream = streamKey(call);
    const previous = this.streamTail.get(stream);
    if (previous) {
      call.previousCallId = previous;
      const prev = this.calls.get(previous);
      if (prev) prev.nextCallId = call.callId;
    }
    this.streamTail.set(stream, call.callId);
    this.calls.set(call.callId, call);
    this.callOrder.push(call.callId);
    if (loopPath) {
      const loop = this.loopFor(loopPath);
      loop.callIds.push(call.callId);
      if (!loop.info.modelId) loop.info.modelId = d.modelId;
      if (!loop.info.provider) loop.info.provider = d.provider;
    }
    const run = call.runId && loopPath ? this.runs.get(runKey(call.agentId, loopPath, call.runId)) : undefined;
    run?.callIds.push(call.callId);
    // A first estimate while the call is in flight.
    call.calibration = this.calibrateCall(call);
  }

  private callResponse(record: Rec<'llm.response'>): void {
    const d = record.data;
    const call = this.calls.get(d.callId);
    if (!call) return;
    call.responseRef = d.message ?? null;
    call.stopReason = d.stopReason;
    call.error = d.errorMessage ?? null;
    call.usage = d.usage ?? null;
    call.durationMs = d.durationMs;
    call.endedAt = record.ts;
    if (call.usage && (call.usage.cacheRead > 0 || call.usage.cacheWrite > 0)) this.cachedModels.add(call.modelId);
    call.calibration = this.calibrateCall(call);
    const previous = call.previousCallId ? this.calls.get(call.previousCallId) ?? null : null;
    const cancelled = d.stopReason === 'aborted' || d.stopReason === 'error';
    call.cache = analyzeCache(
      cancelled ? { ...this.cacheSide(call), usage: null } : this.cacheSide(call),
      previous && previous.calibration ? this.cacheSide(previous) : null,
      this.eventsBetween(call.loopPath, previous?.startedAt ?? 0, call.startedAt),
      { modelEverCached: this.cachedModels.has(call.modelId), ...(call.cacheRetention !== undefined ? { cacheRetention: call.cacheRetention } : {}) },
    );
    // Side calls (observer, reflector, classifier) have no manifest to explain a break.
    if (call.cache.verdict === 'break' && call.purpose === 'turn') {
      this.alert(record, 'cache_break', 'warning', call.cache.sentence, { type: 'call', id: call.callId }, call.loopPath);
    }
    if (d.stopReason === 'aborted') {
      // Cancelled on purpose (a finished sub-agent, a user abort): not an error.
    } else if (d.stopReason === 'error' || call.error) {
      this.alert(record, 'error', 'serious', `Call failed: ${call.error ?? d.stopReason}`, { type: 'call', id: call.callId }, call.loopPath);
    }
    if (call.responseRef) this.linkToolCalls(call);
  }

  private linkToolCalls(call: CallState): void {
    const json = this.blobs.blob(call.responseRef!);
    if (!json) return;
    try {
      const message = JSON.parse(json) as { content?: unknown };
      if (!Array.isArray(message.content)) return;
      for (const part of message.content as Array<{ type?: unknown; id?: unknown }>) {
        if (part.type === 'toolCall' && typeof part.id === 'string') {
          this.toolCallOwner.set(part.id, call.callId);
          if (!call.toolCallIds.includes(part.id)) call.toolCallIds.push(part.id);
          const tool = this.tools.get(part.id);
          if (tool && !tool.callId) tool.callId = call.callId;
        }
      }
    } catch {
      // Unparseable response: tool calls stay unlinked.
    }
  }

  private toolStart(record: Rec<'tool.call_start'>): void {
    const tool = this.toolFor(record.data.toolCallId, record, record.data.toolName);
    tool.startedAt = record.ts;
    tool.argsRef = record.data.args;
    tool.toolName = record.data.toolName;
    if (record.data.callId) tool.callId = record.data.callId;
  }

  private toolFor(toolCallId: string, record: AnyRecord, toolName = 'unknown'): ToolState {
    let tool = this.tools.get(toolCallId);
    if (!tool) {
      const loopPath = record.scope.loopPath ?? null;
      tool = {
        toolCallId,
        toolName,
        agentId: record.scope.agentId,
        loopPath,
        runId: record.scope.runId ?? null,
        callId: this.toolCallOwner.get(toolCallId) ?? null,
        startedAt: record.ts,
        endedAt: null,
        durationMs: null,
        argsRef: null,
        resultRef: null,
        isError: false,
        sideCallIds: [],
        permission: null,
        safety: null,
        sandbox: null,
        persisted: null,
      };
      this.tools.set(toolCallId, tool);
      const run = tool.runId && loopPath ? this.runs.get(runKey(tool.agentId, loopPath, tool.runId)) : undefined;
      run?.toolCallIds.push(toolCallId);
    }
    return tool;
  }

  private memoryState(record: Rec<'memory.state'>): void {
    const loopPath = record.scope.loopPath;
    if (!loopPath) return;
    const d = record.data;
    this.loopFor(loopPath).memory = {
      observationsRef: d.observations,
      observationTokens: d.observationTokens,
      generation: d.generation,
      bufferedChunks: d.bufferedChunks,
      bufferWatermark: d.bufferWatermark ?? null,
      observedPrefix: d.observedPrefix ?? null,
      thresholds: d.thresholds,
      utilization: d.utilization ?? null,
      ts: record.ts,
    };
  }

  private memoryFromSnapshot(loopPath: string, data: unknown, ts: number): void {
    const d = data as Partial<RecordDataMap['memory.state']> | null;
    if (!d || typeof d.observations !== 'string' || !d.thresholds) return;
    const loop = this.loopFor(loopPath);
    if (loop.memory && loop.memory.ts > ts) return;
    loop.memory = {
      observationsRef: d.observations,
      observationTokens: d.observationTokens ?? 0,
      generation: d.generation ?? 0,
      bufferedChunks: d.bufferedChunks ?? [],
      bufferWatermark: d.bufferWatermark ?? null,
      observedPrefix: d.observedPrefix ?? null,
      thresholds: d.thresholds,
      utilization: d.utilization ?? null,
      ts,
    };
  }

  private memoryRun(record: Rec<'memory.observer_start' | 'memory.reflector_start' | 'memory.observer_end' | 'memory.reflector_end'>): void {
    const operation = record.kind.startsWith('memory.observer') ? 'observer' : 'reflector';
    const id = `${record.scope.loopPath ?? ''}:${record.data.runId}`;
    if (record.kind === 'memory.observer_start' || record.kind === 'memory.reflector_start') {
      const d = record.data as RecordDataMap['memory.observer_start'] & Partial<RecordDataMap['memory.reflector_start']>;
      this.memoryRuns.set(id, {
        id,
        operation,
        loopPath: record.scope.loopPath ?? null,
        runId: record.scope.runId ?? null,
        startedAt: record.ts,
        endedAt: null,
        trigger: d.trigger,
        outcome: null,
        error: null,
        callId: null,
        retries: d.tracksAttempts ? [] : null,
        inputRange: d.inputRange ?? null,
        inputTokens: d.inputTokens ?? null,
        generation: d.generation ?? null,
        outputRef: null,
        previousRef: null,
        nextRef: null,
        tokensBefore: null,
        tokensAfter: null,
      });
      return;
    }
    const run = this.memoryRuns.get(id);
    if (!run) return;
    const d = record.data as RecordDataMap['memory.observer_end'] & Partial<RecordDataMap['memory.reflector_end']>;
    run.endedAt = record.ts;
    run.outcome = d.outcome;
    run.error = d.error ?? null;
    run.callId = d.callId ?? this.memoryCallFor(run);
    run.outputRef = d.observations ?? null;
    run.previousRef = d.previous ?? null;
    run.nextRef = d.next ?? null;
    run.tokensBefore = d.tokensBefore ?? null;
    run.tokensAfter = d.tokensAfter ?? null;
  }

  /** A memory run's own LLM call: the latest call of its purpose in its loop inside its time window. */
  private memoryCallFor(run: MemoryRunState): string | null {
    for (let i = this.callOrder.length - 1; i >= 0; i--) {
      const call = this.calls.get(this.callOrder[i]!)!;
      if (call.startedAt < run.startedAt) break;
      if (call.purpose === run.operation && call.loopPath === run.loopPath) return call.callId;
    }
    return null;
  }

  private memoryMoment(record: AnyRecord): void {
    const kind = record.kind === 'compaction.overflow_drop' ? 'overflow_drop' : (record.kind.slice('memory.'.length) as MemoryMoment['kind']);
    this.memoryMoments.push({
      id: `m${record.seq}`,
      kind,
      loopPath: record.scope.loopPath ?? null,
      runId: record.scope.runId ?? null,
      ts: record.ts,
      data: record.data as unknown as Record<string, unknown>,
    });
  }

  private eventsBetween(loopPath: string | null, from: number, to: number): BetweenEvents {
    const events: BetweenEvents = { swaps: 0, reflections: 0, deferredToolLoads: 0 };
    for (let i = this.memoryMoments.length - 1; i >= 0; i--) {
      const m = this.memoryMoments[i]!;
      if (m.ts < from) break;
      if (m.ts > to || m.loopPath !== loopPath) continue;
      if (m.kind === 'swap') events.swaps++;
      if (m.kind === 'reflection') events.reflections++;
    }
    return events;
  }

  // -------------------------------------------------------------------------
  // Calibration

  sizeOf(ref: string): MessageSize {
    let size = this.sizes.get(ref);
    if (!size) {
      const json = this.blobs.blob(ref);
      size = json ? messageSize(json) : { bytes: 0, toolBytes: 0, role: 'unknown', contentKey: ref };
      if (json) this.sizes.set(ref, size);
    }
    return size;
  }

  private calibrateCall(call: CallState) {
    // In flight, the manifest's raw estimate at the loop's learned ratio:
    // Cortex publishes it on building the request, before llm.request.
    const ratio = call.loopPath ? this.loops.get(call.loopPath)?.contextUsage?.ratio : undefined;
    return calibrate({
      system: call.systemRef ? this.sizeOf(call.systemRef) : null,
      messages: call.messageRefs.map((ref) => this.sizeOf(ref)),
      segments: call.manifest?.segments ?? null,
      usage: call.usage,
      ...(ratio !== undefined ? { ratio } : {}),
    });
  }

  cacheSide(call: CallState): CacheSide {
    const calibration = call.calibration!;
    const keys = call.messageRefs.map((ref) => this.sizeOf(ref).contentKey);
    const fingerprint = call.systemRef ? [call.systemRef, ...keys] : keys;
    const tokens = call.systemRef ? [calibration.systemTokens, ...calibration.messageTokens] : calibration.messageTokens;
    return {
      callId: call.callId,
      fingerprint,
      tokens,
      usage: call.usage,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      systemOffset: call.systemRef ? 1 : 0,
      parts: calibration.parts,
      trimmed: new Set(call.manifest?.removed.microcompacted.map((m) => m.index) ?? []),
      failsafe: call.manifest?.removed.failsafe !== undefined,
      breakpoints: call.manifest ? { slotEnd: call.manifest.breakpoints.slotEnd, boundary: call.manifest.breakpoints.boundary } : null,
      hasManifest: call.manifest !== null,
    };
  }

  private alert(
    record: AnyRecord,
    kind: Alert['kind'],
    severity: Alert['severity'],
    message: string,
    target: Alert['target'],
    loopPath: string | null = record.scope.loopPath ?? null,
  ): void {
    this.alerts.push({ id: `a${record.seq}`, kind, severity, message, ts: record.ts, loopPath, target });
  }
}

/** A run's key. Run ids count per loop and loop paths repeat across agents, so both qualify it. */
export function runKey(agentId: string | null | undefined, loopPath: string | undefined | null, runId: string): string {
  return `${agentId ? `${agentId}:` : ''}${loopPath ?? 'main'}#${runId}`;
}

/** A log entry's key: seqs count per agent's session log. */
export function logKey(agentId: string | null | undefined, seq: number): string {
  return `${agentId ?? ''}:${seq}`;
}

function streamKey(call: Pick<CallState, 'loopPath' | 'purpose' | 'modelId'>): string {
  return `${call.loopPath ?? ''}|${call.purpose}|${call.modelId}`;
}
