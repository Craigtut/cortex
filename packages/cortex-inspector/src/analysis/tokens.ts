/**
 * Per-message and per-part token estimates for one request, calibrated to
 * what the provider measured.
 *
 * Raw sizes come from the blobs (bytes of each message's canonical JSON). The
 * scale is set so the estimates sum to the measured input (input + cache read
 * + cache write) once the response arrives, and before that to the manifest's
 * estimate at the loop's calibration ratio (Cortex's context account, from
 * its `context.usage` records). Estimates are proportional, never exact: the
 * UI marks them as such.
 */

import { createHash } from 'node:crypto';
import type { ManifestSegment, UsageData } from '@animus-labs/cortex/inspector';
import type { PartKind } from '../api/types.js';

/** Byte sizes of one message, with tool declarations split out of system messages. */
export interface MessageSize {
  bytes: number;
  /** Bytes of tool declarations this (system) message carries. */
  toolBytes: number;
  role: string;
  /**
   * Identity of what the provider sees: the message without pi's `timestamp`,
   * which Cortex re-stamps on rebuilt messages but pi never sends.
   */
  contentKey: string;
}

export interface CalibrationInput {
  /** Sizes of `context.systemPrompt`, when the call carried one outside the messages. */
  system: MessageSize | null;
  messages: readonly MessageSize[];
  segments: readonly ManifestSegment[] | null;
  usage: UsageData | null;
  /** Provider tokens per estimated token for this loop (1 when unknown). */
  ratio?: number;
}

export interface CalibratedPart {
  kind: PartKind;
  name?: string;
  range: [number, number];
  tokens: number;
}

export interface Calibration {
  /** Tokens per message, same order as the request's messages. */
  messageTokens: number[];
  systemTokens: number;
  parts: CalibratedPart[];
  total: number;
  measured: boolean;
}

/** Measured input tokens for a response, or null before one arrives. */
export function measuredInput(usage: UsageData | null): number | null {
  if (!usage) return null;
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return total > 0 ? total : null;
}

export function calibrate(input: CalibrationInput): Calibration {
  const systemBytes = input.system?.bytes ?? 0;
  const totalBytes = systemBytes + input.messages.reduce((sum, m) => sum + m.bytes, 0);
  const measured = measuredInput(input.usage);
  const manifestTotal = input.segments?.reduce((sum, s) => sum + s.estTokens, 0) ?? 0;
  const target = measured ?? (manifestTotal > 0 ? manifestTotal * (input.ratio ?? 1) : totalBytes / 4);
  const scale = totalBytes > 0 ? target / totalBytes : 0;

  const messageTokens = input.messages.map((m) => m.bytes * scale);
  const toolTokens = (index: number) => (input.messages[index]?.toolBytes ?? 0) * scale;
  const systemTokens = systemBytes * scale;
  const sum = (from: number, to: number) => {
    let total = 0;
    for (let i = from; i < to; i++) total += messageTokens[i] ?? 0;
    return total;
  };

  const parts: CalibratedPart[] = [];
  const segments = input.segments ?? fallbackSegments(input.messages);
  for (const segment of segments) {
    const [start, end] = segment.range;
    if (segment.kind === 'system') {
      let tools = 0;
      for (let i = start; i < end; i++) tools += toolTokens(i);
      parts.push({ kind: 'system', range: [start, end], tokens: sum(start, end) - tools + systemTokens });
      if (tools > 0) parts.push({ kind: 'tools', range: [start, end], tokens: tools });
      continue;
    }
    parts.push({
      kind: segment.kind,
      ...(segment.name !== undefined ? { name: segment.name } : {}),
      range: [start, end],
      tokens: sum(start, end),
    });
  }
  if (segments.length === 0 && systemTokens > 0) parts.push({ kind: 'system', range: [0, 0], tokens: systemTokens });

  return {
    messageTokens: messageTokens.map(round),
    systemTokens: round(systemTokens),
    parts: parts.map((p) => ({ ...p, tokens: round(p.tokens) })),
    total: round(target),
    measured: measured !== null,
  };
}

/** Parts for a request without a manifest (side calls): leading system messages, then the rest. */
function fallbackSegments(messages: readonly MessageSize[]): ManifestSegment[] {
  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd]!.role === 'system') systemEnd++;
  const segments: ManifestSegment[] = [];
  if (systemEnd > 0) segments.push({ kind: 'system', range: [0, systemEnd], estTokens: 0 });
  if (systemEnd < messages.length) segments.push({ kind: 'tick', range: [systemEnd, messages.length], estTokens: 0 });
  return segments;
}

/** Sizes of a message blob's JSON; tool declarations on system messages are counted separately. */
export function messageSize(json: string): MessageSize {
  const bytes = Buffer.byteLength(json);
  let role = 'unknown';
  let toolBytes = 0;
  let content = json;
  try {
    const message = JSON.parse(json) as { role?: unknown; toolsAdded?: unknown; timestamp?: unknown };
    if (typeof message.role === 'string') role = message.role;
    if (role === 'system' && Array.isArray(message.toolsAdded)) {
      toolBytes = Buffer.byteLength(JSON.stringify(message.toolsAdded));
    }
    if (message.timestamp !== undefined) {
      delete message.timestamp;
      content = JSON.stringify(message);
    }
  } catch {
    // Not JSON we understand: count it whole.
  }
  return { bytes, toolBytes: Math.min(toolBytes, bytes), role, contentKey: createHash('sha1').update(content).digest('base64url') };
}

function round(n: number): number {
  return Math.round(n);
}
