/**
 * Session spend: what the recorded calls cost, split by purpose, and the
 * lifetime total once Cortex's own usage accounting (the `usage` snapshot
 * sent at attach) covers the calls made before the hub was listening.
 *
 * Recorded cost comes from pi's per-call `usage.cost.total`. A model pi has
 * no prices for reports zero; those calls are counted as unpriced rather
 * than silently treated as free.
 */

import type { CallPurpose, UsageSnapshot } from '@animus-labs/cortex/inspector';
import type { CostBreakdown } from '../api/types.js';

export interface CostCall {
  agentId: string | null;
  purpose: CallPurpose;
  startedAt: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd?: number } | null;
}

export interface UsageBaseline {
  agentId: string;
  /** When Cortex read its accounting; calls recorded from here on are added to it. */
  ts: number;
  usage: UsageSnapshot;
}

export function costBreakdown(calls: Iterable<CostCall>, baselines: readonly UsageBaseline[]): CostBreakdown {
  const byPurpose = new Map<string, { calls: number; costUsd: number }>();
  let recorded = 0;
  let unpriced = 0;
  let afterBaselines = 0;
  const baselineAt = new Map(baselines.map((b) => [b.agentId, b.ts]));
  for (const call of calls) {
    const cost = call.usage?.costUsd ?? 0;
    const bucket = byPurpose.get(call.purpose) ?? { calls: 0, costUsd: 0 };
    bucket.calls++;
    bucket.costUsd += cost;
    byPurpose.set(call.purpose, bucket);
    recorded += cost;
    const tokens = call.usage ? call.usage.input + call.usage.output + call.usage.cacheRead + call.usage.cacheWrite : 0;
    if (tokens > 0 && !call.usage?.costUsd) unpriced++;
    const since = call.agentId === null ? undefined : baselineAt.get(call.agentId);
    if (since === undefined || call.startedAt >= since) afterBaselines += cost;
  }
  const lifetime = baselines.length
    ? (() => {
        const fromCortex = baselines.reduce((n, b) => n + b.usage.totalCostUsd, 0);
        const costUsd = fromCortex + afterBaselines;
        return { costUsd, beforeAttachUsd: Math.max(0, costUsd - recorded) };
      })()
    : null;
  return {
    recordedUsd: recorded,
    byPurpose: [...byPurpose.entries()].map(([purpose, b]) => ({ purpose, ...b })).sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls),
    unpricedCalls: unpriced,
    lifetime,
  };
}

/**
 * One baseline per agent: its agent-level snapshot when it sent one (a
 * CortexAgent counts both loops and quick lookups once), else the sum of its
 * top-level loops (a standalone AgentLoop). Child loops are skipped: their
 * spend is forwarded into their parent's accounting.
 */
export function usageBaselines(
  snapshots: Iterable<{ agentId: string | null; loopPath: string | null; domain: string; ts: number; data: unknown }>,
  parentOf: (loopPath: string) => string | undefined,
): UsageBaseline[] {
  const agentLevel = new Map<string, UsageBaseline>();
  const loopLevel = new Map<string, UsageBaseline>();
  for (const s of snapshots) {
    if (s.domain !== 'usage' || !s.agentId || !isUsage(s.data)) continue;
    if (s.loopPath === null) {
      agentLevel.set(s.agentId, { agentId: s.agentId, ts: s.ts, usage: s.data });
    } else if (!parentOf(s.loopPath)) {
      const prev = loopLevel.get(s.agentId);
      loopLevel.set(s.agentId, prev ? { agentId: s.agentId, ts: Math.min(prev.ts, s.ts), usage: addUsage(prev.usage, s.data) } : { agentId: s.agentId, ts: s.ts, usage: s.data });
    }
  }
  for (const [agentId, baseline] of loopLevel) if (!agentLevel.has(agentId)) agentLevel.set(agentId, baseline);
  return [...agentLevel.values()];
}

function isUsage(data: unknown): data is UsageSnapshot {
  return !!data && typeof (data as UsageSnapshot).totalCostUsd === 'number';
}

function addUsage(a: UsageSnapshot, b: UsageSnapshot): UsageSnapshot {
  return {
    totalCostUsd: a.totalCostUsd + b.totalCostUsd,
    turns: a.turns + b.turns,
    tokens: {
      input: a.tokens.input + b.tokens.input,
      output: a.tokens.output + b.tokens.output,
      cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
      cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
    },
    byCategory: { ...a.byCategory, ...b.byCategory },
  };
}
