/**
 * Pure mappings from Cortex's own surfaces to session stream fields: loop
 * identity, capped tool text, reasoning text, and usage spans.
 */

import type { MemoryErrorInfo, MemoryGapInfo } from '../compaction/observational/types.js';
import type { CortexEvent } from '../event-bridge.js';
import type { CortexAgentUsageBreakdown } from '../facade/persisted-state.js';
import { diffSessionUsage, zeroSessionUsage } from '../session-usage.js';
import type { SessionUsage, ToolContentDetails } from '../types.js';
import type {
  ReasoningEvent,
  SettledUsage,
  StreamMemoryErrorInfo,
  StreamMemoryGapInfo,
  UsageTotals,
  UtilityTotals,
} from './events.js';

/** A memory failure as plain data: an Error serializes to `{}`. */
export function memoryErrorInfo(info: MemoryErrorInfo): StreamMemoryErrorInfo {
  const { error, ...rest } = info;
  return { ...rest, error: { name: error.name, message: error.message } };
}

/** A memory gap as plain data, its Dates as epoch ms. */
export function memoryGapInfo(info: MemoryGapInfo): StreamMemoryGapInfo {
  return { ...info, from: info.from?.getTime() ?? null, to: info.to?.getTime() ?? null };
}

/**
 * The loop an event came from. A duplex facade's merged bridge labels every
 * event itself (sub-agents as `reasoner/<taskId>`). A passthrough facade
 * hands back the reasoner's own bridge, whose events carry no label, so the
 * work loop's path stands in, with a child's task id appended the way the
 * merged bridge would append it.
 */
export function eventLoopPath(event: CortexEvent, workLoopPath: string): string {
  if (event.loopPath !== undefined) return event.loopPath;
  return event.childTaskId ? `${workLoopPath}/${event.childTaskId}` : workLoopPath;
}

/** Text capped at `max` characters, with the original length. */
export function capText(text: string, max: number): { text: string; chars: number } {
  if (text.length <= max) return { text, chars: text.length };
  return { text: `${text.slice(0, max)}\n[truncated: ${text.length - max} more characters]`, chars: text.length };
}

/** Tool arguments with every string value (at any depth) capped. */
export function capArgs(args: Record<string, unknown>, max: number): Record<string, unknown> {
  return capValue(args, max, 0) as Record<string, unknown>;
}

function capValue(value: unknown, max: number, depth: number): unknown {
  if (typeof value === 'string') return capText(value, max).text;
  // Deep structures are rare in tool arguments; past a few levels the
  // value is passed through rather than walked without bound.
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => capValue(item, max, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = capValue(inner, max, depth + 1);
  }
  return out;
}

/** The text parts of a tool result, joined. Images and other parts are skipped. */
export function toolResultText(result: ToolContentDetails<unknown> | undefined): string {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .filter((part): part is { type: 'text'; text: string } =>
      part.type === 'text' && typeof (part as { text?: unknown }).text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * Internal text a completed turn produced: its working-tag content and the
 * provider's thinking blocks.
 */
export function turnReasoning(event: CortexEvent): Array<Pick<ReasoningEvent, 'source' | 'text'>> {
  const out: Array<Pick<ReasoningEvent, 'source' | 'text'>> = [];
  const working = event.textOutput?.working;
  if (working && working.trim().length > 0) out.push({ source: 'working', text: working });
  const message = (event.payload as { message?: { content?: unknown } } | undefined)?.message;
  if (Array.isArray(message?.content)) {
    const thinking = (message.content as Array<Record<string, unknown>>)
      .filter((part) => part['type'] === 'thinking' && typeof part['thinking'] === 'string')
      .map((part) => part['thinking'] as string)
      .join('\n')
      .trim();
    if (thinking.length > 0) out.push({ source: 'thinking', text: thinking });
  }
  return out;
}

/** What a span's usage diff is taken against. */
export interface UsageSnapshot {
  breakdown: CortexAgentUsageBreakdown;
}

/** Usage spent between two snapshots, by loop and by utility category. */
export function usageBetween(start: UsageSnapshot, end: UsageSnapshot): SettledUsage {
  const total = diffSessionUsage(end.breakdown.total, start.breakdown.total);
  const perLoop: Record<string, UsageTotals> = {};
  const loops = new Set([
    ...Object.keys(start.breakdown.perLoop),
    ...Object.keys(end.breakdown.perLoop),
  ]);
  for (const key of loops) {
    const after = loopUsage(end.breakdown, key);
    if (!after) continue;
    const delta = diffSessionUsage(after, loopUsage(start.breakdown, key) ?? zeroSessionUsage());
    perLoop[key] = totals(delta);
  }
  const utility: Record<string, UtilityTotals> = {};
  for (const [category, bucket] of Object.entries(total.utility ?? {})) {
    if (bucket.calls === 0 && bucket.cost === 0) continue;
    utility[category] = { calls: bucket.calls, costUsd: bucket.cost, tokens: { ...bucket.tokens } };
  }
  return { total: totals(total), perLoop, utility };
}

function loopUsage(breakdown: CortexAgentUsageBreakdown, key: string): SessionUsage | null {
  return (breakdown.perLoop as Record<string, SessionUsage | null | undefined>)[key] ?? null;
}

function totals(usage: SessionUsage): UsageTotals {
  return {
    costUsd: usage.totalCost,
    ...(usage.providerReportedCost !== undefined && { providerReportedCostUsd: usage.providerReportedCost }),
    turns: usage.totalTurns,
    tokens: { ...usage.tokens },
  };
}
