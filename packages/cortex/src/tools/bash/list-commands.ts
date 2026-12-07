/**
 * The commands a shell script would run, for a consumer that matches its own
 * rules against them. Syntax only: it says which commands are in the text,
 * not what any of them does.
 */

import { literalValue, type ParsedCommand, type ParsedScript, type Redirect, type Word } from './parse/model.js';
import { loadBashParser } from './parse/parse-bash.js';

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
   * `/dev/null` is left out.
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
 * List the commands in a script the Bash tool would run.
 *
 * Null where the script's dialect is not read here (Windows, where the Bash
 * tool runs PowerShell), and when the parser cannot be loaded: the caller has
 * no list to match against, which is different from an empty one.
 */
export async function listShellCommands(
  command: string,
  options: ListShellCommandsOptions = {},
): Promise<ShellCommandListing | null> {
  if ((options.platform ?? process.platform) === 'win32') return null;
  let script;
  try {
    script = (await loadBashParser()).parse(command);
  } catch {
    return null;
  }
  return {
    commands: script.commands.map(command => listed(command, script)),
    complete: script.uncertain.length === 0,
  };
}

function listed(command: ParsedCommand, script: ParsedScript): ListedCommand {
  const redirects: Redirect[] = [...command.redirects];
  for (let scope = script.scopes[command.scope]; scope; scope = scope.parent === null ? undefined : script.scopes[scope.parent]) {
    redirects.push(...scope.redirects);
  }
  return {
    source: command.source.trim(),
    words: asWritten(command.name ? [command.name, ...command.args] : []),
    wraps: command.wrapped ? asWritten([command.wrapped.name, ...command.wrapped.args]) : null,
    writes: redirects
      .filter(redirect => redirect.effect === 'write' && redirect.target !== null && literalValue(redirect.target) !== '/dev/null')
      .map(redirect => redirect.target!.source),
  };
}

function asWritten(words: Word[]): string {
  return words.map(word => word.source).join(' ');
}
