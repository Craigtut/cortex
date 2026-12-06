/**
 * A loop's reported state, shaped from the hub's state snapshots: budget,
 * context slots and tools, skills, MCP servers, sub-agents and delivery
 * queues for the loop, plus its agent's resolution notes. Snapshots are
 * read at attach or on request, so every section carries its time.
 *
 * Snapshot data arrives untyped from older and newer probes alike; each
 * reader keeps only fields of the expected type and drops the rest.
 */
import type { StateSnapshot } from '../../../src/api/types';

export interface LoopState {
  /** The oldest snapshot shown: everything here is at least this fresh. */
  asOf: number | null;
  budget: { turns: number; costUsd: number; maxTurns: number | null; maxCostUsd: number | null; breached: boolean } | null;
  /** `toolNames` and `messages` are null when the probe didn't report them (older probes), not zero. */
  context: { slots: Array<{ name: string; content: string }>; ephemeral: string | null; toolNames: string[] | null; messages: number | null; tokens: number | null; thinkingLevel: string | null } | null;
  skills: Array<{ name: string; description: string; source: string | null; modelInvocable: boolean }> | null;
  mcp: Array<{ serverName: string; connected: boolean; reconnectAttempts: number; tools: string[] }> | null;
  subagents: {
    active: Array<{ taskId: string; loopPath: string; status: string; background: boolean; turnsUsed: number | null; costUsd: number | null; lastToolName: string | null; instructions: string | null }>;
    recent: Array<{ taskId: string; loopPath: string; status: string; endedAt: number | null; error: string | null }>;
  } | null;
  queues: {
    parked: number;
    silent: number;
    piNext: number | null;
    background: Array<{ kind: string; taskId: string }>;
    deadLetters: Array<{ kind: string; taskId: string; attempts: number; lastError: string; at: number | null }>;
  } | null;
  resolution: Array<{ code: string; severity: string; summary: string; remedy: string }> | null;
}

export function loopState(snapshots: readonly StateSnapshot[], loopPath: string, agentId: string | null): LoopState {
  const mine = (domain: string) => snapshots.find((s) => s.domain === domain && s.loopPath === loopPath && (agentId === null || s.agentId === agentId));
  const agents = (domain: string) => snapshots.find((s) => s.domain === domain && s.loopPath === null && (agentId === null || s.agentId === agentId));
  const used: StateSnapshot[] = [];
  const take = <T>(snap: StateSnapshot | undefined, read: (data: Rec) => T): T | null => {
    if (!snap || !isRec(snap.data)) return null;
    used.push(snap);
    return read(snap.data);
  };

  const state: LoopState = {
    asOf: null,
    budget: take(mine('budget'), (d) => ({ turns: num(d['turns']) ?? 0, costUsd: num(d['costUsd']) ?? 0, maxTurns: num(d['maxTurns']), maxCostUsd: num(d['maxCostUsd']), breached: d['breached'] === true })),
    context: take(mine('context'), (d) => ({
      slots: recs(d['slots']).map((s) => ({ name: str(s['name']) ?? '?', content: str(s['content']) ?? '' })),
      ephemeral: str(d['ephemeral']),
      toolNames: Array.isArray(d['toolNames']) ? d['toolNames'].filter((t): t is string => typeof t === 'string') : null,
      messages: Array.isArray(d['messages']) ? d['messages'].length : null,
      tokens: num(d['currentContextTokens']),
      thinkingLevel: str(d['thinkingLevel']),
    })),
    skills: take(mine('skills'), (d) => recs(d['available']).map((s) => ({ name: str(s['name']) ?? '?', description: str(s['description']) ?? '', source: str(s['source']), modelInvocable: s['modelInvocable'] !== false }))),
    mcp: take(mine('mcp'), (d) =>
      recs(d['servers']).map((s) => ({ serverName: str(s['serverName']) ?? '?', connected: s['connected'] === true, reconnectAttempts: num(s['reconnectAttempts']) ?? 0, tools: arr(s['tools']).filter((t): t is string => typeof t === 'string') })),
    ),
    subagents: take(mine('subagents'), (d) => ({
      active: recs(d['active']).map((a) => ({
        taskId: str(a['taskId']) ?? '?',
        loopPath: str(a['loopPath']) ?? '',
        status: str(a['status']) ?? '?',
        background: a['background'] === true,
        turnsUsed: num(a['turnsUsed']),
        costUsd: num(a['costUsd']),
        lastToolName: str(a['lastToolName']),
        instructions: str(a['instructions']),
      })),
      recent: recs(d['recent']).map((r) => ({ taskId: str(r['taskId']) ?? '?', loopPath: str(r['loopPath']) ?? '', status: str(r['status']) ?? '?', endedAt: num(r['endedAt']), error: str(r['error']) })),
    })),
    queues: take(mine('queues'), (d) => ({
      parked: arr(d['parked']).length,
      silent: arr(d['silent']).length,
      piNext: Array.isArray(d['piNext']) ? d['piNext'].length : null,
      background: recs(d['background']).map((b) => ({ kind: str(b['kind']) ?? '?', taskId: str(b['taskId']) ?? '?' })),
      deadLetters: recs(d['deadLetters']).map((x) => ({ kind: str(x['kind']) ?? '?', taskId: str(x['taskId']) ?? '?', attempts: num(x['attempts']) ?? 0, lastError: str(x['lastError']) ?? '', at: num(x['deadLetteredAt']) })),
    })),
    resolution: take(agents('resolution'), (d) =>
      recs(d['notes']).map((n) => ({ code: str(n['code']) ?? '?', severity: str(n['severity']) ?? 'info', summary: str(n['summary']) ?? '', remedy: str(n['remedy']) ?? '' })),
    ),
  };
  state.asOf = used.length > 0 ? Math.min(...used.map((s) => s.ts)) : null;
  return state;
}

/** Whether a queue holds anything a reader should look at. */
export function queuesNeedAttention(q: NonNullable<LoopState['queues']>): boolean {
  return q.deadLetters.length > 0 || q.parked > 0 || q.background.length > 0;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const recs = (v: unknown): Rec[] => arr(v).filter(isRec);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
