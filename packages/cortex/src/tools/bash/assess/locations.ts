/**
 * Where a write lands: in the project, in a temp directory, on a harmless
 * device, in a system directory, or somewhere else outside the project.
 *
 * POSIX paths only (macOS and Linux). Windows keeps the older critical-path
 * list until its PowerShell front end exists; see
 * docs/cortex/command-safety-design.md, "Platforms".
 */

import * as fs from 'node:fs';
import { posix as path } from 'node:path';

export type WriteLocation =
  /** A device that discards or echoes what is written (`/dev/null`, `/dev/stderr`). */
  | 'sink'
  | 'project'
  | 'temp'
  /** A directory the operating system and its services are made of. */
  | 'system'
  /** Anywhere else: the rest of home, other users, mounted volumes. */
  | 'outside';

export interface LocationContext {
  /** Absolute project roots. Writes inside them are the agent's ordinary work. */
  projectRoots: readonly string[];
  /** Temp directories beyond the standard ones (`os.tmpdir()`, `$TMPDIR`). */
  tempDirs?: readonly string[];
  /** macOS file systems fold case by default, so `/ETC` is `/etc` there. */
  caseInsensitive?: boolean;
  /**
   * The user's home. A home inside a system directory (`/root` in a container,
   * `/var/lib/jenkins` for a service account) is that user's own space, not
   * the system.
   */
  home?: string;
}

/**
 * Directories whose contents are the system. A write at or under one is
 * refused, unless a carve-out below or a project root inside it says otherwise.
 *
 * `/var` and `/usr` are listed whole on purpose: package databases, service
 * state, cron spools and logs live there, and an unknown subdirectory is more
 * likely system state than a workspace. The exceptions are named.
 */
const SYSTEM_ROOTS = [
  '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/boot', '/efi',
  '/sys', '/proc', '/dev', '/var', '/run',
  '/root', // the administrator's home: its startup files and keys act for root
  // macOS
  '/System', '/Library', '/cores',
];

/** Inside a system root, but ordinary places to write. Longest match wins. */
const NOT_SYSTEM = [
  '/usr/local', // software a user builds and installs
  '/var/www', '/var/opt', '/var/local', // served and locally managed data
  '/run/user', '/var/run/user', // per-user runtime directories
];

const TEMP_ROOTS = [
  '/tmp', '/var/tmp', '/dev/shm',
  '/var/folders', // macOS per-user temp
];

/**
 * macOS reaches some paths through another name, and a resolved path arrives
 * under that name. Read it under its usual one, so every list above has one
 * spelling: `/etc`, `/var` and `/tmp` are links into `/private`, and the data
 * volume (where `/home` and user files live) is mounted at
 * `/System/Volumes/Data`, which is not part of the system.
 */
function canonical(target: string): string {
  return target
    .replace(/^\/System\/Volumes\/Data(?=\/)/i, '')
    .replace(/^\/private(?=\/(?:etc|var|tmp)(?:\/|$))/i, '');
}

const SINKS = new Set([
  '/dev/null', '/dev/zero', '/dev/full', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty',
  '/dev/random', '/dev/urandom',
]);
const SINK_DIRECTORIES = ['/dev/fd', '/dev/pts', '/proc/self/fd'];

function isAtOrUnder(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function longestMatch(target: string, roots: readonly string[]): string | null {
  let best: string | null = null;
  for (const root of roots) {
    if (isAtOrUnder(target, root) && (best === null || root.length > best.length)) best = root;
  }
  return best;
}

/** Classify an absolute, already-resolved path. */
export function classifyLocation(target: string, context: LocationContext): WriteLocation {
  const fold = (value: string) => canonical(context.caseInsensitive ? value.toLowerCase() : value);
  const normalized = fold(path.normalize(target).replace(/(?<=.)\/+$/, ''));
  const roots = (list: readonly string[]) => list.map(fold);

  if (SINKS.has(normalized) || longestMatch(normalized, roots(SINK_DIRECTORIES))) return 'sink';

  const temp = longestMatch(normalized, [...roots(TEMP_ROOTS), ...roots(context.tempDirs ?? [])]);
  const systemRoot = longestMatch(normalized, roots(SYSTEM_ROOTS));
  const carveOut = longestMatch(normalized, roots(NOT_SYSTEM));
  const home = context.home === undefined ? null : fold(path.normalize(context.home).replace(/(?<=.)\/+$/, ''));
  // Home is a carve-out when it sits inside a system directory, or is `/root` itself.
  const inOwnHome = home !== null && home !== '/' && isAtOrUnder(normalized, home)
    && !roots(SYSTEM_ROOTS).some(root => root !== '/root' && isAtOrUnder(root, home));
  const system = normalized === '/'
    || (systemRoot !== null && !inOwnHome && (carveOut === null || carveOut.length < systemRoot.length)
      && (temp === null || temp.length < systemRoot.length));

  // A project checked out below a system root (`/usr/src/app`, `/var/lib/app`)
  // is still the project. A project root that IS a system root, or contains
  // one (`/`, `/etc`), does not make the system writable.
  const project = longestMatch(normalized, roots(context.projectRoots));
  if (project !== null) {
    const projectIsSystemRoot = project === '/' || roots(SYSTEM_ROOTS).some(root => isAtOrUnder(root, project));
    if (!projectIsSystemRoot || !system) return 'project';
  }

  if (system) return 'system';
  if (temp !== null) return 'temp';
  return 'outside';
}

/**
 * Follow a path the way the kernel would: links in the part that exists are
 * resolved one component at a time, so `link/../x` lands beside the link's
 * target and not beside the link. The part that does not exist yet is kept as
 * written. `target` must be absolute; it need not be normalized.
 */
export function resolveWritePath(target: string, realpath: (p: string) => string = fs.realpathSync): string {
  let current = '/';
  let exists = true;
  for (const component of target.split('/')) {
    if (component === '' || component === '.') continue;
    if (component === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, component);
    if (!exists) {
      current = next;
      continue;
    }
    try {
      current = realpath(next);
    } catch {
      exists = false;
      current = next;
    }
  }
  return current;
}
