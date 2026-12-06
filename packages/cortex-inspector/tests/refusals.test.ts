import { describe, expect, it } from 'vitest';
import { REFUSAL_TTL_MS, RefusedConnections, refusalFix } from '../src/apps/refusals.js';

const anon = { appName: null, pid: null, connected: false };

describe('refused connections', () => {
  it('counts failed handshakes per version, says which side to update, and forgets an app that stopped trying', () => {
    const r = new RefusedConnections([2, 1], 2);
    expect(r.record(3, 1000)).toBe(true);
    expect(r.record(3, 2000)).toBe(false);
    expect(r.record(0, 3000)).toBe(true);
    expect(r.record('7' as unknown, 3500)).toBe(true);
    expect(r.list(4000)).toEqual([
      { version: null, supported: [2, 1], update: 'app', ...anon, firstAt: 3500, lastAt: 3500, attempts: 1 },
      { version: 0, supported: [2, 1], update: 'app', ...anon, firstAt: 3000, lastAt: 3000, attempts: 1 },
      { version: 3, supported: [2, 1], update: 'inspector', ...anon, firstAt: 1000, lastAt: 2000, attempts: 2 },
    ]);
    // Version 3 stopped retrying at 2000; the others are still within the window.
    expect(r.list(2000 + REFUSAL_TTL_MS + 1).map((x) => x.version)).toEqual([null, 0]);
    // After it expired, the next attempt is news again, even if nothing listed in between.
    const fresh = new RefusedConnections([2, 1], 2);
    fresh.record(3, 0);
    expect(fresh.record(3, REFUSAL_TTL_MS + 1)).toBe(true);
    expect(fresh.list(REFUSAL_TTL_MS + 1)).toMatchObject([{ firstAt: REFUSAL_TTL_MS + 1, attempts: 1 }]);
  });

  it('lists a held app by name for as long as its connection stays open, ahead of failed handshakes, and never expires it', () => {
    const r = new RefusedConnections([2, 1], 2);
    const a = {};
    const b = {};
    r.record(5, 0);
    r.park(a, { version: 3, appName: 'alpha', pid: 11 }, 100);
    r.park(b, { version: 0, appName: 'beta', pid: 12 }, 200);
    expect(r.list(300).map((x) => [x.appName, x.connected, x.update])).toEqual([
      ['beta', true, 'app'],
      ['alpha', true, 'inspector'],
      [null, false, 'inspector'],
    ]);
    expect(r.list(100 + REFUSAL_TTL_MS * 3).map((x) => x.appName)).toEqual(['beta', 'alpha']);
    expect(r.unpark(a)).toBe(true);
    expect(r.unpark(a)).toBe(false);
    expect(r.list(400).map((x) => x.appName)).toEqual(['beta']);
  });

  it('tells the reader who it is and which package to update', () => {
    expect(refusalFix({ version: 3, supported: [2, 1], update: 'inspector', appName: null, pid: null })).toBe('An app speaks inspector protocol 3; this hub supports 2 and 1. Update cortex-inspector.');
    expect(refusalFix({ version: 1, supported: [3, 2], update: 'app', appName: 'my-app', pid: 4123 })).toBe("my-app (pid 4123) speaks inspector protocol 1; this hub supports 3 and 2. Update the app's @animus-labs/cortex.");
    expect(refusalFix({ version: null, supported: [2], update: 'app', appName: null, pid: null })).toContain('an unrecognized inspector protocol');
  });
});
