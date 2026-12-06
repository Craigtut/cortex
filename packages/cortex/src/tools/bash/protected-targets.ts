/**
 * Which paths the catastrophic floor protects, and how a command operand is
 * resolved to one of them.
 *
 * Purely lexical: an operand is expanded, resolved against the working
 * directory and compared as a path, never as a string. A target that cannot
 * be resolved is reported as such; the caller decides what that means.
 */

import * as nodePath from 'node:path';
import { expandBraces, type ShellWord } from './floor-words.js';

type ProtectedCategory = 'filesystem-root' | 'system-directory' | 'home-root' | 'block-device';

/** Top-level POSIX system directories whose recursive destruction is catastrophic. */
const POSIX_SYSTEM_DIRS = [
  '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/opt',
  '/proc', '/root', '/sbin', '/sys', '/usr', '/var',
];

/** macOS root-level system directories. Also applied on linux (harmless there; keeps the floor a superset). */
const DARWIN_SYSTEM_DIRS = [
  '/System', '/Library', '/Applications', '/Users', '/private', '/Network',
  '/cores', '/Volumes',
];

/** Windows well-known system directories (any drive letter), lowercased. */
const WINDOWS_SYSTEM_DIR_NAMES = [
  'windows', 'program files', 'program files (x86)', 'programdata', 'users',
  // Inside Windows: the parts the system cannot start or be repaired without.
  'windows\\system32', 'windows\\syswow64', 'windows\\winsxs', 'windows\\boot',
  'windows\\system32\\config', 'windows\\system32\\drivers',
];

/** Raw block-device paths (writing to these destroys a disk). */
const POSIX_BLOCK_DEVICE_RE =
  /^\/dev\/(sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|loop\d|md\d|disk\d|rdisk\d)/i;

/** Windows raw device namespaces: \\.\PhysicalDrive0, \\?\Volume{guid}. */
export const WINDOWS_DEVICE_RE = /^\\\\[.?][\\/](physicaldrive\d+|volume\{)/i;

/** Windows drive root as a raw operand: C:, C:\, C:/ (any drive). */
export const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]*$/;

/** Windows well-known system directory as a raw operand: C:\Windows etc. */
const WINDOWS_SYSTEM_DIR_RE = new RegExp(
  `^[A-Za-z]:[\\\\/]+(${WINDOWS_SYSTEM_DIR_NAMES
    .map(name => name.replace(/[()]/g, '\\$&').replace(/\\/g, '[\\\\/]+'))
    .join('|')})[\\\\/]*$`,
  'i',
);

// ---------------------------------------------------------------------------
// Target canonicalization + classification
// ---------------------------------------------------------------------------

export interface EvalContext {
  home: string;
  platform: NodeJS.Platform;
  /** Effective cwd at this point in the chain; null once unknown. */
  cwd: string | null;
}

export type TargetEval =
  | { status: 'ok' }
  | { status: 'unresolved'; raw: string }
  | { status: 'protected'; category: ProtectedCategory; target: string; raw: string };

export function pathModFor(platform: NodeJS.Platform): nodePath.PlatformPath {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

export function isDeviceText(text: string): boolean {
  return POSIX_BLOCK_DEVICE_RE.test(text) || WINDOWS_DEVICE_RE.test(text.trim());
}

export function isCaseFold(platform: NodeJS.Platform): boolean {
  // Windows always; macOS filesystems are case-insensitive by default, so
  // `rm -rf /ETC` really would delete /etc there.
  return platform === 'win32' || platform === 'darwin';
}

/** Classify a canonical absolute path (no globs) against the protected sets. */
function classifyCanonical(canonical: string, ec: EvalContext): ProtectedCategory | null {
  const pm = pathModFor(ec.platform);
  const win = ec.platform === 'win32';
  const caseFold = isCaseFold(ec.platform);

  if (isDeviceText(canonical)) return 'block-device';

  let normalized = canonical;
  if (win) {
    normalized = normalized.replace(/^\\\\\?\\/, '');
    normalized = normalized.replace(/([^:\\/])[\\/]+$/, '$1');
  }

  // Filesystem root.
  if (win) {
    if (/^[A-Za-z]:[\\/]$/.test(normalized) || normalized === '\\' || normalized === '/') {
      return 'filesystem-root';
    }
  } else if (normalized === '/') {
    return 'filesystem-root';
  } else {
    // A Windows drive mounted in WSL: `/mnt/c` is the drive root, `/mnt/c/Windows` a system directory.
    const mounted = /^\/mnt\/[a-z](?:\/(.+))?$/.exec(normalized);
    if (mounted) {
      if (mounted[1] === undefined) return 'filesystem-root';
      if (WINDOWS_SYSTEM_DIR_NAMES.includes(mounted[1].toLowerCase().replace(/\//g, '\\'))) return 'system-directory';
    }
  }

  // Home root.
  if (ec.home !== '') {
    const homeNorm = pm.resolve(ec.home);
    const a = caseFold ? normalized.toLowerCase() : normalized;
    const b = caseFold ? homeNorm.toLowerCase() : homeNorm;
    if (a === b) return 'home-root';
  }

  // System directories.
  if (win) {
    const m = /^[A-Za-z]:[\\/](.+)$/.exec(normalized);
    if (m && WINDOWS_SYSTEM_DIR_NAMES.includes(m[1]!.toLowerCase())) return 'system-directory';
  } else {
    for (const dir of [...POSIX_SYSTEM_DIRS, ...DARWIN_SYSTEM_DIRS]) {
      if (caseFold ? normalized.toLowerCase() === dir.toLowerCase() : normalized === dir) {
        return 'system-directory';
      }
    }
  }

  return null;
}

/** Convert a shell glob segment to a RegExp (escaping everything but * and ?). */
function globSegmentToRegExp(segment: string, caseFold: boolean): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, caseFold ? 'i' : '');
}

/**
 * When a delete target's final segment is a glob, check whether the pattern
 * can match a protected name inside its parent directory (`rm -rf /usr*`,
 * `Remove-Item -Recurse C:\Win*`).
 */
function matchProtectedChild(parentDir: string, segment: string, ec: EvalContext): ProtectedCategory | null {
  const pm = pathModFor(ec.platform);
  const win = ec.platform === 'win32';
  const caseFold = isCaseFold(ec.platform);
  const re = globSegmentToRegExp(segment, caseFold);
  const parentNorm = caseFold ? parentDir.toLowerCase() : parentDir;

  if (win) {
    const drive = /^([A-Za-z]:)[\\/]/.exec(parentDir)?.[1];
    if (drive !== undefined) {
      for (const name of WINDOWS_SYSTEM_DIR_NAMES) {
        const full = pm.resolve(`${drive}\\`, name);
        if (pm.dirname(full).toLowerCase() === parentNorm && re.test(pm.basename(full))) return 'system-directory';
      }
    }
  } else if (parentDir === '/') {
    for (const dir of [...POSIX_SYSTEM_DIRS, ...DARWIN_SYSTEM_DIRS]) {
      if (re.test(dir.slice(1))) return 'system-directory';
    }
  }

  if (ec.home !== '') {
    const homeNorm = pm.resolve(ec.home);
    const homeParent = pm.dirname(homeNorm);
    const homeParentNorm = caseFold ? homeParent.toLowerCase() : homeParent;
    if (homeParentNorm === parentNorm && re.test(pm.basename(homeNorm))) return 'home-root';
  }

  return null;
}

/** Evaluate a single operand text (already expanded/dequoted) as a destroy target. */
export function evaluateTargetText(raw: string, ec: EvalContext): TargetEval {
  const win = ec.platform === 'win32';
  // An administrative share is the drive under another name: `\\host\C$\Users` is `C:\Users`.
  const text = win ? raw.trim().replace(/^[\\/]{2}[^\\/]+[\\/]([A-Za-z])\$(?=[\\/]|$)/, '$1:') : raw.trim();
  if (text === '' || text === '-' || text === '--') return { status: 'ok' };
  const pm = pathModFor(ec.platform);
  // An 8.3 short name (`PROGRA~1`) is another spelling of a folder that only the disk can resolve.
  if (win && /(^|[\\/])[^\\/]{1,6}~\d+(\.[^\\/]{0,3})?([\\/]|$)/.test(text)) return { status: 'unresolved', raw: text };

  // xargs -I placeholders and similar are stdin-supplied.
  if (text.includes('{}')) return { status: 'unresolved', raw: text };

  // Raw-text device / Windows-literal checks. Dialect-independent so a
  // PowerShell command examined on a POSIX host is still caught.
  if (isDeviceText(text)) {
    return { status: 'protected', category: 'block-device', target: text, raw: text };
  }
  if (WINDOWS_DRIVE_ROOT_RE.test(text)) {
    return { status: 'protected', category: 'filesystem-root', target: text, raw: text };
  }
  if (WINDOWS_SYSTEM_DIR_RE.test(text)) {
    return { status: 'protected', category: 'system-directory', target: text, raw: text };
  }

  let canonical: string;
  if (pm.isAbsolute(text) || (win && /^[A-Za-z]:/.test(text))) {
    canonical = ec.cwd !== null ? pm.resolve(ec.cwd, text) : pm.resolve(text);
  } else {
    if (ec.cwd === null) return { status: 'unresolved', raw: text };
    canonical = pm.resolve(ec.cwd, text);
  }

  // Peel trailing segments that are entirely glob (`/*`, `~/*`, `dir/**`) or
  // dot-glob (`.*`, which matches `..`): the target is the parent directory.
  while (true) {
    const base = pm.basename(canonical);
    if (/^\.?[*?]+$/.test(base)) {
      const parent = pm.dirname(canonical);
      if (parent === canonical) break;
      canonical = parent;
      continue;
    }
    break;
  }

  // A remaining partial glob in the final segment (`/usr*`) can still expand
  // onto a protected name; match the pattern against protected children.
  const finalSegment = pm.basename(canonical);
  if (/[*?]/.test(finalSegment)) {
    const parent = pm.dirname(canonical);
    const category = matchProtectedChild(parent, finalSegment, ec);
    if (category) return { status: 'protected', category, target: canonical, raw: text };
    return { status: 'ok' }; // bounded glob (build*, *.log): falls to normal flow
  }

  const category = classifyCanonical(canonical, ec);
  if (category) return { status: 'protected', category, target: canonical, raw: text };
  return { status: 'ok' };
}

/** Evaluate a word (unresolved/substitution/brace aware) as a destroy target. */
export function evaluateTargetWord(word: ShellWord, ec: EvalContext): TargetEval {
  if (word.substitution || word.unresolved) {
    return { status: 'unresolved', raw: word.text || '<dynamic>' };
  }
  if (word.brace && word.text.includes('{')) {
    const expanded = expandBraces(word.text);
    if (!expanded) return { status: 'unresolved', raw: word.text };
    for (const item of expanded) {
      const result = evaluateTargetText(item, ec);
      if (result.status !== 'ok') return result;
    }
    return { status: 'ok' };
  }
  return evaluateTargetText(word.text, ec);
}
