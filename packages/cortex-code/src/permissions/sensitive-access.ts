/**
 * Access to sensitive locations: the places where a written file runs later
 * without anyone asking (persistence locations) and where keys and tokens live
 * (credential stores). Cortex owns the lists (`sensitiveLocations`); this
 * module adds Cortex Code's own files to them and answers, for one tool call,
 * whether it reaches one. The permission flow (`preflight.ts`) decides who
 * approves it.
 *
 * These apply in every sandbox state. With the sandbox on, the OS also denies
 * a shell the narrower policy lists; with it off, this is the only check.
 */

import { join } from 'node:path';
import {
  matchCredentialStore,
  matchPersistenceLocation,
  sensitiveLocations,
  type Concern,
  type SensitiveLocations,
} from '@animus-labs/cortex';
import { credentialsFilePath } from '../config/credentials.js';
import {
  fileToolTarget,
  globSearchRoot,
  grepSearchRoot,
  resolvedTargetCandidates,
} from './tool-targets.js';

export interface SensitiveAccessScope {
  home: string;
  /** The project root, which is also the working directory relative paths resolve against. */
  cwd: string;
}

/**
 * Cortex Code's config trees: the home `.cortex` and the project `.cortex`.
 * They hold config, permission rules, network grants and stored credentials,
 * so the agent may never write them (preflight rung 1b), by any tool.
 */
export function cortexConfigTrees(scope: SensitiveAccessScope): string[] {
  return [join(scope.home, '.cortex'), join(scope.cwd, '.cortex')];
}

/** Cortex Code's own sensitive locations, in the form Cortex takes as extras. */
export function cortexSensitiveExtras(scope: SensitiveAccessScope): {
  extraPersistence: string[];
  extraCredentials: string[];
} {
  return {
    extraPersistence: cortexConfigTrees(scope),
    extraCredentials: [credentialsFilePath(scope.home)],
  };
}

/** Every form of a path a link could give it (Cortex's matchers are lexical). */
function forms(paths: readonly string[], cwd: string): string[] {
  return [...new Set(paths.flatMap(p => resolvedTargetCandidates(p, cwd)))];
}

/** The location lists, once for each form of the home directory. */
function locationsFor(scope: SensitiveAccessScope): SensitiveLocations[] {
  const extras = cortexSensitiveExtras(scope);
  const projectRoots = forms([scope.cwd], scope.cwd);
  const extraPersistence = forms(extras.extraPersistence, scope.cwd);
  const extraCredentials = forms(extras.extraCredentials, scope.cwd);
  const searchPath = process.env['PATH'];
  return forms([scope.home], scope.cwd).map(home =>
    sensitiveLocations({ home, projectRoots, extraPersistence, extraCredentials, ...(searchPath ? { searchPath } : {}) }),
  );
}

type Matcher = (target: string, locations: SensitiveLocations) => string | null;

function anyMatch(candidates: readonly string[], all: readonly SensitiveLocations[], match: Matcher): boolean {
  return candidates.some(candidate => all.some(locations => match(candidate, locations) !== null));
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'UndoEdit']);
/** Edit reads the file to apply its replacement, so it is on both lists. */
const READ_VERBS: Readonly<Record<string, string>> = { Read: 'reads', Edit: 'reads', Glob: 'lists', Grep: 'searches' };

/** The path a reading tool reads, lists or searches, or '' when it carries none. */
function readTarget(toolName: string, toolArgs: unknown, cwd: string): string {
  if (toolName === 'Glob') return globSearchRoot(toolArgs, cwd);
  if (toolName === 'Grep') return grepSearchRoot(toolArgs, cwd);
  return fileToolTarget(toolArgs);
}

/**
 * Why a file tool call needs a person's approval, in plain language: a write
 * to a persistence location, or a read of a credential store. Empty when it
 * reaches neither.
 */
export function sensitiveFileAccess(toolName: string, toolArgs: unknown, scope: SensitiveAccessScope): string[] {
  const verb = READ_VERBS[toolName];
  if (!WRITE_TOOLS.has(toolName) && !verb) return [];
  const notes: string[] = [];
  const all = locationsFor(scope);

  if (WRITE_TOOLS.has(toolName)) {
    const target = fileToolTarget(toolArgs);
    if (target && anyMatch(resolvedTargetCandidates(target, scope.cwd), all, matchPersistenceLocation)) {
      notes.push(
        `It writes to ${target}, a place where a file is run later without asking `
        + '(a shell startup file, a git hook, or config that runs commands).',
      );
    }
  }

  if (verb) {
    const target = readTarget(toolName, toolArgs, scope.cwd);
    if (target && anyMatch(resolvedTargetCandidates(target, scope.cwd), all, matchCredentialStore)) {
      notes.push(`It ${verb} ${target}, which holds keys, tokens or saved logins.`);
    }
  }

  return notes;
}

/** True for a Bash concern about a sensitive location. */
export function isSensitiveConcern(concern: Concern): boolean {
  return concern.kind === 'sensitive-write' || concern.kind === 'credential-access';
}

/**
 * The path of a Bash write into one of Cortex Code's config trees, or null.
 * Such a write is never allowed, like a file tool's (preflight rung 1b).
 */
export function bashConfigTreeWrite(concerns: readonly Concern[], scope: SensitiveAccessScope): string | null {
  if (!concerns.some(concern => concern.kind === 'sensitive-write')) return null;
  const trees: SensitiveLocations = {
    persistence: forms(cortexConfigTrees(scope), scope.cwd),
    credentials: [],
    projectRoots: [],
    platform: process.platform,
  };
  for (const concern of concerns) {
    if (concern.kind === 'sensitive-write' && matchPersistenceLocation(concern.path, trees) !== null) {
      return concern.path;
    }
  }
  return null;
}
