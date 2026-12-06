/**
 * Provider-agnostic cache verdicts (docs/inspector/decisions.md D12).
 *
 * Two sources only: Cortex's own fingerprints of what each request held, and
 * the provider's normalized usage. A request is compared with the previous
 * request of the same cache stream (same loop, purpose and model). Prompt
 * caches across providers are prefix caches, so what the previous request left
 * cached, minus whatever this request changed from the front, is what this
 * request could have read.
 */

import type { UsageData } from '@animus-labs/cortex/inspector';
import type { CacheAnalysis, CacheVerdict, PartKind } from '../api/types.js';
import type { CalibratedPart } from './tokens.js';
import { formatTokens, formatDuration } from './format.js';

/**
 * A read within this share of what was reusable counts as a hit. Generous,
 * because "reusable" is a calibrated estimate, not a measurement.
 */
export const HIT_TOLERANCE = 0.8;
/** A read below this share of what was reusable counts as a miss. */
export const MISS_TOLERANCE = 0.1;
/** A shrunken prefix only counts as a break when it loses at least this many tokens... */
export const BREAK_MIN_TOKENS = 1024;
/** ...and at least this share of what was cached. */
export const BREAK_MIN_SHARE = 0.1;

export interface CacheSide {
  callId: string;
  /** `[systemRef?, ...messageRefs]`: what a prefix cache keys on. */
  fingerprint: readonly string[];
  /** Calibrated tokens per fingerprint entry. */
  tokens: readonly number[];
  usage: UsageData | null;
  startedAt: number;
  endedAt: number | null;
  /** Number of fingerprint entries before the first message (0 or 1). */
  systemOffset: number;
  parts: readonly CalibratedPart[];
  /** Message indices microcompaction trimmed in this request. */
  trimmed: ReadonlySet<number>;
  failsafe: boolean;
  /** Tool names declared by each system message (for "tool list changed"). */
  systemTools?: ReadonlyMap<number, string>;
  /**
   * Cortex's cache regions in request message indices: the end of the fixed
   * prefix and the end of the stable prefix. Everything after the stable
   * prefix (headline, volatile injections, the current turn) churns by design.
   */
  breakpoints: { slotEnd: number; boundary: number } | null;
  /** Calls that are not agentic turns have no manifest to explain a divergence. */
  hasManifest: boolean;
}

/** What happened in the loop between the previous request and this one. */
export interface BetweenEvents {
  swaps: number;
  reflections: number;
  deferredToolLoads: number;
}

export interface CacheContext {
  /** Whether this session has ever seen a cache read or write for this model. */
  modelEverCached: boolean;
  cacheRetention?: string;
}

export function analyzeCache(
  current: CacheSide,
  previous: CacheSide | null,
  between: BetweenEvents,
  context: CacheContext,
): CacheAnalysis {
  const usage = current.usage;
  const read = usage?.cacheRead ?? 0;
  const written = usage?.cacheWrite ?? 0;
  const uncached = usage?.input ?? 0;
  const base = { read, written, uncached, previousCallId: previous?.callId ?? null, expired: null };

  if (!usage) {
    return { ...base, verdict: 'none', commonPrefix: 0, expectedReusable: 0, divergence: null, lostTokens: 0, hints: [], sentence: 'No usage reported yet.' };
  }
  if (!previous) {
    const hints = context.modelEverCached ? [] : ['This model has not reported a cache read or write in this session.'];
    return {
      ...base,
      verdict: 'cold',
      commonPrefix: 0,
      expectedReusable: 0,
      divergence: null,
      lostTokens: 0,
      hints,
      sentence: `First call of this stream. ${formatTokens(written)} written to cache.`,
    };
  }

  const commonPrefix = commonPrefixLength(previous.fingerprint, current.fingerprint);
  const previousCached = previous.usage ? previous.usage.cacheRead + previous.usage.cacheWrite : 0;
  // A prefix cache reads up to a cached boundary, so what is reachable ends at
  // the last of the previous request's region ends inside the shared prefix.
  const offset = previous.systemOffset;
  const cuts = previous.breakpoints
    ? [previous.breakpoints.slotEnd + offset, previous.breakpoints.boundary + offset, previous.fingerprint.length]
    : [commonPrefix];
  const reachable = Math.max(0, ...cuts.filter((cut) => cut <= commonPrefix));
  const expected = sumTo(current.tokens, reachable);
  const reusable = Math.min(expected, previousCached);
  const appendOnly = commonPrefix >= previous.fingerprint.length;
  // Divergence past the previous stable prefix is the volatile tail: expected.
  const inTail = previous.breakpoints !== null && commonPrefix >= previous.breakpoints.boundary + offset;
  const divergence = appendOnly ? null : inTail ? tailDivergence(commonPrefix, current, previous) : describeDivergence(commonPrefix, current, previous, between);
  // Measured, not estimated: a break is a changed prefix *and* a read that fell
  // short of what the previous call left cached. A fingerprint change the
  // provider never saw reads everything and is no break.
  const lost = appendOnly || inTail ? 0 : Math.max(0, previousCached - read);

  const hints: string[] = [];
  const idleMs = previous.endedAt !== null ? current.startedAt - previous.endedAt : null;
  const retentionMs = context.cacheRetention === 'long' ? 3_600_000 : 300_000;
  const idlePast = idleMs !== null && idleMs > retentionMs;
  // Past retention with (almost) nothing read, the cache had expired: that, not
  // any prefix change, is why it missed. The divergence is still reported.
  const expired = idlePast && previousCached > 0 && read < previousCached * MISS_TOLERANCE ? { idleMs: idleMs!, retentionMs } : null;
  if (idlePast && !expired) {
    hints.push(`Idle ${formatDuration(idleMs!)} since the previous call, past the ${formatDuration(retentionMs)} cache retention.`);
  }
  if (!context.modelEverCached) hints.push('This model has not reported a cache read or write in this session.');

  if (expired) {
    const also = divergence ? ` The prefix also changed at message ${divergence.index}: ${lowerFirst(divergence.cause)}.` : '';
    return {
      ...base,
      expired,
      verdict: 'miss',
      commonPrefix,
      expectedReusable: Math.round(reusable),
      divergence,
      lostTokens: 0,
      hints,
      sentence: `The cache expired after ${formatDuration(expired.idleMs)} idle (${formatDuration(retentionMs)} retention), so ${formatTokens(written)} was written again.${also}`,
    };
  }

  let verdict: CacheVerdict;
  if (lost >= BREAK_MIN_TOKENS && lost >= previousCached * BREAK_MIN_SHARE) verdict = 'break';
  else if (previousCached <= 0) verdict = read > 0 ? 'hit' : 'miss';
  else if (reusable <= 0) verdict = read > 0 ? 'hit' : 'miss';
  else if (read >= reusable * HIT_TOLERANCE || read >= previousCached * HIT_TOLERANCE) verdict = 'hit';
  else if (read < reusable * MISS_TOLERANCE) verdict = 'miss';
  else verdict = 'partial';

  return {
    ...base,
    verdict,
    commonPrefix,
    expectedReusable: Math.round(reusable),
    divergence,
    lostTokens: verdict === 'break' ? Math.round(lost) : 0,
    hints,
    sentence: sentenceFor(verdict, read, read + written + uncached, reusable, lost, divergence?.cause ?? null),
  };
}

export function commonPrefixLength(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function sumTo(values: readonly number[], end: number): number {
  let total = 0;
  for (let i = 0; i < end && i < values.length; i++) total += values[i]!;
  return total;
}

function partAt(parts: readonly CalibratedPart[], messageIndex: number): CalibratedPart | null {
  // The system and tools parts share a range; prefer the first match (system).
  for (const part of parts) {
    if (messageIndex >= part.range[0] && messageIndex < part.range[1]) return part;
  }
  return null;
}

function tailDivergence(index: number, current: CacheSide, previous: CacheSide): NonNullable<CacheAnalysis['divergence']> {
  const part = partAt(current.parts, index - current.systemOffset);
  const prior = partAt(previous.parts, index - previous.systemOffset);
  const priorDiffers = prior !== null && (prior.kind !== part?.kind || prior.name !== part?.name);
  return {
    index,
    partKind: part?.kind ?? null,
    ...(part?.name !== undefined ? { partName: part.name } : {}),
    ...(priorDiffers ? { previousPartKind: prior.kind, ...(prior.name !== undefined ? { previousPartName: prior.name } : {}) } : {}),
    cause: 'The volatile tail changed, as designed (after the stable prefix)',
  };
}

function describeDivergence(
  index: number,
  current: CacheSide,
  previous: CacheSide,
  between: BetweenEvents,
): NonNullable<CacheAnalysis['divergence']> {
  if (index < current.systemOffset) {
    return { index, partKind: 'system', cause: 'System prompt changed' };
  }
  if (!current.hasManifest) {
    return { index, partKind: null, cause: 'The request differs from the previous one of this kind' };
  }
  const messageIndex = index - current.systemOffset;
  const part = partAt(current.parts, messageIndex);
  const kind: PartKind | null = part?.kind ?? null;
  const named = part?.name !== undefined ? { partName: part.name } : {};
  const prior = partAt(previous.parts, index - previous.systemOffset);
  const priorDiffers = prior !== null && (prior.kind !== kind || prior.name !== part?.name);
  const at = {
    index,
    partKind: kind,
    ...named,
    ...(priorDiffers ? { previousPartKind: prior.kind, ...(prior.name !== undefined ? { previousPartName: prior.name } : {}) } : {}),
  };

  // Tail parts (injections, the headline) sit before the turn's messages while
  // a turn runs. When the turn closes they are dropped from that position and
  // the turn's messages move up into history, so everything after shifts.
  if (priorDiffers && (prior.kind === 'stable_injection' || prior.kind === 'volatile_injection' || prior.kind === 'headline')) {
    const name = prior.kind === 'headline' ? 'headline' : `${prior.name ?? 'injection'} block`;
    return { ...at, cause: `The previous turn's ${name} at message ${messageIndex} was dropped when the turn closed, so the turn after it moved up` };
  }

  if (current.trimmed.has(messageIndex)) return { ...at, cause: 'Microcompaction trimmed a tool result' };
  if (current.failsafe && !previous.failsafe) return { ...at, cause: 'The failsafe hid older messages' };
  if (between.swaps > 0 && (kind === 'observations' || kind === 'history' || kind === 'tick')) {
    return { ...at, cause: 'Memory swapped older messages out for observations' };
  }
  if (between.reflections > 0 && kind === 'observations') return { ...at, cause: 'Reflection rewrote the observations' };
  switch (kind) {
    case 'system': {
      const before = previous.systemTools?.get(messageIndex);
      const after = current.systemTools?.get(messageIndex);
      if (between.deferredToolLoads > 0) return { ...at, cause: 'Deferred tools were loaded' };
      if (before !== undefined && after !== undefined && before !== after) return { ...at, cause: 'The tool list changed' };
      return { ...at, cause: 'The system head changed' };
    }
    case 'slot':
      return { ...at, cause: `Slot "${part?.name ?? 'unnamed'}" changed` };
    case 'observations':
      return { ...at, cause: 'Observations changed' };
    case 'stable_injection':
      return { ...at, cause: `The ${part?.name ?? 'stable'} injection changed` };
    case 'headline':
      return { ...at, cause: 'The headline changed' };
    case 'volatile_injection':
      return { ...at, cause: 'Background task state changed' };
    case 'history':
      return { ...at, cause: 'Earlier history was edited' };
    default:
      return { ...at, cause: 'The current turn was rebuilt' };
  }
}

function sentenceFor(
  verdict: CacheVerdict,
  read: number,
  total: number,
  reusable: number,
  lost: number,
  cause: string | null,
): string {
  const share = total > 0 ? Math.round((read / total) * 100) : 0;
  switch (verdict) {
    case 'hit':
      return `Read ${formatTokens(read)} of ${formatTokens(total)} input tokens from cache (${share}%).`;
    case 'partial':
      return `Read ${formatTokens(read)} from cache; up to ${formatTokens(reusable)} was reusable.`;
    case 'miss':
      return reusable > 0
        ? `Read ${formatTokens(read)} from cache though ${formatTokens(reusable)} was reusable.`
        : 'Nothing was read from cache: the previous call left nothing cached.';
    case 'break':
      return `${cause ?? 'The prefix changed'}: ${formatTokens(lost)} cached tokens had to be written again.`;
    default:
      return '';
  }
}
