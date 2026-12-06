import { describe, expect, it } from 'vitest';
import { REFUSAL_TTL_MS, RefusedConnections, refusalFix } from '../src/apps/refusals.js';

describe('refused connections', () => {
  it('counts retries per version, says which side to update, and forgets an app that stopped trying', () => {
    const r = new RefusedConnections([2, 1], 2);
    expect(r.record(3, 1000)).toBe(true);
    expect(r.record(3, 2000)).toBe(false);
    expect(r.record(0, 3000)).toBe(true);
    expect(r.record('7' as unknown, 3500)).toBe(true);
    expect(r.list(4000)).toEqual([
      { version: null, supported: [2, 1], update: 'app', firstAt: 3500, lastAt: 3500, attempts: 1 },
      { version: 0, supported: [2, 1], update: 'app', firstAt: 3000, lastAt: 3000, attempts: 1 },
      { version: 3, supported: [2, 1], update: 'inspector', firstAt: 1000, lastAt: 2000, attempts: 2 },
    ]);
    // Version 3 stopped retrying at 2000; the others are still within the window.
    expect(r.list(2000 + REFUSAL_TTL_MS + 1).map((x) => x.version)).toEqual([null, 0]);
    // After it expired, the next attempt is news again, even if nothing listed in between.
    const fresh = new RefusedConnections([2, 1], 2);
    fresh.record(3, 0);
    expect(fresh.record(3, REFUSAL_TTL_MS + 1)).toBe(true);
    expect(fresh.list(REFUSAL_TTL_MS + 1)).toMatchObject([{ firstAt: REFUSAL_TTL_MS + 1, attempts: 1 }]);
  });

  it('tells the reader which package to update', () => {
    expect(refusalFix({ version: 3, supported: [2, 1], update: 'inspector' })).toBe('An app spoke inspector protocol 3; this hub supports 2 and 1. Update cortex-inspector.');
    expect(refusalFix({ version: null, supported: [2], update: 'app' })).toContain("Update the app's @animus-labs/cortex.");
  });
});
