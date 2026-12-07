/**
 * The critical system directories that Write, Edit and the Bash tool's older
 * Windows checks refuse to write into, and the one path outside the project a
 * Bash write may still name (`/dev/null`).
 */

import * as path from 'node:path';

const UNIX_CRITICAL_PATHS = [
  '/',
  '/usr',
  '/etc',
  '/boot',
  '/sbin',
  '/var',
  '/System',
  '/proc',
  '/sys',
];

const MACOS_CRITICAL_PATHS = [
  path.join(process.env['HOME'] ?? '', 'Library'),
];

const WINDOWS_CRITICAL_PATHS = [
  'C:\\Windows',
  'C:\\Windows\\System32',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
];

/**
 * Check if a target path resolves to a critical system directory.
 */
function getCriticalPaths(): string[] {
  return process.platform === 'win32'
    ? WINDOWS_CRITICAL_PATHS
    : [...UNIX_CRITICAL_PATHS, ...(process.platform === 'darwin' ? MACOS_CRITICAL_PATHS : [])];
}

function normalizePathForSafety(targetPath: string): string {
  return path.resolve(targetPath).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function isCriticalPath(targetPath: string): boolean {
  const normalized = normalizePathForSafety(targetPath);

  for (const cp of getCriticalPaths()) {
    const normalizedCp = normalizePathForSafety(cp);
    if (normalized === normalizedCp || normalized.toLowerCase() === normalizedCp.toLowerCase()) {
      return true;
    }
  }

  // Check for Windows AppData
  if (process.platform === 'win32') {
    const userProfile = process.env['USERPROFILE'];
    if (userProfile) {
      const appDataPath = normalizePathForSafety(path.join(userProfile, 'AppData'));
      if (normalized.toLowerCase().startsWith(appDataPath.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}

export function isCriticalPathOrDescendant(targetPath: string): boolean {
  const normalized = normalizePathForSafety(targetPath);
  const normalizedLower = normalized.toLowerCase();

  for (const cp of getCriticalPaths()) {
    const normalizedCp = normalizePathForSafety(cp);
    const normalizedCpLower = normalizedCp.toLowerCase();

    if (normalizedLower === normalizedCpLower) return true;

    // Do not treat broad system roots as prefixes. For example, macOS temp
    // directories commonly live under /var/folders, and developer tools often
    // live under /usr/local. The exact paths are still critical.
    if (normalizedCp === '' || normalizedCp === '/usr' || normalizedCp === '/var' || /^[A-Za-z]:$/.test(normalizedCp)) continue;

    if (normalizedLower.startsWith(`${normalizedCpLower}/`)) return true;
  }

  if (process.platform === 'win32') {
    const userProfile = process.env['USERPROFILE'];
    if (userProfile) {
      const appDataPath = normalizePathForSafety(path.join(userProfile, 'AppData')).toLowerCase();
      if (normalizedLower === appDataPath || normalizedLower.startsWith(`${appDataPath}/`)) {
        return true;
      }
    }
  }

  return false;
}

export function isAllowedExternalWriteTarget(resolvedPath: string): boolean {
  if (process.platform === 'win32') return false;
  return normalizePathForSafety(resolvedPath) === '/dev/null';
}
