/**
 * The Cache view (docs/inspector/product-design.md, "Cache"): the verdict and
 * token split of every call, breaks grouped by cause with the tokens each
 * cause cost, money by loop and purpose, and the two hints that explain a
 * cache that never works (a model that never reports caching, an idle gap
 * past retention).
 */

import type { CacheReport, CostBreakdown } from '../api/types.js';
import type { CallState } from '../model/state.js';

/** Cause strings name message indices; group without them. */
export function normalizeCause(cause: string): string {
  return cause.replace(/ at message \d+/g, '');
}

export function cacheReport(calls: readonly CallState[], byPurpose: CostBreakdown['byPurpose']): CacheReport {
  const rows: CacheReport['calls'] = [];
  const causes = new Map<string, { cause: string; breaks: number; lostTokens: number; callIds: string[] }>();
  const loops = new Map<string, { loopPath: string; calls: number; costUsd: number; read: number; input: number }>();
  const models = new Map<string, { calls: number; cached: boolean }>();
  let expired = 0;
  let maxIdleMs = 0;
  let retentionMs: number | null = null;

  for (const call of [...calls].sort((a, b) => a.startedAt - b.startedAt)) {
    const u = call.usage;
    const cache = call.cache;
    const broke = cache?.verdict === 'break' || cache?.verdict === 'miss';
    const cause = cache?.expired ? 'The cache expired while idle' : broke && cache?.divergence ? normalizeCause(cache.divergence.cause) : null;
    rows.push({
      callId: call.callId,
      loopPath: call.loopPath,
      purpose: call.purpose,
      modelId: call.modelId,
      startedAt: call.startedAt,
      verdict: cache?.verdict ?? 'none',
      read: cache?.read ?? u?.cacheRead ?? 0,
      written: cache?.written ?? u?.cacheWrite ?? 0,
      uncached: cache?.uncached ?? u?.input ?? 0,
      lostTokens: cache?.lostTokens ?? 0,
      cause,
      costUsd: u?.costUsd ?? 0,
    });
    if (cause && (broke || cache?.expired)) {
      const group = causes.get(cause) ?? { cause, breaks: 0, lostTokens: 0, callIds: [] };
      group.breaks++;
      group.lostTokens += cache?.lostTokens ?? 0;
      group.callIds.push(call.callId);
      causes.set(cause, group);
    }
    if (cache?.expired) {
      expired++;
      maxIdleMs = Math.max(maxIdleMs, cache.expired.idleMs);
      retentionMs = cache.expired.retentionMs;
    }
    const loopPath = call.loopPath ?? '(none)';
    const loop = loops.get(loopPath) ?? { loopPath, calls: 0, costUsd: 0, read: 0, input: 0 };
    loop.calls++;
    loop.costUsd += u?.costUsd ?? 0;
    loop.read += u?.cacheRead ?? 0;
    loop.input += (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
    loops.set(loopPath, loop);
    if (u) {
      const model = models.get(call.modelId) ?? { calls: 0, cached: false };
      model.calls++;
      if (u.cacheRead > 0 || u.cacheWrite > 0) model.cached = true;
      models.set(call.modelId, model);
    }
  }

  return {
    calls: rows,
    causes: [...causes.values()].sort((a, b) => b.lostTokens - a.lostTokens || b.breaks - a.breaks),
    byLoop: [...loops.values()].sort((a, b) => b.costUsd - a.costUsd),
    byPurpose,
    uncachedModels: [...models].filter(([, m]) => !m.cached && m.calls >= 2).map(([modelId, m]) => ({ modelId, calls: m.calls })),
    expired: { count: expired, maxIdleMs, retentionMs },
  };
}
