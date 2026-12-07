/**
 * The paths an in-process file tool call touches, in every form a link could
 * give them. The permission floors check each form, so a workspace link into a
 * protected path cannot look clean lexically.
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { resolveThroughExistingAncestorSync } from '@animus-labs/cortex';

/** Realpath a path if it exists, else return it unchanged (never throws). */
export function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** The path a file tool call targets, or '' when the call carries none. */
export function fileToolTarget(toolArgs: unknown): string {
  const args = toolArgs as Record<string, unknown> | null | undefined;
  return String(args?.['file_path'] ?? args?.['path'] ?? '');
}

/**
 * Symlink-resolved forms of a tool's target path: the lexical resolution plus
 * a fully-followed realpath and an existing-ancestor resolution, to catch a
 * symlinked leaf and a symlinked parent. An in-workspace link file (allowed to
 * create inside the sandbox) pointing at a protected path would look clean
 * lexically while the real access lands on the protected target.
 */
export function resolvedTargetCandidates(target: string, cwd: string): string[] {
  const lexical = resolve(cwd, target);
  return [
    ...new Set([lexical, realpathOrSelf(lexical), resolveThroughExistingAncestorSync(lexical)]),
  ];
}

/**
 * The static (glob-free) prefix directory of an absolute glob pattern: the walk
 * stops at the first segment carrying a glob magic character, so
 * "/home/user/.ssh/**\/*.pub" yields "/home/user/.ssh". Used to project denyRead
 * onto an absolute Glob pattern; a pattern with no magic returns its own path.
 */
function globPatternBase(pattern: string): string {
  const staticSegments: string[] = [];
  for (const seg of pattern.split('/')) {
    if (/[*?[\]{}!()+@]/.test(seg)) break;
    staticSegments.push(seg);
  }
  const base = staticSegments.join('/');
  return base.length > 0 ? base : sep;
}

/**
 * Glob's effective search root: the directory it enumerates. From the args, the
 * explicit `path`, else the base directory of an absolute `pattern`, else the
 * cwd. The tool walks this directory in-process, so it is a read target.
 * TODO(sandbox): a relative pattern that climbs out with "../" segments
 * (e.g. "../../.ssh/*") is not decomposed here; the common cases (explicit
 * path, absolute pattern) are covered, and any climb still resolves against cwd.
 */
export function globSearchRoot(toolArgs: unknown, cwd: string): string {
  const args = toolArgs as Record<string, unknown> | null | undefined;
  const p = args?.['path'];
  if (typeof p === 'string' && p.length > 0) return resolve(cwd, p);
  const pattern = args?.['pattern'];
  if (typeof pattern === 'string' && isAbsolute(pattern)) return globPatternBase(pattern);
  return resolve(cwd);
}

/** Grep's search root: its `path` argument, else the cwd. */
export function grepSearchRoot(toolArgs: unknown, cwd: string): string {
  const args = toolArgs as Record<string, unknown> | null | undefined;
  const p = args?.['path'];
  return typeof p === 'string' && p.length > 0 ? resolve(cwd, p) : resolve(cwd);
}
