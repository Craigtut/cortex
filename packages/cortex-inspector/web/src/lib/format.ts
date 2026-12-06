/** Readout formatting: tokens, durations, money, shares, clock times. */

export function tokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '·';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(n / 1_000)}k`;
  return String(Math.round(n));
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '·';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${trim(s)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s - m * 60)}s`;
}

export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return '·';
  if (n === 0) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function pct(share: number | null | undefined): string {
  if (share === null || share === undefined) return '·';
  return `${Math.round(share * 100)}%`;
}

export function clock(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function relative(from: number, ts: number): string {
  return `+${duration(ts - from)}`;
}

function trim(n: number): string {
  return Math.abs(n) >= 100 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, '');
}

/** A character count (persisted sizes are characters, not tokens). */
export function chars(n: number | null | undefined): string {
  if (n === null || n === undefined) return '·';
  return `${tokens(n)} chars`;
}
