import { describe, expect, it } from 'vitest';
import { defaultDangerousWriteDenies, defaultSecretReadDenies } from '../../../src/sandbox/policy.js';
import {
  matchCredentialStore,
  matchPersistenceLocation,
  sensitiveLocations,
} from '../../../src/sandbox/sensitive-locations.js';

const posix = (platform: 'linux' | 'darwin') =>
  sensitiveLocations({ home: '/home/u', projectRoots: ['/work/proj'], platform });
const windows = sensitiveLocations({ home: 'C:\\Users\\u', projectRoots: ['C:\\work\\proj'], platform: 'win32' });

describe('sensitive locations', () => {
  it.each([
    '/home/u/.zshrc',
    '/home/u/.zshenv',
    '/home/u/.bash_login',
    '/home/u/.ssh/authorized_keys',
    '/home/u/.config/git/config',
    '/home/u/.local/bin/git',
    '/home/u/.config/systemd/user/x.service',
    '/home/u/.claude/settings.json',
    '/work/proj/.git/hooks/pre-commit',
    '/work/proj/.git/config',
    '/work/proj/.husky/pre-push',
    '/work/proj/.vscode/tasks.json',
    '/work/proj/.envrc',
    '/work/proj/.mcp.json',
    '/usr/local/bin/tool',
  ])('%s is a persistence location', (target) => {
    expect(matchPersistenceLocation(target, posix('linux'))).not.toBeNull();
  });

  it.each([
    '/home/u/.ssh/id_ed25519',
    '/home/u/.ssh',
    '/home/u/.aws/credentials',
    '/home/u/.config/gh/hosts.yml',
    '/home/u/.npmrc',
    '/home/u/.bash_history',
    '/home/u/.password-store/work.gpg',
    '/etc/shadow',
    '/run/secrets/db_password',
  ])('%s is a credential store', (target) => {
    expect(matchCredentialStore(target, posix('linux'))).not.toBeNull();
  });

  it.each([
    '/work/proj/src/index.ts',
    '/work/proj/.git/objects/ab/cdef',
    '/work/proj/.gitignore',
    '/work/proj/.github/workflows/ci.yml',
    '/home/u/notes.txt',
    '/home/u/.zshrc.d-notes/readme',
    '/home/u/.sshx/key',
    '/work/proj/bin/run',
    '/tmp/x',
  ])('%s is neither', (target) => {
    expect(matchPersistenceLocation(target, posix('linux'))).toBeNull();
    expect(matchCredentialStore(target, posix('linux'))).toBeNull();
  });

  it('folds case on macOS and not on Linux', () => {
    expect(matchPersistenceLocation('/home/u/.ZSHRC', posix('darwin'))).not.toBeNull();
    expect(matchPersistenceLocation('/home/u/.ZSHRC', posix('linux'))).toBeNull();
    expect(matchCredentialStore('/home/u/Library/Keychains/login.keychain-db', posix('darwin'))).not.toBeNull();
    expect(matchPersistenceLocation('/home/u/Library/LaunchAgents/x.plist', posix('darwin'))).not.toBeNull();
  });

  it('knows the Windows places, with either slash and any case', () => {
    expect(matchPersistenceLocation('C:\\Users\\u\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1', windows)).not.toBeNull();
    expect(matchPersistenceLocation('c:/users/u/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.lnk', windows)).not.toBeNull();
    expect(matchPersistenceLocation('C:\\work\\proj\\.git\\hooks\\pre-commit', windows)).not.toBeNull();
    expect(matchCredentialStore('C:\\Users\\u\\.ssh\\id_rsa', windows)).not.toBeNull();
    expect(matchCredentialStore('C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data', windows)).not.toBeNull();
    expect(matchCredentialStore('C:\\work\\proj\\src\\app.ts', windows)).toBeNull();
  });

  it('takes the consumer\'s own paths', () => {
    const locations = sensitiveLocations({
      home: '/home/u',
      projectRoots: [],
      platform: 'linux',
      extraPersistence: ['/home/u/.tool'],
      extraCredentials: ['/home/u/.tool/credentials.json'],
    });
    expect(matchPersistenceLocation('/home/u/.tool/config.json', locations)).toBe('/home/u/.tool');
    expect(matchCredentialStore('/home/u/.tool/credentials.json', locations)).toBe('/home/u/.tool/credentials.json');
  });

  // The OS-enforced deny lists must never protect something these lists do not:
  // a path the sandbox denies would otherwise be unprotected with the sandbox off.
  it.each(['linux', 'darwin'] as const)('covers everything the sandbox policy denies (%s)', (platform) => {
    const locations = posix(platform);
    for (const denied of defaultDangerousWriteDenies('/home/u', ['/work/proj'])) {
      expect(matchPersistenceLocation(denied, locations), denied).not.toBeNull();
    }
    for (const denied of defaultSecretReadDenies('/home/u')) {
      expect(matchCredentialStore(denied, locations), denied).not.toBeNull();
    }
  });
});
