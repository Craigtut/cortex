/**
 * Read side of the session model: builds the API shapes (api/types.ts) the
 * HTTP API, the live feed and the MCP tools return.
 */

import type {
  CostBreakdown,
  CacheReport,
  GatesReport,
  Decision,
  DuplexLogEntry,
  StateSnapshot,
  Alert,
  CallDetail,
  CallListItem,
  CallPart,
  Exchange,
  ExchangeStep,
  LoopSummary,
  MemoryEventItem,
  MemoryGauges,
  MemoryView,
  MessageRow,
  PartTokens,
  SessionListItem,
  SessionState,
  SessionSummary,
  ToolCallItem,
  WorkActivity,
} from '../api/types.js';
import { exchangeStart, groupExchanges, type ExchangeIndex } from '../analysis/exchanges.js';
import { costBreakdown, usageBaselines } from '../analysis/cost.js';
import { duplexLog } from '../analysis/duplex-log.js';
import { gatesReport } from '../analysis/gates.js';
import { cacheReport } from '../analysis/cache-report.js';
import { formatDuration, formatTokens, formatUsd } from '../analysis/format.js';
import type { SessionRow } from '../store/store.js';
import type { SessionModel } from './session-model.js';
import { logKey, runKey } from './session-model.js';
import type { CallState, LoopState, MemoryRunState, MemoryMoment, ToolState } from './state.js';

export class SessionQueries {
  private exchangeCache: { version: number; index: ExchangeIndex } | null = null;

  constructor(private readonly model: SessionModel, private readonly isConnected = () => false) {}

  private activity(unfinished: boolean): WorkActivity {
    const live = this.isConnected();
    return { inFlight: unfinished && live, completionMissing: unfinished && !live };
  }

  listItem(row: SessionRow, live: { connected: boolean; attached: boolean }): SessionListItem {
    let costUsd = 0;
    for (const call of this.model.calls.values()) costUsd += call.usage?.costUsd ?? 0;
    const state: SessionState = row.source === 'recording' ? 'recorded' : !live.connected ? 'ended' : live.attached ? 'attached' : 'connected';
    return {
      id: row.id,
      appName: row.appName,
      pid: row.pid,
      source: row.source,
      state,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      cortexVersion: row.cortexVersion,
      calls: this.model.calls.size,
      costUsd,
    };
  }

  summary(item: SessionListItem): SessionSummary {
    const m = this.model;
    let costUsd = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
    for (const call of m.calls.values()) {
      const u = call.usage;
      if (!u) continue;
      costUsd += u.costUsd ?? 0;
      input += u.input;
      output += u.output;
      cacheRead += u.cacheRead;
      cacheWrite += u.cacheWrite;
    }
    const allInput = input + cacheRead + cacheWrite;
    return {
      session: item,
      agents: [...m.agents.values()].map(({ disposed: _d, ...agent }) => agent),
      loops: this.loops(),
      totals: { costUsd, cost: this.cost(), input, output, cacheRead, cacheWrite, calls: m.calls.size, toolCalls: m.tools.size, cacheReadShare: allInput > 0 ? cacheRead / allInput : null },
      alerts: [...m.alerts].reverse(),
      version: m.version,
      gaps: m.gaps,
    };
  }

  loops(): LoopSummary[] {
    const loops = [...this.model.loops.values()];
    const depthOf = (loop: LoopState): number => {
      let depth = 0;
      let parent = loop.info.parentLoopPath;
      while (parent) {
        depth++;
        parent = this.model.loops.get(parent)?.info.parentLoopPath;
      }
      return depth;
    };
    const order = (path: string) => (path === 'facade' ? '0' : path.startsWith('talker') ? '1' : path.startsWith('reasoner') ? '2' : '3') + path;
    return loops
      .filter((loop) => loop.callIds.length > 0 || loop.info.role !== 'main' || loop.info.loopPath !== 'facade')
      .sort((a, b) => order(a.info.loopPath).localeCompare(order(b.info.loopPath)))
      .map((loop) => this.loopSummary(loop, depthOf(loop)));
  }

  private loopSummary(loop: LoopState, depth: number): LoopSummary {
    let costUsd = 0, read = 0, all = 0;
    let latestTurn: CallState | null = null;
    let inFlight = false;
    for (const id of loop.callIds) {
      const call = this.model.calls.get(id)!;
      costUsd += call.usage?.costUsd ?? 0;
      if (call.usage) {
        read += call.usage.cacheRead;
        all += call.usage.input + call.usage.cacheRead + call.usage.cacheWrite;
      }
      if (call.endedAt === null) inFlight = true;
      if (call.purpose === 'turn') latestTurn = call;
    }
    const info = loop.info;
    const contextWindow = loop.contextUsage?.window ?? info.contextWindow ?? null;
    return {
      loopPath: info.loopPath,
      agentId: info.agentId,
      role: info.role,
      modelId: info.modelId ?? null,
      provider: info.provider ?? null,
      contextWindow,
      parentLoopPath: info.parentLoopPath ?? null,
      depth,
      label: loopLabel(info.loopPath, info.role),
      calls: loop.callIds.length,
      costUsd,
      lastContextTokens: loop.contextUsage?.tokens ?? latestTurn?.calibration?.total ?? null,
      contextBasis: loop.contextUsage?.basis ?? null,
      lastParts: latestTurn ? partTokens(latestTurn) : [],
      cacheReadShare: all > 0 ? read / all : null,
      inFlight: inFlight && this.isConnected(),
      memory: this.memoryGauges(loop, latestTurn),
      disposed: loop.disposed,
    };
  }

  private memoryGauges(loop: LoopState, latestTurn: CallState | null): MemoryGauges | null {
    const state = loop.memory;
    if (!state) return null;
    const path = loop.info.loopPath;
    const runs = [...this.model.memoryRuns.values()].filter((r) => r.loopPath === path);
    const moments = this.model.memoryMoments.filter((m) => m.loopPath === path);
    const window = loop.info.contextWindow;
    const utilization = state.utilization ?? loop.contextUsage?.utilization
      ?? (window && latestTurn?.calibration ? latestTurn.calibration.total / window : null);
    const running = this.isConnected() ? runs.find((r) => r.endedAt === null) : undefined;
    return {
      observationTokens: state.observationTokens,
      generation: state.generation,
      bufferedChunks: state.bufferedChunks.length,
      thresholds: state.thresholds,
      utilization,
      reflectionAt: window ? Math.round(state.thresholds.reflection * window) : null,
      swaps: moments.filter((m) => m.kind === 'swap').length,
      reflections: moments.filter((m) => m.kind === 'reflection').length,
      observerRuns: runs.filter((r) => r.operation === 'observer').length,
      running: running ? running.operation : null,
    };
  }

  // -------------------------------------------------------------------------
  // Calls

  calls(filter: { loopPath?: string; purpose?: string } = {}): CallListItem[] {
    const index = this.exchanges_();
    const out: CallListItem[] = [];
    for (const id of this.model.callOrder) {
      const call = this.model.calls.get(id)!;
      if (filter.loopPath && call.loopPath !== filter.loopPath) continue;
      if (filter.purpose && call.purpose !== filter.purpose) continue;
      out.push(this.callItem(call, index));
    }
    return out;
  }

  private callItem(call: CallState, index: ExchangeIndex): CallListItem {
    const exchangeId = this.exchangeOfCall(call, index);
    return {
      callId: call.callId,
      seq: call.seq,
      agentId: call.agentId,
      loopPath: call.loopPath,
      runId: call.runId,
      purpose: call.purpose,
      provider: call.provider,
      modelId: call.modelId,
      startedAt: call.startedAt,
      durationMs: call.durationMs,
      ttftMs: call.firstTokenMs,
      usage: call.usage,
      stopReason: call.stopReason,
      error: call.error,
      ...this.activity(call.endedAt === null),
      parts: partTokens(call),
      totalTokens: call.calibration?.total ?? 0,
      verdict: call.cache?.verdict ?? 'none',
      exchangeId,
      toolCallIds: call.toolCallIds,
      parentToolCallId: call.parentToolCallId,
      sentence: this.callSentence(call),
    };
  }

  call(callId: string): CallDetail | null {
    const call = this.model.calls.get(callId);
    if (!call) return null;
    const item = this.callItem(call, this.exchanges_());
    const previous = call.previousCallId ? this.model.calls.get(call.previousCallId) ?? null : null;
    // Compare by content key: pi re-stamps a timestamp on messages, which
    // would make an unchanged message look removed and re-added.
    const keyOf = (ref: string) => this.model.sizeOf(ref).contentKey;
    const previousKeys = new Set((previous?.messageRefs ?? []).map(keyOf));
    const calibration = call.calibration!;
    const trimmed = new Map(call.manifest?.removed.microcompacted.map((m) => [m.index, m]) ?? []);
    const callParts: CallPart[] = calibration.parts.map((part) => ({
      kind: part.kind,
      ...(part.name !== undefined ? { name: part.name } : {}),
      tokens: part.tokens,
      range: part.range,
      changed: previous !== null && call.messageRefs.slice(part.range[0], part.range[1]).some((ref) => !previousKeys.has(keyOf(ref))),
    }));
    const partIndexOf = (index: number) => {
      const i = callParts.findIndex((p) => p.kind !== 'tools' && index >= p.range[0] && index < p.range[1]);
      return i;
    };
    const messages: MessageRow[] = call.messageRefs.map((ref, index) => {
      const json = this.model.blobs.blob(ref);
      const { role, preview } = previewOf(json);
      const trim = trimmed.get(index);
      return {
        index,
        ref,
        key: keyOf(ref),
        role,
        tokens: calibration.messageTokens[index] ?? 0,
        partIndex: partIndexOf(index),
        preview,
        isNew: previous !== null && !previousKeys.has(keyOf(ref)),
        ...(trim ? { trimmed: { action: trim.action, savedTokens: trim.savedTokens } } : {}),
      };
    });
    const loop = call.loopPath ? this.model.loops.get(call.loopPath) : undefined;
    const contextWindow = loop?.info.contextWindow ?? null;
    const activation = loop?.memory?.thresholds.activation;
    return {
      ...item,
      callParts,
      messages,
      cache: call.cache ?? { verdict: 'none', previousCallId: null, expired: null, commonPrefix: 0, expectedReusable: 0, read: 0, written: 0, uncached: 0, divergence: null, lostTokens: 0, hints: [], sentence: '' },
      previousCallId: call.previousCallId,
      nextCallId: call.nextCallId,
      systemRef: call.systemRef,
      payloadRef: call.payloadRef,
      httpAttempts: call.httpAttempts,
      responseRef: call.responseRef,
      breakpoints: call.manifest?.breakpoints ?? null,
      removed: {
        microcompacted: call.manifest?.removed.microcompacted.length ?? 0,
        failsafeHidden: call.manifest?.removed.failsafe?.hiddenCount ?? 0,
      },
      contextWindow,
      activationTokens: contextWindow && activation ? Math.round(contextWindow * activation) : null,
      tools: call.toolCallIds.map((id) => this.model.tools.get(id)).filter((t): t is ToolState => !!t).map((t) => this.toolItem(t)),
      memoryBefore: this.memoryEvents(call.loopPath).filter((e) => e.ts > (previous?.startedAt ?? 0) && e.ts <= call.startedAt),
    };
  }

  private callSentence(call: CallState): string {
    const who = call.loopPath ? loopLabel(call.loopPath, this.model.loops.get(call.loopPath)?.info.role) : 'Unscoped';
    const what = call.purpose === 'turn' ? 'turn' : call.purpose;
    if (call.endedAt === null) {
      const status = this.isConnected() ? 'in flight' : 'with no completion recorded';
      return `${who} ${what} call ${status}, ${formatTokens(call.calibration?.total ?? 0)} context.`;
    }
    if (call.error) return `${who} ${what} call failed: ${call.error}`;
    const u = call.usage;
    const parts = [`${who} ${what} call: ${formatTokens(call.calibration?.total ?? 0)} in, ${formatTokens(u?.output ?? 0)} out`];
    if (call.durationMs !== null) parts.push(formatDuration(call.durationMs));
    if (u?.costUsd) parts.push(formatUsd(u.costUsd));
    let sentence = parts.join(', ') + '.';
    if (call.cache?.sentence) sentence += ` ${call.cache.sentence}`;
    if (call.toolCallIds.length > 0) sentence += ` Asked for ${call.toolCallIds.length} tool call${call.toolCallIds.length === 1 ? '' : 's'}.`;
    return sentence;
  }

  // -------------------------------------------------------------------------
  // Tools and memory

  tool(toolCallId: string): ToolCallItem | null {
    const tool = this.model.tools.get(toolCallId);
    return tool ? this.toolItem(tool) : null;
  }

  /** Every tool call in start order. */
  tools(): ToolCallItem[] {
    return [...this.model.tools.values()].sort((a, b) => a.startedAt - b.startedAt).map((t) => this.toolItem(t));
  }

  toolItem(tool: ToolState): ToolCallItem {
    const bits = [`${tool.toolName}`];
    if (tool.durationMs !== null) bits.push(`ran ${formatDuration(tool.durationMs)}`);
    if (tool.permission?.waitMs) bits.push(`waited ${formatDuration(tool.permission.waitMs)} for permission (${tool.permission.decidedBy})`);
    if (tool.safety?.decision === 'block') bits.push(`blocked by ${tool.safety.layer ?? 'safety'}`);
    if (tool.persisted) bits.push(`result ${tool.persisted.mode}, ${tool.persisted.originalSize.toLocaleString()} chars to ${tool.persisted.keptSize.toLocaleString()}`);
    if (tool.isError) bits.push('returned an error');
    const activity = this.activity(tool.endedAt === null);
    if (activity.completionMissing) bits.push('no completion recorded');
    return {
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      loopPath: tool.loopPath,
      callId: tool.callId,
      startedAt: tool.startedAt,
      durationMs: tool.durationMs,
      isError: tool.isError,
      argsRef: tool.argsRef,
      resultRef: tool.resultRef,
      ...activity,
      permission: tool.permission ? { decision: tool.permission.decision, decidedBy: tool.permission.decidedBy, waitMs: tool.permission.waitMs } : null,
      safety: tool.safety ? { decision: tool.safety.decision, layer: tool.safety.layer, reason: tool.safety.reason } : null,
      persisted: tool.persisted,
      sideCalls: tool.sideCallIds.flatMap((id) => {
        const c = this.model.calls.get(id);
        return c ? [{ callId: id, purpose: c.purpose, costUsd: c.usage?.costUsd ?? null }] : [];
      }),
      summary: bits.join(', ') + '.',
    };
  }

  memoryEvents(loopPath?: string | null): MemoryEventItem[] {
    const out: MemoryEventItem[] = [];
    for (const run of this.model.memoryRuns.values()) {
      if (loopPath !== undefined && run.loopPath !== loopPath) continue;
      out.push(memoryRunItem(run, this.isConnected()));
    }
    for (const moment of this.model.memoryMoments) {
      if (loopPath !== undefined && moment.loopPath !== loopPath) continue;
      out.push(memoryMomentItem(moment));
    }
    return out.sort((a, b) => a.ts - b.ts);
  }

  // -------------------------------------------------------------------------
  // Exchanges

  private exchanges_(): ExchangeIndex {
    if (this.exchangeCache?.version !== this.model.version) {
      const runs = this.model.runOrder.map((key) => this.model.runs.get(key)!);
      this.exchangeCache = { version: this.model.version, index: groupExchanges(this.model.log, runs) };
    }
    return this.exchangeCache.index;
  }

  /** Gate verdicts in order, optionally only denials and blocks, or one loop's. */
  decisions(filter: { loopPath?: string; deniedOnly?: boolean; kind?: Decision['kind'] } = {}): Decision[] {
    return this.model.decisions.filter(
      (d) => (!filter.loopPath || d.loopPath === filter.loopPath) && (!filter.kind || d.kind === filter.kind) && (!filter.deniedOnly || d.decision !== 'allow'),
    );
  }

  /** The latest snapshot of each state domain, optionally one domain or one loop's. */
  state(filter: { domain?: string; loopPath?: string } = {}): StateSnapshot[] {
    return [...this.model.snapshots.values()]
      .filter((s) => (!filter.domain || s.domain === filter.domain) && (!filter.loopPath || s.loopPath === filter.loopPath))
      .map((s) => ({ agentId: s.agentId, loopPath: s.loopPath, domain: s.domain, ts: s.ts, data: s.data }));
  }

  gates(): GatesReport {
    return gatesReport(this.model);
  }

  cacheReport(): CacheReport {
    return cacheReport([...this.model.calls.values()], this.cost().byPurpose);
  }

  duplexLog(): DuplexLogEntry[] {
    const m = this.model;
    const index = this.exchanges_();
    return duplexLog({
      log: m.log,
      runs: m.runOrder.map((key) => m.runs.get(key)!),
      calls: m.calls,
      tools: m.tools,
      deliveries: m.deliveries,
      exchangeOfEntry: (entry) => index.byEntry.get(logKey(entry.agentId, entry.seq)) ?? null,
    });
  }

  cost(): CostBreakdown {
    const m = this.model;
    return costBreakdown(m.calls.values(), usageBaselines(m.snapshots.values(), (loopPath) => m.loops.get(loopPath)?.info.parentLoopPath));
  }

  /**
   * The exchange a call belongs to: its run's, or for work outside any run
   * (background observer and reflector calls), the exchange under way when
   * it started, so every call's cost lands in some exchange.
   */
  private exchangeOfCall(call: CallState, index: ExchangeIndex): string | null {
    if (call.loopPath && call.runId) {
      const id = index.byRun.get(runKey(call.agentId, call.loopPath, call.runId));
      if (id) return id;
    }
    let found: string | null = null;
    for (const group of index.groups) {
      if (exchangeStart(group) <= call.startedAt) found = group.id;
      else break;
    }
    return found;
  }

  /** Calls outside the runs of their exchange, by exchange id. */
  private backgroundCallsByExchange(index: ExchangeIndex): Map<string, CallState[]> {
    const inRuns = new Set<string>();
    for (const group of index.groups) for (const run of group.runs) for (const id of run.callIds) inRuns.add(id);
    const out = new Map<string, CallState[]>();
    for (const call of this.model.calls.values()) {
      if (inRuns.has(call.callId)) continue;
      const id = this.exchangeOfCall(call, index);
      if (!id) continue;
      const list = out.get(id) ?? [];
      list.push(call);
      out.set(id, list);
    }
    return out;
  }

  exchanges(): Exchange[] {
    const index = this.exchanges_();
    const m = this.model;
    const background = this.backgroundCallsByExchange(index);
    return index.groups.map((group, i) => {
      const steps: ExchangeStep[] = [];
      for (const entry of group.entries) {
        const kind: ExchangeStep['kind'] = entry.type === 'utterance' ? 'utterance' : entry.type === 'reply' ? 'speech' : entry.type === 'directive' ? 'directive' : entry.type === 'delivery' ? 'delivery' : 'lifecycle';
        const step: ExchangeStep = {
          kind,
          ts: entry.timestamp,
          loopPath: entry.loopPath,
          label: entryLabel(entry.type, entry.data),
          ...(entry.content ? { text: entry.content } : {}),
          ...(entry.contentRef ? { textRef: entry.contentRef } : {}),
        };
        if (kind === 'delivery') {
          const decision = m.deliveries.find((d) => d.ts >= entry.recordTs && d.decision === 'delivered');
          step.delivery = { wake: entry.wake ?? null, via: decision?.via ?? null, heldMs: decision?.heldMs ?? null };
        }
        steps.push(step);
      }
      let calls = 0, toolCalls = 0, costUsd = 0, read = 0, allInput = 0;
      const toolCounts = new Map<string, number>();
      const loops = new Set<string>();
      let endedAt: number | null = 0;
      let unfinished = false;
      for (const run of group.runs) {
        loops.add(run.loopPath);
        const runCalls = run.callIds.map((id) => m.calls.get(id)!).filter(Boolean);
        const runTools = run.toolCallIds.map((id) => m.tools.get(id)!).filter(Boolean);
        let runCost = 0;
        for (const call of runCalls) {
          calls++;
          runCost += call.usage?.costUsd ?? 0;
          if (call.usage) {
            read += call.usage.cacheRead;
            allInput += call.usage.input + call.usage.cacheRead + call.usage.cacheWrite;
          }
        }
        costUsd += runCost;
        for (const tool of runTools) {
          toolCalls++;
          toolCounts.set(tool.toolName, (toolCounts.get(tool.toolName) ?? 0) + 1);
        }
        if (run.endedAt === null) unfinished = true;
        else if (endedAt !== null) endedAt = Math.max(endedAt, run.endedAt);
        steps.push({
          kind: 'run',
          ts: run.startedAt,
          loopPath: run.loopPath,
          label: `${loopLabel(run.loopPath, m.loops.get(run.loopPath)?.info.role)} run`,
          ref: { type: 'loop', id: run.loopPath },
          run: {
            runId: run.runId,
            outcome: run.outcome,
            endTs: run.endedAt,
            calls: runCalls.map((c) => ({ callId: c.callId, startedAt: c.startedAt, verdict: c.cache?.verdict ?? 'none', durationMs: c.durationMs, purpose: c.purpose, ...this.activity(c.endedAt === null) })),
            tools: runTools.map((t) => ({
              toolCallId: t.toolCallId,
              callId: t.callId,
              name: t.toolName,
              durationMs: t.durationMs,
              isError: t.isError,
              blocked: t.safety?.decision === 'block' || t.permission?.decision === 'deny',
            })),
            costUsd: runCost,
          },
        });
      }
      const backgroundCalls = background.get(group.id) ?? [];
      for (const call of backgroundCalls) {
        calls++;
        costUsd += call.usage?.costUsd ?? 0;
        if (call.usage) {
          read += call.usage.cacheRead;
          allInput += call.usage.input + call.usage.cacheRead + call.usage.cacheWrite;
        }
        if (call.loopPath) loops.add(call.loopPath);
      }
      const runKeys = new Set(group.runs.map((r) => `${r.loopPath}#${r.runId}`));
      let memoryEvents = 0;
      for (const event of this.memoryEventsForRuns(runKeys)) {
        memoryEvents++;
        steps.push({ kind: 'memory', ts: event.ts, loopPath: event.loopPath, label: event.sentence, ref: { type: 'memory', id: event.id } });
      }
      steps.sort((a, b) => a.ts - b.ts);
      const start = group.openedBy.kind === 'utterance' ? group.openedBy.entry.timestamp : group.openedBy.run.startedAt;
      for (const entry of group.entries) if (endedAt !== null) endedAt = Math.max(endedAt, entry.timestamp);
      const userText = group.openedBy.kind === 'utterance' ? group.openedBy.entry.content ?? null : null;
      const speech = [...group.entries].reverse().find((e) => e.type === 'reply' && (e.content || e.contentRef));
      const alerts = m.alerts.filter((a) => a.ts >= start && (endedAt === null || unfinished || a.ts <= endedAt) && (a.loopPath === null || loops.has(a.loopPath))).length;
      const toolsList = [...toolCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
      const durationMs = unfinished || !endedAt ? null : endedAt - start;
      const activity = this.activity(unfinished);
      return {
        id: group.id,
        index: i + 1,
        startedAt: start,
        endedAt: unfinished ? null : endedAt || null,
        ...activity,
        userText,
        replyText: speech?.content ?? null,
        replyRef: speech?.contentRef ?? null,
        steps,
        loops: [...loops],
        tools: toolsList,
        stats: { calls, toolCalls, costUsd, durationMs, cacheReadShare: allInput > 0 ? read / allInput : null, memoryEvents, alerts, backgroundCalls: backgroundCalls.length },
        sentence: exchangeSentence({ calls, toolCalls, loops: loops.size, durationMs, costUsd, memoryEvents, ...activity }),
      };
    });
  }

  private memoryEventsForRuns(runKeys: ReadonlySet<string>): MemoryEventItem[] {
    const out: MemoryEventItem[] = [];
    for (const run of this.model.memoryRuns.values()) {
      if (run.loopPath && run.runId && runKeys.has(`${run.loopPath}#${run.runId}`)) out.push(memoryRunItem(run, this.isConnected()));
    }
    for (const moment of this.model.memoryMoments) {
      if (moment.loopPath && moment.runId && runKeys.has(`${moment.loopPath}#${moment.runId}`)) out.push(memoryMomentItem(moment));
    }
    return out;
  }

  memory(loopPath: string): MemoryView | null {
    const loop = this.model.loops.get(loopPath);
    if (!loop) return null;
    const turns = loop.callIds.map((id) => this.model.calls.get(id)!).filter((c) => c.purpose === 'turn' && c.calibration);
    const latest = turns[turns.length - 1] ?? null;
    const state = loop.memory;
    return {
      loopPath,
      contextWindow: loop.info.contextWindow ?? null,
      state: state
        ? {
          observationsRef: state.observationsRef,
          observationTokens: state.observationTokens,
          generation: state.generation,
          bufferedChunks: state.bufferedChunks,
          observedPrefix: state.observedPrefix,
          thresholds: state.thresholds,
          utilization: state.utilization,
          ts: state.ts,
        }
        : null,
      gauges: this.memoryGauges(loop, latest),
      events: this.memoryEvents(loopPath),
      series: turns.map((call) => {
        const parts = call.calibration!.parts;
        const sum = (kind: string) => parts.filter((p) => p.kind === kind).reduce((n, p) => n + p.tokens, 0);
        return {
          callId: call.callId,
          ts: call.startedAt,
          total: call.calibration!.total,
          observations: sum('observations'),
          history: sum('history'),
          head: sum('system') + sum('tools') + sum('slot'),
          turn: sum('tick') + sum('stable_injection') + sum('volatile_injection') + sum('headline'),
        };
      }),
    };
  }

  // -------------------------------------------------------------------------

  alerts(): Alert[] {
    return [...this.model.alerts].reverse();
  }
}

export function partTokens(call: CallState): PartTokens[] {
  return (call.calibration?.parts ?? []).map((p) => ({ kind: p.kind, ...(p.name !== undefined ? { name: p.name } : {}), tokens: p.tokens }));
}

export function loopLabel(loopPath: string, role?: string): string {
  if (loopPath.includes('/')) return `sub-agent ${loopPath.slice(loopPath.lastIndexOf('/') + 1, loopPath.lastIndexOf('/') + 9)}`;
  if (role === 'talker' || loopPath === 'talker') return 'Talker';
  if (role === 'reasoner' || loopPath === 'reasoner') return 'Reasoner';
  return loopPath.charAt(0).toUpperCase() + loopPath.slice(1);
}

function entryLabel(type: string, data: Record<string, unknown> | undefined): string {
  switch (type) {
    case 'utterance': return 'User';
    case 'reply': return 'Talker said';
    case 'directive': return `Directive · ${String(data?.['tool'] ?? 'dispatch')}`;
    case 'delivery': return 'Delivery to talker';
    case 'lifecycle': return String(data?.['event'] ?? 'Lifecycle');
    default: return type;
  }
}

function previewOf(json: string | undefined): { role: string; preview: string } {
  if (!json) return { role: 'unknown', preview: '' };
  try {
    const m = JSON.parse(json) as { role?: string; content?: unknown; toolName?: string; sections?: Record<string, string>; toolsAdded?: unknown[] };
    const role = m.role ?? 'unknown';
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = (m.content as Array<Record<string, unknown>>)
        .map((p) => (p['type'] === 'text' ? String(p['text'] ?? '') : p['type'] === 'toolCall' ? `→ ${String(p['name'])}(${JSON.stringify(p['arguments'] ?? {}).slice(0, 80)})` : p['type'] === 'thinking' ? '[thinking]' : `[${String(p['type'])}]`))
        .join(' ');
    }
    if (role === 'toolResult' && m.toolName) text = `${m.toolName} → ${text}`;
    if (role === 'system' && !text) {
      const sections = m.sections ? Object.keys(m.sections) : [];
      const tools = Array.isArray(m.toolsAdded) ? m.toolsAdded.length : 0;
      text = [sections.length ? `sections: ${sections.join(', ')}` : '', tools ? `${tools} tools declared` : ''].filter(Boolean).join(' · ');
    }
    return { role, preview: text.replace(/\s+/g, ' ').trim().slice(0, 200) };
  } catch {
    return { role: 'unknown', preview: json.slice(0, 200) };
  }
}

function memoryRunItem(run: MemoryRunState, live: boolean): MemoryEventItem {
  const what = run.operation === 'observer' ? 'Observer' : 'Reflector';
  let sentence: string;
  if (run.endedAt === null) sentence = `${what} ${live ? 'running' : 'run with no completion recorded'} (${run.trigger}).`;
  else if (run.outcome === 'ok') {
    sentence = run.operation === 'reflector' && run.tokensBefore !== null && run.tokensAfter !== null
      ? `Reflector compressed observations ${formatTokens(run.tokensBefore)} to ${formatTokens(run.tokensAfter)} in ${formatDuration(run.endedAt - run.startedAt)}.`
      : `${what} ran ${formatDuration(run.endedAt - run.startedAt)} (${run.trigger}${run.inputRange ? `, messages ${run.inputRange[0]}-${run.inputRange[1]}` : ''}).`;
  } else sentence = `${what} ${run.outcome}${run.error ? `: ${run.error}` : ''}.`;
  for (const retry of run.retries ?? []) {
    sentence += ` Retried ${retry.messageCount} messages on attempt ${retry.attempt} after ${retry.reason}.`;
  }
  return {
    id: run.id,
    kind: run.operation,
    loopPath: run.loopPath,
    ts: run.startedAt,
    endTs: run.endedAt,
    outcome: run.outcome,
    trigger: run.trigger,
    callId: run.callId,
    sentence,
    refs: {
      ...(run.outputRef ? { observations: run.outputRef } : {}),
      ...(run.previousRef ? { previous: run.previousRef } : {}),
      ...(run.nextRef ? { next: run.nextRef } : {}),
    },
    numbers: {
      ...(run.retries && { attempts: 1 + run.retries.length }),
      ...(run.inputTokens !== null ? { inputTokens: run.inputTokens } : {}),
      ...(run.tokensBefore !== null ? { tokensBefore: run.tokensBefore } : {}),
      ...(run.tokensAfter !== null ? { tokensAfter: run.tokensAfter } : {}),
      ...(run.generation !== null ? { generation: run.generation } : {}),
    },
  };
}

function memoryMomentItem(moment: MemoryMoment): MemoryEventItem {
  const d = moment.data;
  const n = (key: string) => (typeof d[key] === 'number' ? (d[key] as number) : 0);
  let sentence: string;
  switch (moment.kind) {
    case 'swap':
      sentence = `Swapped ${n('removedCount')} messages out for observations: ${formatTokens(n('tokensBefore'))} to ${formatTokens(n('tokensAfter'))} at ${Math.round(n('utilization') * 100)}% of the window.`;
      break;
    case 'activation':
      sentence = `Activated ${n('chunksActivated')} buffered chunk${n('chunksActivated') === 1 ? '' : 's'}.`;
      break;
    case 'reflection':
      sentence = `Reflection produced generation ${n('generation')}.`;
      break;
    case 'error':
      sentence = `Memory ${String(d['operation'])} failed: ${String(d['message'])}`;
      break;
    case 'recovered':
      sentence = `Memory recovered after ${n('failures')} failures.`;
      break;
    case 'gap':
      sentence = `Memory gap: ${n('droppedMessages')} messages dropped without observation.`;
      break;
    default:
      sentence = `Overflow dropped ${n('droppedMessages')} messages.`;
  }
  const numbers: Record<string, number> = {};
  for (const [key, value] of Object.entries(d)) if (typeof value === 'number') numbers[key] = value;
  return {
    id: moment.id,
    kind: moment.kind,
    loopPath: moment.loopPath,
    ts: moment.ts,
    endTs: null,
    outcome: null,
    trigger: typeof d['trigger'] === 'string' ? d['trigger'] : null,
    callId: null,
    sentence,
    refs: {
      ...(typeof d['previous'] === 'string' ? { previous: d['previous'] } : {}),
      ...(typeof d['next'] === 'string' ? { next: d['next'] } : {}),
    },
    numbers,
  };
}

function exchangeSentence(s: WorkActivity & { calls: number; toolCalls: number; loops: number; durationMs: number | null; costUsd: number; memoryEvents: number }): string {
  const bits = [`${s.calls} call${s.calls === 1 ? '' : 's'} across ${s.loops} loop${s.loops === 1 ? '' : 's'}`];
  if (s.toolCalls) bits.push(`${s.toolCalls} tool call${s.toolCalls === 1 ? '' : 's'}`);
  if (s.memoryEvents) bits.push(`${s.memoryEvents} memory event${s.memoryEvents === 1 ? '' : 's'}`);
  const tail = s.inFlight ? 'still running' : s.completionMissing ? 'no completion recorded' : s.durationMs !== null ? `settled in ${formatDuration(s.durationMs)}` : '';
  return `${bits.join(', ')}${tail ? `, ${tail}` : ''}. ${formatUsd(s.costUsd)}.`;
}
