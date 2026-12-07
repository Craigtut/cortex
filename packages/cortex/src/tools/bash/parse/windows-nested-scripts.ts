/**
 * Text that a Windows command hands to another interpreter to run:
 * `powershell -Command …`, `pwsh -EncodedCommand …`, `cmd /c …`,
 * `Invoke-Expression …`, `Start-Process …`, and cmd's `if`, `for` and
 * `forfiles`. The parser reads it as commands, so the checks see the
 * `rd /s /q` inside `cmd /c` the same as at the top level.
 *
 * Which commands launch text, and what text, is the floor's knowledge
 * (`windows-launchers.ts`); this module only decides whether the text can be
 * read from the parsed words, and in which dialect.
 */

import { listItems, plainValue, type ParsedCommand, type Uncertainty } from './model.js';
import { commandsLaunchedBy, powershellParameter } from '../windows-launchers.js';

export type WindowsDialect = 'powershell' | 'cmd';

export interface WindowsNestedScripts {
  scripts: Array<{ text: string; dialect: WindowsDialect; cwd?: string }>;
  /** Set when what runs cannot be read, or may differ from what was read. */
  unread: Uncertainty | null;
}

const POWERSHELLS = new Set(['powershell', 'pwsh']);
/** Launchers that take the text they run on a pipe when given none. */
const READS_A_PIPE = new Set(['powershell', 'pwsh', 'cmd', 'iex', 'invoke-expression']);
/** POSIX shells reachable from Windows (WSL, Git for Windows). Their text is not read here. */
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh']);

/** A command name as a launcher is looked up: no directory, no `.exe`, lower case. */
export function launcherVerb(name: string): string {
  return name.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
}

/** The dialect of the text `verb` runs, or null when it runs none. */
function launchedDialect(verb: string, within: WindowsDialect): WindowsDialect | null {
  if (verb === 'cmd' || verb === 'forfiles') return 'cmd';
  if (POWERSHELLS.has(verb) || verb === 'iex' || verb === 'invoke-expression') return 'powershell';
  // A program and its arguments: read as a command line of the shell it is written in.
  if (verb === 'start-process' || verb === 'saps' || verb === 'start') return within;
  if (within === 'cmd' && (verb === 'if' || verb === 'for')) return 'cmd';
  return null;
}

/** The scripts `command` hands to another interpreter, or null when it hands over none. */
export function windowsNestedScriptsOf(command: ParsedCommand, within: WindowsDialect): WindowsNestedScripts | null {
  const name = plainValue(command.wrapped?.name ?? command.name);
  if (name === null) return null;
  const verb = launcherVerb(name);
  const words = (command.wrapped?.args ?? command.args).flatMap(listItems);
  const args = words.map(plainValue);
  const unread = (detail: string): WindowsNestedScripts => ({ scripts: [], unread: { reason: 'dynamic-script', detail } });

  if (verb === 'wsl' && args.some(arg => arg === null || !/^-/.test(arg))) {
    return unread('wsl runs its arguments in a Linux shell, which is not read here');
  }
  if (POSIX_SHELLS.has(verb) && args.some(arg => arg === null || /^-[A-Za-z]*c/.test(arg))) {
    return unread(`${verb} -c runs text in a POSIX shell, which is not read here`);
  }

  const dialect = launchedDialect(verb, within);
  if (dialect === null) return null;
  if (args.some(arg => arg === null)) return unread(`${verb} is given text that is only known when the command runs`);

  const texts = args as string[];
  const launched = commandsLaunchedBy(verb, texts, command.source).filter(script => script.command.trim() !== '-');
  if (launched.length > 0) {
    return {
      scripts: launched.map(script => ({ text: script.command, dialect, ...(script.cwd !== undefined && { cwd: script.cwd }) })),
      unread: null,
    };
  }
  if (command.connector === '|' && READS_A_PIPE.has(verb)) return unread(`${verb} runs text read from a pipe`);
  if (POWERSHELLS.has(verb) && texts.some(text => powershellParameter(text) === 'encodedcommand')) {
    return unread(`${verb} is given an encoded command that cannot be decoded`);
  }
  if (verb === 'if' || verb === 'for') {
    return { scripts: [], unread: { reason: 'unmodelled', detail: `a cmd ${verb} statement that is not read` } };
  }
  return null;
}
