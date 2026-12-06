/**
 * What the Timeline draws, independent of how: lanes of items on a shared
 * time axis, and edges between lanes. Built from the API's lists so the
 * canvas only lays out and paints.
 */
import type { CallListItem, DuplexLogEntry, LoopSummary, MemoryEventItem, ToolCallItem } from '../../../../src/api/types';

export interface CallBar {
  kind: 'call';
  id: string;
  start: number;
  end: number;
  /** Share of the input read from cache, 0..1; null when unknown. */
  cacheShare: number | null;
  verdict: CallListItem['verdict'];
  error: boolean;
  inFlight: boolean;
  label: string;
  detail: string;
}

/** Started with no end recorded: still running, or cut off. Drawn to `now`, faded. */
export interface Unfinished {
  unfinished?: boolean;
}

export interface ToolBar extends Unfinished {
  kind: 'tool';
  id: string;
  start: number;
  end: number;
  /** Time spent waiting for a permission ruling, drawn hatched at the start. */
  waitMs: number;
  refused: boolean;
  label: string;
  detail: string;
}

export interface MemoryMark extends Unfinished {
  kind: 'memory';
  id: string;
  start: number;
  /** Null for instant events (swaps, activations), drawn as diamonds. */
  end: number | null;
  failed: boolean;
  label: string;
  detail: string;
}

export interface Lane {
  key: string;
  label: string;
  depth: number;
  calls: CallBar[];
  tools: ToolBar[];
  memory: MemoryMark[];
  /** The side-calls lane draws calls only, thinner. */
  side?: boolean;
}

export interface Edge {
  kind: 'directive' | 'delivery';
  from: { lane: string; ts: number; row: 'call' | 'tool' };
  to: { lane: string; ts: number };
  label: string;
}

const SIDE_PURPOSES_EXCLUDED = new Set(['turn', 'observer', 'reflector']);

export function buildLanes(input: {
  loops: readonly LoopSummary[];
  calls: readonly CallListItem[];
  tools: readonly ToolCallItem[];
  memory: readonly MemoryEventItem[];
  loopFilter: string | null;
  /** Where unfinished work is drawn to: the clock for a live session, its last recorded activity otherwise. */
  now: number;
}): Lane[] {
  const now = input.now;
  const callBar = (c: CallListItem): CallBar => {
    const u = c.usage;
    const total = u ? u.input + u.cacheRead + u.cacheWrite : 0;
    return {
      kind: 'call',
      id: c.callId,
      start: c.startedAt,
      end: c.durationMs !== null ? c.startedAt + c.durationMs : c.inFlight ? Math.max(now, c.startedAt) : c.startedAt,
      cacheShare: u && total > 0 ? u.cacheRead / total : null,
      verdict: c.verdict,
      error: c.error !== null,
      inFlight: c.inFlight,
      label: `${c.callId} · ${c.purpose}${c.loopPath ? ` · ${c.loopPath}` : ''}`,
      detail: c.sentence,
    };
  };
  const toolBar = (t: ToolCallItem): ToolBar => ({
    kind: 'tool',
    id: t.toolCallId,
    start: t.startedAt,
    end: t.durationMs !== null ? t.startedAt + t.durationMs : t.inFlight ? Math.max(now, t.startedAt) : t.startedAt,
    unfinished: t.durationMs === null,
    waitMs: t.permission?.waitMs ?? 0,
    refused: t.permission?.decision === 'deny' || t.safety?.decision === 'block',
    label: t.toolName,
    detail: t.summary,
  });
  const memoryMark = (e: MemoryEventItem): MemoryMark => ({
    kind: 'memory',
    id: e.id,
    start: e.ts,
    end: e.endTs ?? (e.kind === 'observer' || e.kind === 'reflector' ? Math.max(now, e.ts) : null),
    unfinished: e.endTs === null && (e.kind === 'observer' || e.kind === 'reflector'),
    failed: e.kind === 'error' || e.outcome === 'error',
    label: e.kind,
    detail: e.sentence,
  });

  const loops = input.loops.filter((l) => input.loopFilter === null || l.loopPath === input.loopFilter);
  const lanes: Lane[] = loops.map((l) => ({
    key: l.loopPath,
    label: l.label,
    depth: l.depth,
    calls: input.calls.filter((c) => c.loopPath === l.loopPath && c.purpose === 'turn').map(callBar),
    tools: input.tools.filter((t) => t.loopPath === l.loopPath).map(toolBar),
    memory: input.memory.filter((e) => e.loopPath === l.loopPath).map(memoryMark),
  }));
  const side = input.calls.filter((c) => !SIDE_PURPOSES_EXCLUDED.has(c.purpose) && (input.loopFilter === null || c.loopPath === input.loopFilter));
  if (side.length > 0) lanes.push({ key: '__side', label: 'side calls', depth: 0, calls: side.map(callBar), tools: [], memory: [], side: true });
  return lanes.filter((l) => l.calls.length + l.tools.length + l.memory.length > 0);
}

/** The last moment anything finished or started: where an ended session's unfinished work stops. */
export function lastActivity(calls: readonly CallListItem[], tools: readonly ToolCallItem[], memory: readonly MemoryEventItem[]): number {
  let last = 0;
  for (const c of calls) last = Math.max(last, c.startedAt + (c.durationMs ?? 0));
  for (const t of tools) last = Math.max(last, t.startedAt + (t.durationMs ?? 0));
  for (const e of memory) last = Math.max(last, e.endTs ?? e.ts);
  return last;
}

/** Directive and delivery handoffs between the talker and the reasoner, from the duplex log's edges. */
export function buildEdges(log: readonly DuplexLogEntry[], calls: readonly CallListItem[], tools: readonly ToolCallItem[]): Edge[] {
  const callById = new Map(calls.map((c) => [c.callId, c]));
  const toolById = new Map(tools.map((t) => [t.toolCallId, t]));
  const edges: Edge[] = [];
  for (const e of log) {
    if (e.type === 'directive') {
      const target = e.started[0]?.firstCallId ? callById.get(e.started[0].firstCallId) : undefined;
      if (!target?.loopPath) continue;
      const tool = e.issuedBy ? toolById.get(e.issuedBy.toolCallId) : undefined;
      edges.push({
        kind: 'directive',
        from: tool?.loopPath ? { lane: tool.loopPath, ts: tool.startedAt, row: 'tool' } : { lane: e.loopPath, ts: e.ts, row: 'call' },
        to: { lane: target.loopPath, ts: target.startedAt },
        label: `directive #${e.seq}`,
      });
    }
    if (e.type === 'delivery' && e.delivered?.inCallId) {
      const target = callById.get(e.delivered.inCallId);
      if (!target?.loopPath) continue;
      edges.push({ kind: 'delivery', from: { lane: e.loopPath, ts: e.ts, row: 'call' }, to: { lane: target.loopPath, ts: target.startedAt }, label: `delivery #${e.seq}${e.delivered.via ? ` · ${e.delivered.via}` : ''}` });
    }
  }
  return edges;
}
