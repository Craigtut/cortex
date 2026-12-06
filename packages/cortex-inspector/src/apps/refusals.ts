/**
 * Apps the hub turned away because their inspector protocol doesn't match.
 * The app retries every few seconds and never learns why on its own side, so
 * the hub keeps the refusal visible in the UI until the app stops trying.
 *
 * Refusal happens before authentication, so all the hub knows is the version
 * the app sent; nothing here is trusted beyond that number.
 */

import type { RefusedConnection } from '../api/types.js';

/** Forget a refusal once the app has stopped retrying for this long. */
export const REFUSAL_TTL_MS = 10 * 60_000;

export class RefusedConnections {
  private readonly byVersion = new Map<string, RefusedConnection>();

  constructor(private readonly supported: readonly number[], private readonly current: number) {}

  /** Record a refused attempt; returns true when it is new (worth telling the UI). */
  record(version: unknown, now = Date.now()): boolean {
    const v = typeof version === 'number' && Number.isInteger(version) ? version : null;
    const key = String(v);
    const existing = this.byVersion.get(key);
    if (existing && now - existing.lastAt <= REFUSAL_TTL_MS) {
      existing.lastAt = now;
      existing.attempts += 1;
      return false;
    }
    this.byVersion.set(key, {
      version: v,
      supported: [...this.supported],
      update: v !== null && v > this.current ? 'inspector' : 'app',
      firstAt: now,
      lastAt: now,
      attempts: 1,
    });
    return true;
  }

  /** Refusals still being retried, newest first. */
  list(now = Date.now()): RefusedConnection[] {
    for (const [key, r] of this.byVersion) if (now - r.lastAt > REFUSAL_TTL_MS) this.byVersion.delete(key);
    return [...this.byVersion.values()].sort((a, b) => b.lastAt - a.lastAt).map((r) => ({ ...r, supported: [...r.supported] }));
  }
}

/** What to do about a refused app, in one sentence. */
export function refusalFix(r: { version: number | null; supported: number[]; update: 'inspector' | 'app' }): string {
  const sent = r.version === null ? 'an unrecognized inspector protocol' : `inspector protocol ${r.version}`;
  return `An app spoke ${sent}; this hub supports ${r.supported.join(' and ')}. ${r.update === 'inspector' ? 'Update cortex-inspector.' : "Update the app's @animus-labs/cortex."}`;
}
