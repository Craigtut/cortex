/**
 * Exchanges: one user message and everything it caused, until work settles.
 *
 * Built from the duplex session log's causation (an entry's `causedBy` points
 * at the entry that caused it) and from run cause tags (a run names the log
 * entry that started it). Two links the log does not carry are inferred:
 *
 * - A talker run with no cause tag was woken by a delivery, so it belongs to
 *   the exchange of the latest delivery before it.
 * - An entry with no `causedBy` (a reply spoken in such a run) belongs to the
 *   run it was spoken in.
 *
 * Without a session log (a bare AgentLoop) each top-level run is its own
 * exchange. Calls, tool calls and memory runs join the exchange of their run.
 */

import type { LogEntryState, RunState } from '../model/state.js';

export interface ExchangeGroup {
  id: string;
  /** The utterance (or first run) that opened it. */
  openedBy: { kind: 'utterance'; entry: LogEntryState } | { kind: 'run'; run: RunState };
  entries: LogEntryState[];
  runs: RunState[];
}

export interface ExchangeIndex {
  groups: ExchangeGroup[];
  byRun: Map<string, string>;
  byEntry: Map<number, string>;
}

export function groupExchanges(log: readonly LogEntryState[], runs: readonly RunState[]): ExchangeIndex {
  const groups: ExchangeGroup[] = [];
  const byId = new Map<string, ExchangeGroup>();
  const byEntry = new Map<number, string>();
  const byRun = new Map<string, string>();
  const open = (group: ExchangeGroup) => {
    groups.push(group);
    byId.set(group.id, group);
  };

  const entries = [...log].sort((a, b) => a.seq - b.seq);
  const sortedRuns = [...runs].sort((a, b) => a.startedAt - b.startedAt);

  // Pass 1: utterances open exchanges; caused entries follow their cause.
  for (const entry of entries) {
    if (entry.type === 'utterance') {
      const id = `x${entry.seq}`;
      open({ id, openedBy: { kind: 'utterance', entry }, entries: [entry], runs: [] });
      byEntry.set(entry.seq, id);
      continue;
    }
    if (entry.causedBy !== undefined) {
      const id = byEntry.get(entry.causedBy);
      if (id) {
        byEntry.set(entry.seq, id);
        byId.get(id)!.entries.push(entry);
      }
    }
  }

  // Pass 2: runs. Cause tags first, then the delivery rule, then the clock.
  const deliveries = entries.filter((e) => e.type === 'delivery' && byEntry.has(e.seq));
  for (const run of sortedRuns) {
    let id: string | undefined;
    for (const tag of run.causeTags) {
      id = byEntry.get(tag.seq);
      if (id) break;
    }
    if (!id && run.loopPath.includes('/')) {
      // A sub-agent: the exchange of the lifecycle entry that spawned it, else its parent's run.
      const taskId = run.loopPath.slice(run.loopPath.lastIndexOf('/') + 1);
      const spawn = entries.find((e) => e.type === 'lifecycle' && (e.data as { taskId?: unknown } | undefined)?.taskId === taskId);
      id = spawn ? byEntry.get(spawn.seq) : undefined;
      if (!id) id = exchangeAtTime(sortedRuns, byRun, run.loopPath.slice(0, run.loopPath.lastIndexOf('/')), run.startedAt);
    }
    if (!id && run.causeTags.length === 0) {
      const delivery = latestBefore(deliveries, run.startedAt);
      if (delivery) id = byEntry.get(delivery.seq);
    }
    if (!id) id = groups.length > 0 ? latestGroupBefore(groups, run.startedAt)?.id : undefined;
    if (!id) {
      id = `x-run-${run.key}`;
      open({ id, openedBy: { kind: 'run', run }, entries: [], runs: [] });
    }
    byRun.set(run.key, id);
    byId.get(id)!.runs.push(run);
  }

  // Pass 3: uncaused entries join the run they were spoken in, else the latest exchange.
  for (const entry of entries) {
    if (byEntry.has(entry.seq)) continue;
    const ts = entry.timestamp;
    const run = sortedRuns.find((r) => r.loopPath === entry.loopPath && r.startedAt <= ts && (r.endedAt === null || r.endedAt >= ts));
    const id = (run && byRun.get(run.key)) ?? latestGroupBefore(groups, ts)?.id;
    if (!id) continue;
    byEntry.set(entry.seq, id);
    byId.get(id)!.entries.push(entry);
  }

  for (const group of groups) {
    group.entries.sort((a, b) => a.seq - b.seq);
    group.runs.sort((a, b) => a.startedAt - b.startedAt);
  }
  groups.sort((a, b) => startOf(a) - startOf(b));
  return { groups, byRun, byEntry };
}

/** When an exchange began: its utterance, or the run that opened it. */
export function exchangeStart(group: ExchangeGroup): number {
  return startOf(group);
}

function startOf(group: ExchangeGroup): number {
  return group.openedBy.kind === 'utterance' ? group.openedBy.entry.timestamp : group.openedBy.run.startedAt;
}

function latestBefore(entries: readonly LogEntryState[], ts: number): LogEntryState | undefined {
  let found: LogEntryState | undefined;
  for (const entry of entries) {
    if (entry.timestamp <= ts) found = entry;
    else break;
  }
  return found;
}

function latestGroupBefore(groups: readonly ExchangeGroup[], ts: number): ExchangeGroup | undefined {
  let found: ExchangeGroup | undefined;
  for (const group of groups) {
    if (startOf(group) <= ts) found = group;
  }
  return found;
}

function exchangeAtTime(runs: readonly RunState[], byRun: ReadonlyMap<string, string>, loopPath: string, ts: number): string | undefined {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    if (run.loopPath === loopPath && run.startedAt <= ts) return byRun.get(run.key);
  }
  return undefined;
}
