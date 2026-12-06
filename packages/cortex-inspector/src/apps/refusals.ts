/**
 * Apps the hub won't inspect because their inspector protocol doesn't match.
 * The app's side stays quiet by design, so the hub is where a person sees it.
 *
 * Two shapes. When the app completes the key check, the hub reads its name
 * and pid from `hello` and holds the connection open, unattached: the app
 * thinks it is connected and stops dialing, and the entry lasts exactly as
 * long as the app runs. When the handshake itself fails (a protocol that
 * changed the handshake), all the hub knows is the version from the
 * unauthenticated challenge; those entries count retries and expire once
 * the app stops trying.
 */

import type { RefusedConnection } from '../api/types.js';

/** Forget an anonymous refusal once the app has stopped retrying for this long. */
export const REFUSAL_TTL_MS = 10 * 60_000;

export interface ParkedApp {
  version: unknown;
  appName: string | null;
  pid: number | null;
}

export class RefusedConnections {
  private readonly byVersion = new Map<string, RefusedConnection>();
  private readonly parked = new Map<object, RefusedConnection>();

  constructor(private readonly supported: readonly number[], private readonly current: number) {}

  /** Record a failed handshake from a mismatched app; true when it is news for the UI. */
  record(version: unknown, now = Date.now()): boolean {
    const entry = this.entry(version, null, null, false, now);
    const key = String(entry.version);
    const existing = this.byVersion.get(key);
    if (existing && now - existing.lastAt <= REFUSAL_TTL_MS) {
      existing.lastAt = now;
      existing.attempts += 1;
      return false;
    }
    this.byVersion.set(key, entry);
    return true;
  }

  /** A mismatched app that authenticated and is now held open, keyed by its connection. */
  park(connection: object, app: ParkedApp, now = Date.now()): void {
    this.parked.set(connection, this.entry(app.version, app.appName, app.pid, true, now));
  }

  /** The held connection closed; true when there was one. */
  unpark(connection: object): boolean {
    return this.parked.delete(connection);
  }

  /** Held apps first, then recent failed handshakes, newest first within each. */
  list(now = Date.now()): RefusedConnection[] {
    for (const [key, r] of this.byVersion) if (now - r.lastAt > REFUSAL_TTL_MS) this.byVersion.delete(key);
    const newest = (a: RefusedConnection, b: RefusedConnection) => b.lastAt - a.lastAt;
    return [...[...this.parked.values()].sort(newest), ...[...this.byVersion.values()].sort(newest)].map((r) => ({ ...r, supported: [...r.supported] }));
  }

  private entry(version: unknown, appName: string | null, pid: number | null, connected: boolean, now: number): RefusedConnection {
    const v = typeof version === 'number' && Number.isInteger(version) ? version : null;
    return {
      version: v,
      supported: [...this.supported],
      update: v !== null && v > this.current ? 'inspector' : 'app',
      appName,
      pid,
      connected,
      firstAt: now,
      lastAt: now,
      attempts: 1,
    };
  }
}

/** What to do about a refused app, in one sentence. */
export function refusalFix(r: Pick<RefusedConnection, 'version' | 'supported' | 'update' | 'appName' | 'pid'>): string {
  const who = r.appName ? `${r.appName}${r.pid !== null ? ` (pid ${r.pid})` : ''}` : 'An app';
  const sent = r.version === null ? 'an unrecognized inspector protocol' : `inspector protocol ${r.version}`;
  return `${who} speaks ${sent}; this hub supports ${r.supported.join(' and ')}. ${r.update === 'inspector' ? 'Update cortex-inspector.' : "Update the app's @animus-labs/cortex."}`;
}
