/**
 * Path validation for write commands: the paths a command writes, read from
 * its text, and whether each stays inside the working directory.
 */

import * as path from 'node:path';
import * as os from 'node:os';
import {
  isPathSameOrDescendant,
  resolveThroughExistingAncestorSync,
} from '../shared/path-guard.js';
import { isAllowedExternalWriteTarget, isCriticalPathOrDescendant } from '../shared/critical-paths.js';
import type { SafetyCheckResult } from './check-result.js';
import { classifyCommand } from './classify.js';
import {
  extractRedirectionWritePaths,
  removeRedirectionTokens,
  splitOnShellOperators,
  tokenizeShellWords,
} from './shell-text.js';

function collectNonOptionOperands(tokens: string[]): string[] {
  return tokens.filter((token) => token !== '--' && !token.startsWith('-'));
}

function extractTargetDirectoryOption(tokens: string[]): string | null {
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '-t' || token === '--target-directory') {
      return tokens[i + 1] ?? null;
    }
    if (token.startsWith('--target-directory=')) {
      return token.slice('--target-directory='.length);
    }
  }
  return null;
}

function hasSedInPlaceFlag(tokens: string[]): boolean {
  return tokens.slice(1).some((token) => token === '-i' || /^-i.+/.test(token));
}

function extractSedInPlacePaths(tokens: string[]): string[] {
  if (!hasSedInPlaceFlag(tokens)) return [];

  const paths: string[] = [];
  let scriptConsumed = false;

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '--') {
      paths.push(...tokens.slice(i + 1));
      break;
    }
    if (token === '-i' || /^-i.+/.test(token)) continue;
    if (token === '-e' || token === '-f') {
      scriptConsumed = true;
      i++;
      continue;
    }
    if (/^-e.+/.test(token) || /^-f.+/.test(token)) {
      scriptConsumed = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (!scriptConsumed) {
      scriptConsumed = true;
      continue;
    }
    paths.push(token);
  }

  return paths;
}

/**
 * Extract target paths from write/create commands in a single sub-command.
 */
function extractWritePathsFromSingle(singleCommand: string): string[] {
  const rawTokens = tokenizeShellWords(singleCommand);
  const paths = extractRedirectionWritePaths(rawTokens);
  const tokens = removeRedirectionTokens(rawTokens);
  const cmd = (tokens[0] ?? '').toLowerCase();

  if (['rm', 'rmdir', 'touch', 'mkdir'].includes(cmd)) {
    paths.push(...collectNonOptionOperands(tokens.slice(1)));
  } else if (['mv', 'cp'].includes(cmd)) {
    const targetDirectory = extractTargetDirectoryOption(tokens);
    if (targetDirectory) {
      paths.push(targetDirectory);
    } else {
      const operands = collectNonOptionOperands(tokens.slice(1));
      const destination = operands.at(-1);
      if (destination) paths.push(destination);
    }
  } else if (['chmod', 'chown'].includes(cmd)) {
    const operands = collectNonOptionOperands(tokens.slice(1));
    paths.push(...operands.slice(1));
  } else if (cmd === 'tee') {
    paths.push(...collectNonOptionOperands(tokens.slice(1)));
  } else if (cmd === 'sed') {
    paths.push(...extractSedInPlacePaths(tokens));
  }

  return paths;
}

/**
 * Extract target paths from write/create commands.
 * Returns the paths that would be modified by the command.
 * Handles compound commands by extracting paths from all sub-commands.
 */
export function extractWritePaths(command: string): string[] {
  const subCommands = splitOnShellOperators(command);
  const paths: string[] = [];
  for (const sub of subCommands) {
    paths.push(...extractWritePathsFromSingle(sub));
  }
  return paths;
}

const OUTSIDE_WORKING_DIRECTORY_REASON =
  'This command would write outside the working directory. Use a path inside the project.';

/** A leading reference to the home directory: `~`, `$HOME`, `${HOME}`, and PowerShell's `$env:USERPROFILE`. */
const HOME_REFERENCE = process.platform === 'win32'
  ? /^(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME)|\$\{env:(?:USERPROFILE|HOME)\})(?=$|[\\/])/i
  : /^(?:~|\$HOME|\$\{HOME\})(?=$|\/)/;

/**
 * Put a write target where the shell would put it when it starts with a home
 * reference, so `~/.zshrc` is judged as the startup file and not as a folder
 * named `~` in the project. Returns null for the tilde forms that cannot be
 * resolved here (`~other`, `~-`).
 *
 * The tokenizer has already removed quotes, so a quoted `'~/x'`, which the
 * shell would leave alone, is expanded too. That errs toward refusing.
 */
function expandHomeReference(target: string, home: string): string | null {
  const reference = HOME_REFERENCE.exec(target)?.[0];
  if (reference !== undefined) return home + target.slice(reference.length);
  // `~+` is the current directory, which a relative path already means.
  if (/^~\+(?=$|[\\/])/.test(target)) return `.${target.slice(2)}`;
  return target.startsWith('~') ? null : target;
}

/**
 * Validate that write paths are within the allowed working directory.
 */
export function validateWritePaths(
  command: string,
  workingDirectory: string,
  currentCwd: string,
  home: string = os.homedir(),
): SafetyCheckResult {
  const classification = classifyCommand(command);
  if (classification !== 'write' && classification !== 'create') {
    return { allowed: true, classification };
  }

  const writePaths = extractWritePaths(command);
  const resolvedWorkingDirectory = resolveThroughExistingAncestorSync(workingDirectory);
  for (const wp of writePaths) {
    const expanded = expandHomeReference(wp, home);
    if (expanded === null) {
      return { allowed: false, reason: OUTSIDE_WORKING_DIRECTORY_REASON, classification };
    }

    // Resolve relative to current CWD, then resolve symlinks
    const rawResolved = path.resolve(currentCwd, expanded);
    const resolved = resolveThroughExistingAncestorSync(rawResolved);

    // Check critical paths
    if (isCriticalPathOrDescendant(resolved)) {
      return {
        allowed: false,
        reason: 'This command would modify a critical system directory. This cannot be auto-allowed.',
        classification,
      };
    }

    if (isAllowedExternalWriteTarget(resolved)) continue;

    if (!isPathSameOrDescendant(resolved, resolvedWorkingDirectory)) {
      return { allowed: false, reason: OUTSIDE_WORKING_DIRECTORY_REASON, classification };
    }
  }

  return { allowed: true, classification };
}
