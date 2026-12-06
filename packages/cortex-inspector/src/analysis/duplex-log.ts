/**
 * The duplex session log with its handoff edges (docs/inspector/architecture.md,
 * "Handoff edges"). Each entry links to what caused it and what it caused,
 * the run it was written in, the runs it started (a run's cause tags name the
 * entry that started it) with each run's first model call, and:
 *
 * - for a delivery, when the scheduler landed it and the first talker call
 *   after that, which is where the talker first saw it;
 * - for a directive, the talker tool call that issued it, matched by tool
 *   name and time (the log does not carry the tool call id).
 *
 * Seqs count per agent, so every edge stays within the entry's agent.
 */

import type { DuplexLogEntry } from '../api/types.js';
import { logKey } from '../model/session-model.js';
import type { CallState, DeliveryDecision, LogEntryState, RunState, ToolState } from '../model/state.js';

export interface DuplexLogInput {
  log: readonly LogEntryState[];
  runs: readonly RunState[];
  calls: ReadonlyMap<string, CallState>;
  tools: ReadonlyMap<string, ToolState>;
  deliveries: readonly DeliveryDecision[];
  exchangeOfEntry: (entry: LogEntryState) => string | null;
}

export function duplexLog(input: DuplexLogInput): DuplexLogEntry[] {
  const entries = [...input.log].sort((a, b) => a.recordTs - b.recordTs || a.seq - b.seq);
  const runs = [...input.runs].sort((a, b) => a.startedAt - b.startedAt);
  const push = <V>(map: Map<string, V[]>, key: string, value: V) => {
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  };
  const causes = new Map<string, number[]>();
  for (const e of entries) if (e.causedBy !== undefined) push(causes, logKey(e.agentId, e.causedBy), e.seq);
  const startedBy = new Map<string, RunState[]>();
  for (const run of runs) for (const tag of run.causeTags) push(startedBy, logKey(run.agentId, tag.seq), run);
  const firstCall = (run: RunState) => run.callIds[0] ?? null;
  const talkerTurns = [...input.calls.values()].filter((c) => c.loopPath === 'talker' && c.purpose === 'turn').sort((a, b) => a.startedAt - b.startedAt);
  const tools = [...input.tools.values()].sort((a, b) => a.startedAt - b.startedAt);
  const deliveries = input.deliveries.filter((d) => d.decision === 'delivered');
  const usedDeliveries = new Set<DeliveryDecision>();

  return entries.map((e) => {
    const key = logKey(e.agentId, e.seq);
    const writtenIn = runs.find((r) => r.agentId === e.agentId && r.loopPath === e.loopPath && r.startedAt <= e.timestamp && (r.endedAt === null || r.endedAt >= e.timestamp)) ?? null;
    let delivered: DuplexLogEntry['delivered'] = null;
    if (e.type === 'delivery') {
      const decision = deliveries.find((d) => d.agentId === e.agentId && d.ts >= e.recordTs && !usedDeliveries.has(d));
      if (decision) {
        usedDeliveries.add(decision);
        const call = talkerTurns.find((c) => c.agentId === e.agentId && c.startedAt >= decision.ts);
        delivered = { ts: decision.ts, via: decision.via, heldMs: decision.heldMs, inCallId: call?.callId ?? null };
      }
    }
    let issuedBy: DuplexLogEntry['issuedBy'] = null;
    const toolName = typeof e.data?.['tool'] === 'string' ? (e.data['tool'] as string) : null;
    if (e.type === 'directive' && toolName) {
      const match = [...tools].reverse().find((t) => t.agentId === e.agentId && t.loopPath === e.loopPath && t.toolName === toolName && t.startedAt <= e.timestamp);
      if (match) issuedBy = { toolCallId: match.toolCallId, toolName: match.toolName };
    }
    return {
      seq: e.seq,
      agentId: e.agentId,
      ts: e.timestamp,
      type: e.type,
      loopPath: e.loopPath,
      text: e.content ?? null,
      textRef: e.contentRef ?? null,
      data: e.data ?? null,
      exchangeId: input.exchangeOfEntry(e),
      causedBy: e.causedBy ?? null,
      causes: causes.get(key) ?? [],
      writtenIn: writtenIn ? { loopPath: writtenIn.loopPath, runId: writtenIn.runId } : null,
      started: (startedBy.get(key) ?? []).map((r) => ({ loopPath: r.loopPath, runId: r.runId, firstCallId: firstCall(r) })),
      delivered,
      issuedBy,
    };
  });
}

/**
 * An entry and everything downstream of it through `causes`. With several
 * agents, `agentId` picks whose entry `root` is (default: the first agent
 * that has one).
 */
export function causalTree(entries: readonly DuplexLogEntry[], root: number, agentId?: string | null): DuplexLogEntry[] {
  const start = entries.find((e) => e.seq === root && (agentId === undefined || e.agentId === agentId));
  if (!start) return [];
  const mine = entries.filter((e) => e.agentId === start.agentId);
  const bySeq = new Map(mine.map((e) => [e.seq, e]));
  const keep = new Set<number>();
  const visit = (seq: number) => {
    if (keep.has(seq) || !bySeq.has(seq)) return;
    keep.add(seq);
    for (const child of bySeq.get(seq)!.causes) visit(child);
  };
  visit(root);
  return mine.filter((e) => keep.has(e.seq));
}
