import { describe, expect, it } from 'vitest';
import { analyzeCache, type CacheSide } from '../src/analysis/cache.js';

const NO_EVENTS = { swaps: 0, reflections: 0, deferredToolLoads: 0 };
const CTX = { modelEverCached: true };

/** A request of `refs`, each worth `per` tokens, with Cortex regions at slotEnd/boundary. */
function side(callId: string, refs: string[], opts: Partial<CacheSide> & { read?: number; write?: number; per?: number } = {}): CacheSide {
  const per = opts.per ?? 1000;
  const total = refs.length * per;
  return {
    callId,
    fingerprint: refs,
    tokens: refs.map(() => per),
    usage: { input: total - (opts.read ?? 0) - (opts.write ?? 0), output: 10, cacheRead: opts.read ?? 0, cacheWrite: opts.write ?? 0 },
    startedAt: opts.startedAt ?? 1000,
    endedAt: opts.endedAt ?? 1100,
    systemOffset: 0,
    parts: opts.parts ?? [
      { kind: 'system', range: [0, 1], tokens: per },
      { kind: 'observations', range: [1, 2], tokens: per },
      { kind: 'history', range: [2, refs.length - 1], tokens: per * (refs.length - 3) },
      { kind: 'tick', range: [refs.length - 1, refs.length], tokens: per },
    ],
    trimmed: opts.trimmed ?? new Set(),
    failsafe: false,
    breakpoints: 'breakpoints' in opts ? opts.breakpoints! : { slotEnd: 2, boundary: refs.length - 1 },
    hasManifest: opts.hasManifest ?? true,
  };
}

describe('analyzeCache', () => {
  it('calls an appended request that read the previous prefix a hit', () => {
    const prev = side('c1', ['s', 'o', 'h1', 't1'], { write: 4000 });
    const cur = side('c2', ['s', 'o', 'h1', 't1', 't2'], { read: 4000, write: 1000, startedAt: 1200 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('hit');
    expect(result.divergence).toBeNull();
    expect(result.commonPrefix).toBe(4);
  });

  it('calls a swap that rewrote the prefix a break, names the cause, and measures the loss', () => {
    const prev = side('c1', ['s', 'o1', 'h1', 'h2', 't1'], { write: 5000 });
    const cur = side('c2', ['s', 'o2', 'h2', 't1', 't2'], { read: 1000, write: 4000, startedAt: 1200 });
    const result = analyzeCache(cur, prev, { ...NO_EVENTS, swaps: 1 }, CTX);
    expect(result.verdict).toBe('break');
    expect(result.divergence).toMatchObject({ index: 1, partKind: 'observations', cause: 'Memory swapped older messages out for observations' });
    expect(result.lostTokens).toBe(4000);
  });

  it('does not call a fingerprint change a break when the provider still read everything', () => {
    // The fingerprint differs at index 1, but the measured read covers all
    // the previous call cached: the provider never saw the change.
    const prev = side('c1', ['s', 'o1', 'h1', 't1'], { write: 4000 });
    const cur = side('c2', ['s', 'o2', 'h1', 't1', 't2'], { read: 4000, write: 1000, startedAt: 1200 });
    expect(analyzeCache(cur, prev, NO_EVENTS, CTX).verdict).toBe('hit');
  });

  it('treats a divergence after the previous stable prefix as the volatile tail, not a break', () => {
    // The previous request's tail (index 3 onward) is past its boundary.
    const prev = side('c1', ['s', 'o', 'h1', 'headline1', 't1'], { write: 5000, breakpoints: { slotEnd: 2, boundary: 3 } });
    const cur = side('c2', ['s', 'o', 'h1', 'h2', 'headline2', 't2'], { read: 3000, write: 3000, startedAt: 1200 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('hit');
    expect(result.lostTokens).toBe(0);
    expect(result.divergence?.cause).toMatch(/volatile tail/);
  });

  it('says what used to sit at a tail divergence when the turn moved past it', () => {
    const prev = side('c1', ['s', 'o', 'h1', 'headline1', 't1'], {
      write: 5000,
      breakpoints: { slotEnd: 2, boundary: 3 },
      parts: [
        { kind: 'system', range: [0, 1], tokens: 1000 },
        { kind: 'observations', range: [1, 2], tokens: 1000 },
        { kind: 'history', range: [2, 3], tokens: 1000 },
        { kind: 'headline', range: [3, 4], tokens: 1000 },
        { kind: 'tick', range: [4, 5], tokens: 1000 },
      ],
    });
    const cur = side('c2', ['s', 'o', 'h1', 'h2', 'headline2', 't2'], { read: 3000, write: 3000, startedAt: 1200 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.divergence).toMatchObject({ index: 3, partKind: 'history', previousPartKind: 'headline' });
  });

  it('reports the same divergence before the boundary as a break (the positive control for the tail rule)', () => {
    const prev = side('c1', ['s', 'o', 'h1', 'headline1', 't1'], { write: 5000, breakpoints: { slotEnd: 2, boundary: 4 } });
    const cur = side('c2', ['s', 'o', 'h1', 'h2', 'headline2', 't2'], { read: 3000, write: 3000, startedAt: 1200 });
    expect(analyzeCache(cur, prev, NO_EVENTS, CTX).verdict).toBe('break');
  });

  it('leads with cache expiry when idle past retention and nothing was read', () => {
    const prev = side('c1', ['s', 'o', 'h1', 't1'], { write: 4000, endedAt: 1000 });
    const cur = side('c2', ['s', 'o', 'h1', 't1', 't2'], { read: 0, write: 5000, startedAt: 1000 + 6 * 60_000 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('miss');
    expect(result.expired).toEqual({ idleMs: 6 * 60_000, retentionMs: 300_000 });
    expect(result.sentence).toMatch(/^The cache expired after 6 min idle \(5 min retention\)/);
  });

  it('keeps the idle note as a hint, not expiry, when the cache still served reads', () => {
    const prev = side('c1', ['s', 'o', 'h1', 't1'], { write: 4000, endedAt: 1000 });
    const cur = side('c2', ['s', 'o', 'h1', 't1', 't2'], { read: 4000, write: 1000, startedAt: 1000 + 6 * 60_000 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('hit');
    expect(result.expired).toBeNull();
    expect(result.hints.join(' ')).toMatch(/past the 5 min cache retention/);
  });

  // The c39 shape: during a turn the ephemeral block sits before the turn's
  // messages; when the turn closes it is dropped there and re-added at the end.
  const turnOpen = () =>
    side('c1', ['s', 'h1', 'eph1', 't1', 't2', 't3'], {
      write: 6000,
      parts: [
        { kind: 'system', range: [0, 1], tokens: 1000 },
        { kind: 'history', range: [1, 2], tokens: 1000 },
        { kind: 'stable_injection', name: 'ephemeral', range: [2, 3], tokens: 1000 },
        { kind: 'tick', range: [3, 6], tokens: 3000 },
      ],
      breakpoints: { slotEnd: 1, boundary: 3 },
    });
  const turnClosed = (opts: { read: number; startedAt: number }) =>
    side('c2', ['s', 'h1', 't1', 't2', 't3', 'eph2', 'u2'], {
      read: opts.read,
      write: 7000 - opts.read,
      startedAt: opts.startedAt,
      parts: [
        { kind: 'system', range: [0, 1], tokens: 1000 },
        { kind: 'history', range: [1, 5], tokens: 4000 },
        { kind: 'stable_injection', name: 'ephemeral', range: [5, 6], tokens: 1000 },
        { kind: 'tick', range: [6, 7], tokens: 1000 },
      ],
      breakpoints: { slotEnd: 1, boundary: 6 },
    });

  it("names the previous turn's dropped ephemeral block instead of a history edit", () => {
    const result = analyzeCache(turnClosed({ read: 2000, startedAt: 1200 }), turnOpen(), NO_EVENTS, CTX);
    expect(result.verdict).toBe('break');
    expect(result.divergence).toMatchObject({ index: 2, partKind: 'history', previousPartKind: 'stable_injection', previousPartName: 'ephemeral' });
    expect(result.divergence!.cause).toBe("The previous turn's ephemeral block at message 2 was dropped when the turn closed, so the turn after it moved up");
    expect(result.sentence).not.toMatch(/history was edited/);
  });

  it('reports expiry first and the turn-close shift second when both happened', () => {
    const result = analyzeCache(turnClosed({ read: 0, startedAt: 1100 + 10 * 60_000 }), turnOpen(), NO_EVENTS, CTX);
    expect(result.verdict).toBe('miss');
    expect(result.sentence).toMatch(/^The cache expired after 10 min idle/);
    expect(result.sentence).toMatch(/The prefix also changed at message 2: the previous turn's ephemeral block/);
  });

  it('still calls a real history edit a history edit', () => {
    const prev = side('c1', ['s', 'o', 'h1', 'h2', 't1'], { write: 5000 });
    const cur = side('c2', ['s', 'o', 'h1x', 'h2', 't1', 't2'], { read: 2000, write: 4000, startedAt: 1200 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('break');
    expect(result.divergence?.cause).toBe('Earlier history was edited');
    expect(result.divergence?.previousPartKind).toBeUndefined();
  });

  it('says plainly when the previous call cached nothing', () => {
    const prev = side('c1', ['s', 'o', 't1'], { write: 0 });
    const cur = side('c2', ['s', 'o', 't1', 't2'], { read: 0, startedAt: 1200 });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('miss');
    expect(result.sentence).toMatch(/previous call left nothing cached/);
  });

  it('names microcompaction when the diverging message was trimmed in this request', () => {
    const prev = side('c1', ['s', 'o', 'h1', 'h2', 't1'], { write: 5000 });
    const cur = side('c2', ['s', 'o', 'h1', 'h2-trimmed', 't1', 't2'], { read: 3000, write: 3000, startedAt: 1200, trimmed: new Set([3]) });
    const result = analyzeCache(cur, prev, NO_EVENTS, CTX);
    expect(result.verdict).toBe('break');
    expect(result.divergence?.cause).toBe('Microcompaction trimmed a tool result');
  });

  it('gives no verdict without usage, and cold for the first call of a stream', () => {
    const first = side('c1', ['s', 't1'], { write: 2000 });
    expect(analyzeCache(first, null, NO_EVENTS, CTX).verdict).toBe('cold');
    expect(analyzeCache({ ...first, usage: null }, null, NO_EVENTS, CTX).verdict).toBe('none');
  });
});
