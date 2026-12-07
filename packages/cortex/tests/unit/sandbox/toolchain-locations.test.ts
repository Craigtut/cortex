import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchCredentialStore, sensitiveLocations } from '../../../src/sandbox/sensitive-locations.js';
import { toolchainReadLocations } from '../../../src/sandbox/toolchain-locations.js';

const PLATFORMS = [
  ['linux', '/home/user'],
  ['darwin', '/Users/user'],
  ['win32', 'C:\\Users\\user'],
] as const;

describe('toolchainReadLocations', () => {
  it.each(PLATFORMS)('%s: every location is an absolute path', (platform, home) => {
    const pm = platform === 'win32' ? nodePath.win32 : nodePath.posix;
    const locations = toolchainReadLocations({ home, platform });
    expect(locations.length).toBeGreaterThan(10);
    for (const location of locations) expect(pm.isAbsolute(location), location).toBe(true);
  });

  it.each(PLATFORMS)('%s: no location is, holds, or sits inside a credential store', (platform, home) => {
    const pm = platform === 'win32' ? nodePath.win32 : nodePath.posix;
    const sensitive = sensitiveLocations({ home, projectRoots: [], platform });
    // Precondition: there are credential stores to collide with.
    expect(sensitive.credentials.length).toBeGreaterThan(10);
    for (const location of toolchainReadLocations({ home, platform })) {
      expect(matchCredentialStore(location, sensitive), `${location} is inside a credential store`).toBeNull();
      for (const store of sensitive.credentials) {
        const inside = pm.relative(location, store);
        const held = inside === '' || (!inside.startsWith('..') && !pm.isAbsolute(inside));
        expect(held, `${location} holds ${store}`).toBe(false);
      }
    }
  });

  it('covers package caches and runtimes under home, and not the folders that hold their logins', () => {
    const locations = toolchainReadLocations({ home: '/home/user', platform: 'linux' });
    expect(locations).toEqual(expect.arrayContaining([
      '/usr/include', '/home/user/.cargo/registry', '/home/user/.npm/_cacache', '/home/user/go/pkg/mod',
    ]));
    for (const broad of ['/home/user', '/home/user/.cargo', '/home/user/.npm', '/home/user/.gradle', '/home/user/.m2', '/home/user/.cache', '/usr', '/etc', '/']) {
      expect(locations, broad).not.toContain(broad);
    }
  });

  it('uses Windows paths on Windows', () => {
    const locations = toolchainReadLocations({ home: 'C:\\Users\\user', platform: 'win32' });
    expect(locations).toContain('C:\\Program Files');
    expect(locations).toContain('C:\\Users\\user\\.cargo\\registry');
    expect(locations.some(location => location.startsWith('/'))).toBe(false);
  });
});
