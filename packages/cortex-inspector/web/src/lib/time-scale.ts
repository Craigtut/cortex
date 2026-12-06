/**
 * The Timeline's horizontal scale. Wall time maps linearly; call order maps
 * each call start to an equal slot and interpolates between them, so a burst
 * of fast calls spreads out and a long idle gap collapses. Everything on the
 * timeline (calls, tools, memory runs, edges) goes through the same mapping,
 * so it stays aligned in both modes.
 */

export type AxisMode = 'time' | 'order';

export interface Domain {
  start: number;
  end: number;
}

/** A position in [0, 1] across the whole session for a timestamp. */
export type Normalize = (ts: number) => number;

export function wallScale(full: Domain): Normalize {
  const span = Math.max(1, full.end - full.start);
  return (ts) => (ts - full.start) / span;
}

/**
 * Call order: the i-th distinct call start sits at slot i of n, the session
 * end one slot after the last. Times between two starts interpolate.
 */
export function orderScale(callStarts: readonly number[], full: Domain): Normalize {
  const stops = [...new Set(callStarts)].sort((a, b) => a - b);
  if (stops.length === 0) return wallScale(full);
  const anchors = [full.start < stops[0]! ? full.start : null, ...stops, full.end > stops[stops.length - 1]! ? full.end : null].filter((v): v is number => v !== null);
  const last = anchors.length - 1;
  return (ts) => {
    if (last <= 0) return 0;
    if (ts <= anchors[0]!) return 0;
    if (ts >= anchors[last]!) return 1;
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (anchors[mid]! <= ts) lo = mid;
      else hi = mid;
    }
    const a = anchors[lo]!;
    const b = anchors[hi]!;
    return (lo + (b === a ? 0 : (ts - a) / (b - a))) / last;
  };
}

/** Zoom window over normalized [0, 1] positions. */
export interface View {
  from: number;
  to: number;
}

export const FULL_VIEW: View = { from: 0, to: 1 };

/** Zoom by `factor` (<1 zooms in) around `at` (a normalized position), clamped to [0, 1]. */
export function zoom(view: View, at: number, factor: number, minSpan = 0.002): View {
  const span = Math.min(1, Math.max(minSpan, (view.to - view.from) * factor));
  const ratio = (at - view.from) / (view.to - view.from || 1);
  let from = at - span * ratio;
  from = Math.min(Math.max(0, from), 1 - span);
  return { from, to: from + span };
}

export function pan(view: View, delta: number): View {
  const span = view.to - view.from;
  const from = Math.min(Math.max(0, view.from + delta), 1 - span);
  return { from, to: from + span };
}

/** Wall-clock tick marks for the visible window: about `count` round steps. */
export function timeTicks(start: number, end: number, count = 6): number[] {
  const span = end - start;
  if (span <= 0) return [];
  const steps = [100, 250, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000];
  const step = steps.find((s) => span / s <= count) ?? steps[steps.length - 1]!;
  const ticks: number[] = [];
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) ticks.push(t);
  return ticks;
}

/** The timestamp at a normalized position, by bisection (both scales are monotonic). */
export function invert(norm: Normalize, full: Domain, n: number): number {
  let lo = full.start;
  let hi = full.end;
  for (let i = 0; i < 40 && hi - lo > 1; i++) {
    const mid = (lo + hi) / 2;
    if (norm(mid) < n) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
