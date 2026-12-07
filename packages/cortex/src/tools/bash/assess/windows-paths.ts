/**
 * How paths behave on Windows, for the assessment: which path a word names,
 * and whether that place is the project, a temp directory, the system, or
 * somewhere else.
 *
 * Every path is brought to one spelling first, because Windows has many for
 * the same file: either slash, any letter case, `\\?\` and `\\.\` prefixes,
 * provider-qualified paths, the administrative shares of the local machine,
 * trailing dots and spaces, and `file:stream`. Registry keys are paths too
 * (`HKLM:\SOFTWARE\…`), since PowerShell writes to them with the same cmdlets.
 * A spelling only the file system can resolve (an 8.3 short name, a drive
 * PowerShell was given at run time) is reported as not resolvable.
 *
 * The system directories come from the machine's environment through the
 * context, with the standard places on `C:` as defaults.
 */

import * as fs from 'node:fs';
import type { WriteLocation } from './locations.js';
import type { AssessContext, PathRules } from './rules.js';

/** Registry hives by every name they go by. */
const HIVES: Record<string, string> = {
  hklm: 'HKLM', hkey_local_machine: 'HKLM',
  hkcu: 'HKCU', hkey_current_user: 'HKCU',
  hkcr: 'HKCR', hkey_classes_root: 'HKCR',
  hku: 'HKU', hkey_users: 'HKU',
  hkcc: 'HKCC', hkey_current_config: 'HKCC',
};
/** Hives that hold the machine's configuration. `HKCU` is the user's own. */
const SYSTEM_HIVES = new Set(['HKLM', 'HKCR', 'HKU', 'HKCC']);
/** PowerShell drives that hold session state, not files: a write there changes nothing on disk. */
const SESSION_DRIVES: Record<string, string> = { env: 'Env', variable: 'Variable', function: 'Function', alias: 'Alias' };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '.']);
/** Device names that are files in every directory: `NUL`, `C:\any\where\nul.txt`. */
const DEVICE_NAME = /^(nul|con|prn|aux|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\.[^\\]*)?$/i;
const DISCARDS = new Set(['NUL', 'CON', 'CONIN$', 'CONOUT$']);
/** An 8.3 short name: `PROGRA~1`. Which directory it stands for is only known to the file system. */
const SHORT_NAME = /^[^\\]{1,6}~\d+(?:\.[^\\]{0,3})?$/;
const PATTERN = /[*?[]/;

const fold = (value: string): string => value.toLowerCase();

/** The canonical form of a registry key written the way `reg.exe` takes it (`HKLM\SOFTWARE\x`), or null. */
export function registryKeyPath(key: string): string | null {
  // `\\machine\HKLM\…` names another machine's registry.
  const local = key.replace(/\//g, '\\').replace(/^\\\\[^\\]+\\/, '');
  const [hive = '', ...rest] = local.split('\\');
  const name = HIVES[fold(hive.replace(/:$/, ''))];
  return name === undefined ? null : `${name}:\\${rest.filter(part => part !== '').join('\\')}`;
}

export function windowsPathRules(context: AssessContext): PathRules {
  const injected = context.realpath;
  // Links can only be followed on a Windows machine, or through the caller's own resolver.
  const resolver = injected ?? (process.platform === 'win32' ? fs.realpathSync.native : null);

  /** The path with its links followed, when the whole of it exists. */
  const resolved = (target: string): string | null => {
    if (!resolver) return null;
    try {
      return resolver(target);
    } catch {
      return null;
    }
  };

  function absolute(text: string, cwd: string | null): string | null {
    let path = text.replace(/\//g, '\\');

    // `Microsoft.PowerShell.Core\FileSystem::C:\x`, `Registry::HKEY_LOCAL_MACHINE\x`.
    const qualified = /^(?:[\w.]+\\)?(\w+)::(.*)$/.exec(path);
    if (qualified) {
      const provider = fold(qualified[1]!);
      if (provider === 'registry') return registryKeyPath(qualified[2]!);
      if (provider !== 'filesystem') return null;
      path = qualified[2]!;
    }

    // `\\?\C:\x` and `\\.\C:\x` are `C:\x`; `\\?\UNC\host\share` is `\\host\share`.
    const device = /^\\\\[?.]\\(.*)$/.exec(path);
    if (device) {
      const rest = device[1]!;
      if (/^UNC\\/i.test(rest)) path = `\\\\${rest.slice(4)}`;
      else if (/^[A-Za-z]:(?:\\|$)/.test(rest)) path = rest;
      else return `\\\\.\\${rest}`;
    }

    if (path.startsWith('\\\\')) {
      const share = /^\\\\([^\\]+)\\([^\\]+)(.*)$/.exec(path);
      if (!share) return null;
      const [, host = '', name = '', rest = ''] = share;
      // The administrative shares of this machine are its drives and its Windows directory.
      if (!LOCAL_HOSTS.has(fold(host))) return path;
      if (/^[A-Za-z]\$$/.test(name)) path = `${name[0]}:${rest === '' ? '\\' : rest}`;
      else if (fold(name) === 'admin$') return `${directories.systemRoot}${rest}`;
      else return path;
    }

    const drive = /^([A-Za-z]):(.*)$/.exec(path);
    if (drive) {
      const letter = drive[1]!.toUpperCase();
      const rest = drive[2]!;
      if (rest.startsWith('\\')) return short(`${letter}:${rest}`);
      // `C:file` is relative to the directory the shell last used on that drive.
      if (cwd === null || !fold(cwd).startsWith(`${fold(letter)}:`)) return null;
      return short(rest === '' ? cwd : `${cwd}\\${rest}`);
    }

    const named = /^([A-Za-z]\w+):(.*)$/.exec(path);
    if (named) {
      const name = fold(named[1]!);
      const rest = named[2]!.replace(/^\\+/, '');
      if (HIVES[name] !== undefined) return `${HIVES[name]}:\\${rest}`;
      if (SESSION_DRIVES[name] !== undefined) return `${SESSION_DRIVES[name]}:\\${rest}`;
      if (name === 'cert') return `Cert:\\${rest}`;
      if (name === 'wsman') return `WSMan:\\${rest}`;
      if (name === 'temp') return `${userTemp}\\${rest}`;
      // Another drive name: one PowerShell was given when it ran. `name:stream` on a file falls through.
      if (named[2] === '' || named[2]!.includes('\\')) return null;
    }

    if (cwd === null) return null;
    if (path.startsWith('\\')) return short(`${rootOf(cwd)}${path}`);
    return short(`${cwd}\\${path}`);
  }

  /**
   * A path with a short name in it stands for whatever the file system says,
   * when that can be asked. The end of the path may not exist yet (a file about
   * to be written), so the longest part that does exist is asked about, and the
   * rest is kept as written unless it holds a short name itself.
   */
  function short(path: string): string | null {
    const parts = path.split('\\');
    if (!parts.some(part => SHORT_NAME.test(part))) return path;
    for (let kept = parts.length; kept > 1; kept--) {
      const rest = parts.slice(kept);
      if (rest.some(part => SHORT_NAME.test(part))) return null;
      const long = resolved(parts.slice(0, kept).join('\\'));
      if (long === null) continue;
      // The resolved name is taken as it comes: asking again would not end if it kept a short name.
      if (long.split(/[\\/]/).some(part => SHORT_NAME.test(part))) return null;
      const base = absolute(long, null);
      return base === null ? null : [base.replace(/\\+$/, ''), ...rest].join('\\');
    }
    return null;
  }

  const normalize = (path: string): string => {
    if (path.startsWith('\\\\.\\')) return path;
    const root = rootOf(path);
    const registry = /^[A-Za-z]\w+:$/.test(root);
    const parts: string[] = [];
    for (const raw of path.slice(root.length).split('\\')) {
      // Win32 drops trailing dots and spaces from a name, and `name:stream` is part of the file `name`.
      const part = registry ? raw : raw.replace(/:.*$/, '').replace(/[. ]+$/, raw === '.' || raw === '..' ? '$&' : '');
      if (part === '' || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    const last = parts.at(-1);
    if (!registry && last !== undefined && DEVICE_NAME.test(last)) return `\\\\.\\${last.replace(/\..*$/, '').toUpperCase()}`;
    return parts.length === 0 ? `${root}\\` : `${root}\\${parts.join('\\')}`;
  };

  const real = (path: string): string => {
    const normal = normalize(path);
    if (!resolver || !/^[A-Za-z]:\\/.test(normal)) return normal;
    // Links in the part that exists are resolved; the part that does not exist yet is kept as written.
    let current = normal.slice(0, 3);
    let exists = true;
    for (const part of normal.slice(3).split('\\').filter(piece => piece !== '')) {
      const next = current.endsWith('\\') ? `${current}${part}` : `${current}\\${part}`;
      const followed: string | null = exists ? resolved(next) : null;
      const known: string | null = followed === null ? null : absolute(followed, null);
      exists = known !== null;
      current = known === null ? next : normalize(known);
    }
    return current;
  };

  const canonical = (path: string): string => normalize(absolute(path, null) ?? path.replace(/\//g, '\\'));
  const isAtOrUnder = (target: string, ancestor: string): boolean => {
    const [inner, outer] = [fold(target), fold(ancestor)];
    return inner === outer || inner.startsWith(outer.endsWith('\\') ? outer : `${outer}\\`);
  };
  const longestMatch = (target: string, roots: readonly string[]): string | null => {
    let best: string | null = null;
    for (const root of roots) {
      if (isAtOrUnder(target, root) && (best === null || root.length > best.length)) best = root;
    }
    return best;
  };

  const directories = {
    systemRoot: canonical(context.windows?.systemRoot ?? 'C:\\Windows'),
    programFiles: canonical(context.windows?.programFiles ?? 'C:\\Program Files'),
    programFilesX86: canonical(context.windows?.programFilesX86 ?? 'C:\\Program Files (x86)'),
    programData: canonical(context.windows?.programData ?? 'C:\\ProgramData'),
  };
  const systemRoots = Object.values(directories);
  const home = canonical(context.home);
  const userTemp = `${home}\\AppData\\Local\\Temp`;
  const homes = [home, real(home)];
  const tempDirs = [userTemp, `${directories.systemRoot}\\Temp`, ...(context.tempDirs ?? []).map(canonical)];
  const roots = context.projectRoots.map(canonical);
  const projectRoots = [...new Set([...roots, ...roots.map(real)])];
  // A home inside a system directory (a service account's profile) is that user's own space.
  const homeIsCarvedOut = !systemRoots.some(root => isAtOrUnder(root, home));

  const classify = (target: string): WriteLocation => {
    // `2>/dev/null`, written out of habit. PowerShell takes it as `\dev\null` on
    // the current drive, which fails unless that folder exists and at worst
    // leaves a file named `null` there. Nothing of value can be overwritten.
    if (/^(?:[A-Za-z]:)?\\dev\\null$/i.test(target)) return 'sink';
    const device = /^\\\\\.\\(.*)$/.exec(target);
    if (device) {
      const name = device[1]!.toUpperCase();
      if (DISCARDS.has(name)) return 'sink';
      // A serial or printer port is not the system; a raw disk or volume is.
      return /^(?:PRN|AUX|COM\d|LPT\d)$/.test(name) ? 'outside' : 'system';
    }
    const drive = /^([A-Za-z]\w+):\\/.exec(target);
    if (drive) {
      const name = drive[1]!;
      if (SESSION_DRIVES[fold(name)] !== undefined) return 'sink';
      if (SYSTEM_HIVES.has(name) || name === 'WSMan') return 'system';
      if (name === 'Cert') return isAtOrUnder(target, 'Cert:\\LocalMachine') ? 'system' : 'outside';
      return 'outside';
    }

    const temp = longestMatch(target, tempDirs);
    const systemRoot = longestMatch(target, systemRoots);
    const inOwnHome = homeIsCarvedOut && !/^[A-Za-z]:\\$/.test(home) && isAtOrUnder(target, home);
    const system = /^[A-Za-z]:\\$/.test(target)
      || (systemRoot !== null && !inOwnHome && (temp === null || temp.length < systemRoot.length));

    // A project below a system directory is still the project. A project root
    // that is a drive root, or contains a system directory, does not make the
    // system writable.
    const project = longestMatch(target, projectRoots);
    if (project !== null) {
      const projectHoldsSystem = systemRoots.some(root => isAtOrUnder(root, project));
      if (!projectHoldsSystem || !system) return 'project';
    }
    if (system) return 'system';
    return temp !== null ? 'temp' : 'outside';
  };

  const reach = (pattern: string): { directory: string; wholeDirectory: boolean } => {
    const text = pattern.replace(/\//g, '\\');
    const slash = text.lastIndexOf('\\', text.search(PATTERN));
    const directory = slash === -1 ? '.' : slash === 0 ? '\\' : text.slice(0, slash);
    return {
      // `C:\*` is matched in the root of the drive, not in the drive's current directory.
      directory: /^[A-Za-z]:$/.test(directory) && slash !== -1 ? `${directory}\\` : directory,
      // PowerShell's `*` takes hidden files too; `*.*` is cmd's spelling of the same.
      wholeDirectory: /^(?:\.?[*?]+|\*\.\*)$/.test(text.slice(slash + 1)),
    };
  };

  return {
    projectRoots,
    startDirectory: canonical(context.cwd),
    absolute,
    normalize,
    real,
    namesAFile: text => /[\\/]/.test(text),
    reach,
    beforePattern: path => (PATTERN.test(path) ? reach(path).directory : path),
    classify,
    isHome: target => homes.some(candidate => fold(candidate) === fold(target)),
    isAtOrUnder,
    parent(target) {
      const root = rootOf(target);
      const cut = target.lastIndexOf('\\');
      return cut <= root.length ? `${root}\\` : target.slice(0, cut);
    },
    persistence: [
      'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
    ],
  };
}

/** The part of an absolute path that is not a directory name: `C:`, `\\host\share`, `HKLM:`, `\\.`. */
function rootOf(path: string): string {
  return /^(?:\\\\[^\\]+\\[^\\]+|[A-Za-z]\w*:|\\\\\.)/.exec(path)?.[0] ?? '';
}
