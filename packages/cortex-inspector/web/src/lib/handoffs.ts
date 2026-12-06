/**
 * An exchange's handoff trail: its duplex log entries in order, each with
 * what caused it and where it led (the run it started and that run's first
 * call, the tool call that issued a directive, the talker call that carried
 * a delivery). Built from the hub's duplex log, which owns the edges.
 */
import type { DuplexLogEntry, EntityRef } from '../../../src/api/types';

export interface TrailLink {
  label: string;
  ref: EntityRef;
}

export interface TrailRow {
  seq: number;
  ts: number;
  type: string;
  loopPath: string;
  text: string | null;
  /** The entry that caused this one, when it's in the same exchange. */
  causedBy: number | null;
  links: TrailLink[];
  /** One line on what happened next. */
  outcome: string | null;
}

export function handoffTrail(entries: readonly DuplexLogEntry[], exchangeId: string): TrailRow[] {
  const mine = entries.filter((e) => e.exchangeId === exchangeId).sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  const seqs = new Set(mine.map((e) => e.seq));
  return mine.map((e) => {
    const links: TrailLink[] = [];
    if (e.issuedBy) links.push({ label: `issued by ${e.issuedBy.toolName}`, ref: { type: 'tool', id: e.issuedBy.toolCallId } });
    for (const run of e.started) {
      if (run.firstCallId) links.push({ label: `started ${run.loopPath} · ${run.firstCallId}`, ref: { type: 'call', id: run.firstCallId } });
    }
    if (e.delivered?.inCallId) links.push({ label: `carried in ${e.delivered.inCallId}`, ref: { type: 'call', id: e.delivered.inCallId } });
    return {
      seq: e.seq,
      ts: e.ts,
      type: e.type,
      loopPath: e.loopPath,
      text: e.text,
      causedBy: e.causedBy !== null && seqs.has(e.causedBy) ? e.causedBy : null,
      links,
      outcome: outcomeOf(e),
    };
  });
}

function outcomeOf(e: DuplexLogEntry): string | null {
  if (e.delivered) {
    const held = e.delivered.heldMs !== null && e.delivered.heldMs > 0 ? `, held ${Math.round(e.delivered.heldMs)} ms` : '';
    return `delivered${e.delivered.via ? ` via ${e.delivered.via}` : ''}${held}`;
  }
  if (e.type === 'delivery') return 'not delivered yet';
  if (e.started.length > 0) return `woke ${e.started.map((r) => r.loopPath).join(', ')}`;
  return null;
}

export interface ToolGroup {
  key: string;
  name: string;
  /** "failed" or "blocked" for a group of refused or erroring calls; null when they ran fine. */
  failed: 'failed' | 'blocked' | null;
  tools: Array<{ toolCallId: string; callId: string | null }>;
}

/** Fold a run's tool calls by name and outcome, in order of first use, so repeats read as one counted chip. */
export function foldTools(tools: ReadonlyArray<{ toolCallId: string; callId: string | null; name: string; isError: boolean; blocked: boolean }>): ToolGroup[] {
  const groups = new Map<string, ToolGroup>();
  for (const t of tools) {
    const failed = t.blocked ? 'blocked' : t.isError ? 'failed' : null;
    const key = `${t.name}|${failed ?? ''}`;
    const group = groups.get(key) ?? { key, name: t.name, failed, tools: [] };
    group.tools.push({ toolCallId: t.toolCallId, callId: t.callId });
    groups.set(key, group);
  }
  return [...groups.values()];
}
