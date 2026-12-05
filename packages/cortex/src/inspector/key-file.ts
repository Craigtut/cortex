/**
 * The inspector's files under ~/.cortex/inspector: the shared key (a
 * credential at rest, read fresh on every dial so first-run creation and
 * rotation need no restart) and the optional config carrying a non-default
 * hub port. Nothing here signals anything; see docs/inspector/security.md.
 */

import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { INSPECTOR_DEFAULT_PORT } from './protocol/version.js';

export interface InspectorPaths {
  dir: string;
  key: string;
  config: string;
  recordings: string;
  store: string;
}

/** Paths under `root` (default `~/.cortex/inspector`). */
export function inspectorPaths(root: string = join(homedir(), '.cortex', 'inspector')): InspectorPaths {
  return {
    dir: root,
    key: join(root, 'key'),
    config: join(root, 'config.json'),
    recordings: join(root, 'recordings'),
    store: join(root, 'store.db'),
  };
}

/** The key, or null when the file is missing, unreadable, or not 32 bytes. */
export function readInspectorKey(paths: InspectorPaths): Buffer | null {
  try {
    const key = Buffer.from(readFileSync(paths.key, 'utf8').trim(), 'base64url');
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

/** Whether the key file exists, without reading it. */
export function inspectorKeyExists(paths: InspectorPaths): boolean {
  try {
    return statSync(paths.key).isFile();
  } catch {
    return false;
  }
}

/**
 * Write a new random key, creating the directory owner-only. Used by the hub
 * on first run and by key rotation. Returns the key.
 */
export function writeInspectorKey(paths: InspectorPaths): Buffer {
  ensureInspectorDir(paths);
  const key = randomBytes(32);
  writeFileSync(paths.key, key.toString('base64url') + '\n', { mode: 0o600 });
  // writeFileSync's mode applies only on create; enforce it on overwrite too.
  chmodSync(paths.key, 0o600);
  return key;
}

/**
 * Why the key file is unsafe to use, or null when it is fine. POSIX only:
 * Windows ignores file modes and the profile directory is the boundary there.
 */
export function insecureKeyReason(paths: InspectorPaths): string | null {
  if (process.platform === 'win32') return null;
  try {
    const mode = statSync(paths.key).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return `${paths.key} is accessible to other users (mode ${mode.toString(8)}); run: chmod 600 ${paths.key}`;
    }
    return null;
  } catch {
    return null;
  }
}

/** Create the inspector directory owner-only if it does not exist. */
export function ensureInspectorDir(paths: InspectorPaths): void {
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
}

export interface InspectorFileConfig {
  port: number;
}

/** The hub port from the config file, or the default. */
export function readInspectorConfig(paths: InspectorPaths): InspectorFileConfig {
  try {
    const parsed = JSON.parse(readFileSync(paths.config, 'utf8')) as { port?: unknown };
    const port = parsed.port;
    if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536) return { port };
  } catch {
    // Missing or malformed: use the default.
  }
  return { port: INSPECTOR_DEFAULT_PORT };
}

/** Write the config file (the hub does this when started with a non-default port). */
export function writeInspectorConfig(paths: InspectorPaths, config: InspectorFileConfig): void {
  ensureInspectorDir(paths);
  writeFileSync(paths.config, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}
