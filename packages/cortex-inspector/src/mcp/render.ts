/**
 * Shapes the MCP tools return: compact, plain-language summaries first, with
 * long content clipped and a note saying how to get the rest. Results are
 * sized for an agent's context, not for completeness.
 */

import type { CallDetail, CallListItem, Exchange, MemoryEventItem, PartKind, ToolCallItem } from '../api/types.js';
import { partLabel, ZONES } from '../analysis/prompt-zones.js';

export const DEFAULT_MAX_CHARS = 4_000;

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [${(text.length - max).toLocaleString()} more chars; raise maxChars to see more]`;
}

interface ContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
}

interface PiMessage {
  role?: string;
  content?: string | ContentPart[];
  toolName?: string;
  isError?: boolean;
  toolsAdded?: Array<{ name?: string }>;
}

/** A recorded pi message (or any text blob) as readable text. */
export function renderBlob(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const v = value as PiMessage & { text?: unknown };
  if (typeof v.text === 'string' && v.content === undefined) return v.text;
  if (v.content === undefined) return JSON.stringify(value, null, 2);
  const lines: string[] = [];
  if (v.role === 'toolResult') lines.push(`[result of ${v.toolName ?? 'tool'}${v.isError ? ', error' : ''}]`);
  const parts: ContentPart[] = typeof v.content === 'string' ? [{ type: 'text', text: v.content }] : v.content;
  for (const part of parts) {
    if (part.type === 'thinking') lines.push(`[thinking]\n${part.thinking ?? ''}`);
    else if (part.type === 'toolCall') lines.push(`[calls ${part.name} (${part.id})] ${JSON.stringify(part.arguments)}`);
    else if (part.type === 'image') lines.push(`[image ${part.mimeType ?? ''}]`);
    else lines.push(part.text ?? JSON.stringify(part));
  }
  if (v.toolsAdded?.length) lines.push(`[declares ${v.toolsAdded.length} tools: ${v.toolsAdded.map((t) => t.name).join(', ')}]`);
  return lines.join('\n');
}

export function callRow(c: CallListItem) {
  return {
    callId: c.callId,
    loop: c.loopPath,
    purpose: c.purpose,
    model: c.modelId,
    startedAt: new Date(c.startedAt).toISOString(),
    durationMs: c.durationMs,
    inputTokens: c.totalTokens,
    cacheRead: c.usage?.cacheRead ?? null,
    cacheWrite: c.usage?.cacheWrite ?? null,
    output: c.usage?.output ?? null,
    costUsd: c.usage?.costUsd ?? null,
    verdict: c.verdict,
    error: c.error,
    exchangeId: c.exchangeId,
    sentence: c.sentence,
  };
}

/** The prompt map: parts grouped into Cortex's zones, in request order. */
export function promptMap(call: CallDetail) {
  const zones = ZONES.map((zone) => {
    const parts = call.callParts
      .map((part, index) => ({ part, index }))
      .filter(({ part }) => zone.kinds.includes(part.kind))
      .map(({ part, index }) => ({
        part: partLabel(part.kind, part.name),
        tokens: part.tokens,
        messages: part.kind === 'tools' ? undefined : call.messages.filter((m) => m.partIndex === index).length,
        messageRange: part.range,
        changedSincePrevious: part.changed,
      }));
    return { zone: zone.label, stability: zone.stability, tokens: parts.reduce((n, p) => n + p.tokens, 0), parts };
  });
  return {
    note: 'Request order, top to bottom. Prompt caches read from the top, so fixed and stable zones should be reused across turns; the ephemeral tail and current turn are rebuilt every turn.',
    zones,
    breakpoints: call.breakpoints
      ? { fixedPrefixEndsAtMessage: call.breakpoints.slotEnd, stablePrefixEndsAtMessage: call.breakpoints.boundary }
      : null,
  };
}

export function cacheSummary(call: CallDetail) {
  const c = call.cache;
  return {
    verdict: c.verdict,
    sentence: c.sentence,
    read: c.read,
    written: c.written,
    uncached: c.uncached,
    comparedWith: c.previousCallId,
    sharedPrefixMessages: c.commonPrefix,
    firstDifference: c.divergence
      ? {
          message: c.divergence.index,
          part: c.divergence.partKind ? partLabel(c.divergence.partKind, c.divergence.partName) : null,
          previouslyPart: c.divergence.previousPartKind ? partLabel(c.divergence.previousPartKind, c.divergence.previousPartName) : undefined,
          cause: c.divergence.cause,
        }
      : null,
    expired: c.expired,
    cachedTokensWrittenAgain: c.lostTokens,
    hints: c.hints.length ? c.hints : undefined,
  };
}

export function partOf(call: Pick<CallDetail, 'callParts'>, partIndex: number): string {
  const part = call.callParts[partIndex];
  return part ? partLabel(part.kind as PartKind, part.name) : 'unknown';
}

export function messageRows(call: CallDetail) {
  return call.messages.map((m) => ({
    index: m.index,
    role: m.role,
    part: partOf(call, m.partIndex),
    tokens: m.tokens,
    newSincePrevious: m.isNew || undefined,
    trimmed: m.trimmed,
    preview: m.preview,
  }));
}

export function toolOutcome(t: ToolCallItem): 'running' | 'blocked' | 'denied' | 'error' | 'ok' {
  if (t.inFlight) return 'running';
  if (t.safety?.decision === 'block') return 'blocked';
  if (t.permission?.decision === 'deny') return 'denied';
  return t.isError ? 'error' : 'ok';
}

export function toolRow(t: ToolCallItem) {
  return { toolCallId: t.toolCallId, tool: t.toolName, requestedByCall: t.callId, outcome: toolOutcome(t), durationMs: t.durationMs, summary: t.summary };
}

export function memoryEventRow(e: MemoryEventItem) {
  return {
    id: e.id,
    kind: e.kind,
    loop: e.loopPath,
    at: new Date(e.ts).toISOString(),
    durationMs: e.endTs ? e.endTs - e.ts : null,
    outcome: e.outcome,
    trigger: e.trigger,
    llmCall: e.callId,
    sentence: e.sentence,
    numbers: Object.keys(e.numbers).length ? e.numbers : undefined,
  };
}

export function exchangeRow(e: Exchange, maxChars = 240) {
  return {
    exchangeId: e.id,
    index: e.index,
    startedAt: new Date(e.startedAt).toISOString(),
    inFlight: e.inFlight || undefined,
    user: e.userText ? clip(e.userText, maxChars) : null,
    reply: e.replyText ? clip(e.replyText, maxChars) : null,
    loops: e.loops,
    tools: e.tools.map((t) => (t.count > 1 ? `${t.name} ×${t.count}` : t.name)),
    stats: e.stats,
    sentence: e.sentence,
  };
}

/** An exchange's steps, compact: who did what, with call and tool ids to drill into. */
export function exchangeSteps(e: Exchange) {
  return e.steps
    .filter((s) => s.kind !== 'utterance')
    .map((s) => {
      if (s.kind === 'run' && s.run) {
        return {
          step: 'run',
          loop: s.loopPath,
          outcome: s.run.outcome,
          costUsd: s.run.costUsd,
          calls: s.run.calls.map((c) => ({
            callId: c.callId,
            purpose: c.purpose,
            verdict: c.verdict,
            tools: s.run!.tools.filter((t) => t.callId === c.callId).map((t) => `${t.name}${t.blocked ? ' (blocked)' : t.isError ? ' (error)' : ''} ${t.toolCallId}`),
          })),
        };
      }
      return { step: s.kind, loop: s.loopPath, label: s.label, text: s.text ? clip(s.text, 400) : undefined, ref: s.ref };
    });
}
