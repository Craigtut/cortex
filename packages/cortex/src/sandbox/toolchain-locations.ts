/**
 * Where development tools keep code that was installed or downloaded:
 * compiler headers, system libraries, language runtimes, package caches.
 *
 * Reading there tells nothing about the person, so a consumer with no sandbox
 * to gate reads can let them run without asking. The list is for reads only,
 * and no entry is, holds, or sits inside a credential store (a test checks
 * this against `sensitiveLocations`). It is a convenience, not a boundary:
 * a location missing from it just means someone is asked.
 */

import * as nodePath from 'node:path';

export interface ToolchainLocationOptions {
  home: string;
  /** Defaults to the current platform. */
  platform?: NodeJS.Platform;
}

/** Installed software on macOS and Linux. */
const POSIX_SYSTEM = [
  '/bin', '/sbin', '/lib', '/lib64',
  '/usr/bin', '/usr/sbin', '/usr/include', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share',
  '/usr/local/include', '/usr/local/lib', '/usr/local/share', '/usr/local/Cellar', '/usr/local/opt',
  '/opt/homebrew/Cellar', '/opt/homebrew/opt', '/opt/homebrew/include', '/opt/homebrew/lib', '/opt/homebrew/share',
  '/Library/Developer', '/Applications/Xcode.app', '/nix/store',
];

const WINDOWS_SYSTEM = ['C:\\Program Files', 'C:\\Program Files (x86)'];

/** Under home, on every platform: runtimes and package caches, never a tool's own config or login. */
const HOME_TOOLCHAINS = [
  '.cargo/registry', '.cargo/git', '.rustup',
  '.npm/_cacache', '.nvm/versions', '.bun/install/cache',
  '.pyenv/versions', '.rbenv/versions', '.sdkman/candidates',
  '.m2/repository', '.gradle/caches', '.gradle/wrapper',
  'go/pkg/mod', '.local/lib', '.local/share/pnpm',
  '.cache/pip', '.cache/uv', '.cache/go-build', '.cache/yarn', '.cache/pnpm', '.cache/pre-commit',
];

const HOME_TOOLCHAINS_BY_PLATFORM: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    'Library/Caches/pip', 'Library/Caches/Homebrew', 'Library/Caches/go-build',
    'Library/Caches/Yarn', 'Library/Caches/pnpm', 'Library/pnpm', 'Library/Python',
  ],
  win32: [
    'AppData/Local/pip/Cache', 'AppData/Local/npm-cache', 'AppData/Local/pnpm',
    'AppData/Local/Programs/Python', 'scoop/apps',
  ],
};

/** The folders whose contents are installed or downloaded code, for one user. Each covers everything below it. */
export function toolchainReadLocations(options: ToolchainLocationOptions): string[] {
  const platform = options.platform ?? process.platform;
  const pm = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const under = (names: readonly string[]) => names.map(name => pm.join(options.home, ...name.split('/')));
  return [
    ...(platform === 'win32' ? WINDOWS_SYSTEM : POSIX_SYSTEM),
    ...under(HOME_TOOLCHAINS),
    ...under(HOME_TOOLCHAINS_BY_PLATFORM[platform] ?? []),
  ];
}
