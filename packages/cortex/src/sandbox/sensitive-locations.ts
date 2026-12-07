/**
 * The places on a machine where an agent's access needs someone's approval
 * whatever else is allowed:
 *
 *  - Persistence locations: a file written here runs later, without anyone
 *    asking (shell startup files, git hooks, login items, editor and agent
 *    config that runs commands).
 *  - Credential stores: keys, tokens and saved logins.
 *
 * These are wider than the sandbox policy's deny lists (`policy.ts`), which
 * the OS enforces with no approval path and so hold only what no ordinary
 * task needs. A consumer applies these lists in its own permission flow, in
 * every sandbox state, and adds its product's own paths through the extras.
 *
 * Purely lexical. Callers resolve links first and pass every form of a path
 * they want checked.
 */

import * as nodePath from 'node:path';

export interface SensitiveLocationOptions {
  home: string;
  projectRoots: readonly string[];
  /** Defaults to the host platform. */
  platform?: NodeJS.Platform;
  /** More persistence locations (absolute), such as the consumer's own config tree. */
  extraPersistence?: readonly string[];
  /** More credential stores (absolute), such as the consumer's own credentials file. */
  extraCredentials?: readonly string[];
  /**
   * The value of `PATH`. Its folders become persistence locations: a file
   * written there is run the next time anything calls a program by that name.
   */
  searchPath?: string;
}

export interface SensitiveLocations {
  /** Absolute paths. A match is the path itself or anything under it. */
  persistence: string[];
  credentials: string[];
  /** Git configuration and hooks are matched anywhere under these, not only at the top. */
  projectRoots: string[];
  platform: NodeJS.Platform;
}

/** Under home, on every platform. */
const HOME_PERSISTENCE = [
  // Shell startup files: the next shell runs them.
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile',
  '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.zlogout',
  '.kshrc', '.cshrc', '.tcshrc', '.config/fish',
  // SSH: who may log in, and commands run on connect.
  '.ssh/authorized_keys', '.ssh/config', '.ssh/rc', '.ssh/environment',
  // Git: hooks, aliases, pagers and credential helpers all run commands.
  '.gitconfig', '.config/git',
  '.ripgreprc',
  // Folders on PATH: a file here shadows a command.
  '.local/bin', 'bin',
  // Agent config that runs commands (hooks, MCP servers).
  '.claude', '.codex',
];

const HOME_PERSISTENCE_BY_PLATFORM: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['Library/LaunchAgents'],
  linux: ['.config/autostart', '.config/systemd/user', '.local/share/systemd/user'],
  win32: [
    'Documents/PowerShell', 'Documents/WindowsPowerShell',
    'AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup',
  ],
};

/** Under each project root. */
const PROJECT_PERSISTENCE = [
  '.git/hooks', '.git/config',
  '.husky', '.envrc', '.vscode', '.claude', '.codex', '.mcp.json',
];

/** Under home, on every platform. */
const HOME_CREDENTIALS = [
  '.ssh', '.aws', '.azure', '.kube', '.gnupg', '.config/gcloud', '.docker/config.json', '.netrc',
  '.npmrc', '.git-credentials', '.config/gh', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json',
  // Other agents' stored logins.
  '.claude/.credentials.json', '.codex/auth.json', '.gemini',
  // Shell history: commands typed with secrets in them.
  '.bash_history', '.zsh_history', '.local/share/fish/fish_history',
];

const HOME_CREDENTIALS_BY_PLATFORM: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: [
    'Library/Keychains',
    'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
    'Library/Application Support/Microsoft Edge', 'Library/Safari', 'Library/Cookies',
  ],
  linux: [
    '.local/share/keyrings', '.password-store',
    '.config/google-chrome', '.config/chromium', '.mozilla',
  ],
  win32: [
    'AppData/Roaming/Microsoft/Credentials', 'AppData/Local/Microsoft/Credentials',
    'AppData/Roaming/Microsoft/Protect',
    'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data',
    'AppData/Roaming/Mozilla/Firefox',
  ],
};

/** Folders on the default PATH that are not system directories: a file here shadows a command for every user. */
const POSIX_PERSISTENCE = ['/usr/local/bin', '/usr/local/sbin', '/opt/homebrew/bin', '/opt/homebrew/sbin'];

/** Absolute credential paths on macOS and Linux. */
const POSIX_CREDENTIALS = ['/etc/shadow', '/etc/gshadow', '/etc/ssl/private', '/run/secrets', '/var/run/secrets'];

function pathFor(platform: NodeJS.Platform): nodePath.PlatformPath {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

/** The sensitive locations for one user and set of project roots. */
export function sensitiveLocations(options: SensitiveLocationOptions): SensitiveLocations {
  const platform = options.platform ?? process.platform;
  const pm = pathFor(platform);
  const under = (base: string, names: readonly string[]) => names.map(name => pm.join(base, ...name.split('/')));
  // macOS and Linux share one list: tools use the same folders on both, and a
  // home directory can be mounted on either.
  const forPlatform = (lists: Partial<Record<NodeJS.Platform, string[]>>) =>
    (platform === 'win32' ? lists.win32 ?? [] : [...(lists.darwin ?? []), ...(lists.linux ?? [])]);
  const homePersistence = [...HOME_PERSISTENCE, ...forPlatform(HOME_PERSISTENCE_BY_PLATFORM)];
  const homeCredentials = [...HOME_CREDENTIALS, ...forPlatform(HOME_CREDENTIALS_BY_PLATFORM)];
  // A relative `PATH` entry is looked up from wherever a command runs; inside a project that is the project.
  const searchFolders = (options.searchPath ?? '').split(pm.delimiter)
    .filter(entry => entry !== '')
    .flatMap(entry => (pm.isAbsolute(entry) ? [entry] : options.projectRoots.map(root => pm.resolve(root, entry))))
    // `.` on PATH would make the whole project a persistence location; nothing useful can be said then.
    .filter(folder => !options.projectRoots.some(root => pm.relative(root, folder) === ''));
  return {
    platform,
    projectRoots: [...options.projectRoots],
    persistence: [
      ...under(options.home, homePersistence),
      ...options.projectRoots.flatMap(root => under(root, PROJECT_PERSISTENCE)),
      ...(platform === 'win32' ? [] : POSIX_PERSISTENCE),
      ...searchFolders,
      ...(options.extraPersistence ?? []),
    ],
    credentials: [
      ...under(options.home, homeCredentials),
      ...(platform === 'win32' ? [] : POSIX_CREDENTIALS),
      ...(options.extraCredentials ?? []),
    ],
  };
}

function matchIn(target: string, list: readonly string[], platform: NodeJS.Platform): string | null {
  const pm = pathFor(platform);
  // macOS and Windows file systems fold case by default.
  const fold = (value: string) => (platform === 'darwin' || platform === 'win32' ? value.toLowerCase() : value);
  const normalized = fold(pm.normalize(target).replace(/(?<=.)[\\/]+$/, ''));
  for (const location of list) {
    const base = fold(pm.normalize(location).replace(/(?<=.)[\\/]+$/, ''));
    if (normalized === base || normalized.startsWith(base + pm.sep)) return location;
  }
  return null;
}

/** The persistence location `target` (absolute) is at or under, or null. */
export function matchPersistenceLocation(target: string, locations: SensitiveLocations): string | null {
  return matchIn(target, locations.persistence, locations.platform) ?? matchRepositoryConfig(target, locations);
}

/** Files in a git directory that name programs git will run. */
const GIT_RUNS = new Set(['hooks', 'config', 'config.worktree', 'attributes']);

/**
 * Git configuration and hooks of any repository under a project root: a nested
 * repository, a submodule, a worktree. Git runs what they name (`core.fsmonitor`,
 * a diff driver, a hook) for commands as plain as `git status`.
 */
function matchRepositoryConfig(target: string, locations: SensitiveLocations): string | null {
  const pm = pathFor(locations.platform);
  const fold = (value: string) => (locations.platform === 'darwin' || locations.platform === 'win32' ? value.toLowerCase() : value);
  const normalized = pm.normalize(target);
  for (const root of locations.projectRoots) {
    const relative = pm.relative(fold(pm.normalize(root)), fold(normalized));
    if (relative === '' || relative.startsWith('..') || pm.isAbsolute(relative)) continue;
    const segments = relative.split(pm.sep);
    const git = segments.indexOf('.git');
    if (git === -1) continue;
    const runs = segments.findIndex((segment, index) => index > git && GIT_RUNS.has(segment));
    if (runs !== -1) return pm.join(root, ...segments.slice(0, runs + 1));
  }
  return null;
}

/** The credential store `target` (absolute) is at or under, or null. */
export function matchCredentialStore(target: string, locations: SensitiveLocations): string | null {
  return matchIn(target, locations.credentials, locations.platform);
}
