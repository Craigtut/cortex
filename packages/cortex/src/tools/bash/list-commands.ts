/**
 * The commands a shell script would run, for a consumer that matches its own
 * rules against them. Syntax only: it says which commands are in the text,
 * not what any of them does.
 */

import { literalValue, type ParsedCommand, type ParsedScript, type Redirect, type Word } from './parse/model.js';
import { loadBashParser } from './parse/parse-bash.js';
import { loadPowerShellParser } from './parse/parse-powershell.js';

export interface ListedCommand {
  /** The command as written, with the assignments in front of it and without its redirects. */
  source: string;
  /** The program and its arguments as written, joined by single spaces. Empty for a statement that only assigns or redirects. */
  words: string;
  /** What a wrapper such as `sudo`, `env` or `timeout` hands control to, as written. Null when the command is not a wrapper. */
  wraps: string | null;
  /**
   * The files its output is redirected into, as written: its own redirects
   * and those of every group it sits in (`{ …; } > out`, `done >> log`).
   * Discarded output (`/dev/null`; on Windows also `$null` and `NUL`) is left out.
   */
  writes: string[];
}

export interface ShellCommandListing {
  /**
   * Every command found in the script, in source order: each stage of a
   * pipeline, each side of `&&`, and the ones inside substitutions, loops,
   * branches, function bodies and text handed to another shell (`bash -c`,
   * `eval`, a heredoc on a shell's stdin).
   */
  commands: ListedCommand[];
  /** False when part of the script could not be read, so commands may be missing from the list. */
  complete: boolean;
}

export interface ListShellCommandsOptions {
  /** Defaults to the current platform. */
  platform?: NodeJS.Platform;
}

/**
 * List the commands in a script the Bash tool would run: read as bash on
 * macOS and Linux, as PowerShell on Windows (where the Bash tool runs
 * PowerShell, and the cmd text it hands on is read too).
 *
 * Null when the parser cannot be loaded: the caller has no list to match
 * against, which is different from an empty one.
 */
export async function listShellCommands(
  command: string,
  options: ListShellCommandsOptions = {},
): Promise<ShellCommandListing | null> {
  const windows = (options.platform ?? process.platform) === 'win32';
  let script: ParsedScript;
  try {
    script = windows ? (await loadPowerShellParser()).parse(command) : (await loadBashParser()).parse(command);
  } catch {
    return null;
  }
  const discards = windows ? WINDOWS_DISCARDS : POSIX_DISCARDS;
  return {
    commands: script.commands.map(command => listed(command, script, discards)),
    complete: script.uncertain.length === 0,
  };
}

const POSIX_DISCARDS = new Set(['/dev/null']);
/** Compared lower-cased: Windows names are not case-sensitive. */
const WINDOWS_DISCARDS = new Set(['/dev/null', '$null', 'nul']);

function listed(command: ParsedCommand, script: ParsedScript, discards: ReadonlySet<string>): ListedCommand {
  const redirects: Redirect[] = [...command.redirects];
  for (let scope = script.scopes[command.scope]; scope; scope = scope.parent === null ? undefined : script.scopes[scope.parent]) {
    redirects.push(...scope.redirects);
  }
  return {
    source: command.source.trim(),
    words: asWritten(command.name ? [command.name, ...command.args] : []),
    wraps: command.wrapped ? asWritten([command.wrapped.name, ...command.wrapped.args]) : null,
    writes: redirects
      .filter(redirect => redirect.effect === 'write' && redirect.target !== null && !discards.has(discardName(redirect.target)))
      .map(redirect => redirect.target!.source),
  };
}

/** A redirect target as compared with the discard names: its literal value, else as written, lower-cased. */
function discardName(target: Word): string {
  return (literalValue(target) ?? target.source).toLowerCase();
}

function asWritten(words: Word[]): string {
  return words.map(word => word.source).join(' ');
}
