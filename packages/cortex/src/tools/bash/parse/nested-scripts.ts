/**
 * Text that a command hands to a shell to run: `bash -c '…'`, a heredoc on a
 * shell's stdin, `eval`. The parser reads it as commands, so the checks see
 * `rm -rf /` inside `bash <<EOF` the same as at the top level.
 */

import { literalValue, type ParsedCommand, type Word } from './model.js';
import { commandBaseName } from './wrappers.js';

/** Shells whose input is read with the bash grammar. */
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh']);
/** Schedulers that run the shell commands they read on stdin, later. */
const SCHEDULERS = new Set(['at', 'batch']);
/** Interpreters that run a program read from stdin when given no script. */
const INTERPRETERS = /^(?:python[\d.]*|node|nodejs|perl|ruby|php|lua|deno|bun)$/;
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const NETCATS = new Set(['nc', 'ncat', 'netcat']);
/** Shell options that take the next word as their value. */
const SHELL_VALUED_OPTIONS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);

export interface NestedScript {
  /** The script text, when it can be read. */
  text: string | null;
  /** Why the text that will run may differ from what was read, or cannot be read at all. */
  dynamic: string | null;
}

/** The script `command` runs through a shell, or null when it runs none. */
export function nestedScriptOf(command: ParsedCommand): NestedScript | null {
  const name = command.wrapped?.name ?? command.name;
  const args = command.wrapped?.args ?? command.args;
  // `$SHELL -c '…'` runs a shell, whichever one it is.
  const base = commandBaseName(name) ?? (isShellVariable(name) ? 'sh' : null);
  if (base === 'eval') return fromEval(args);
  if (base === 'source' || base === '.') {
    // A literal file is a script on disk, like `bash file`. Anything else is produced when the command runs.
    return args.length > 0 && literalValue(args[0]!) === null
      ? { text: null, dynamic: `${base} runs a script produced when the command runs` }
      : null;
  }
  if (base === 'find') return fromFind(args);
  if (base === 'trap') return fromTrap(args);
  if (base !== null && NETCATS.has(base) && args.some(arg => /^-[A-Za-z]*[ec]$/.test(literalValue(arg) ?? '') || literalValue(arg) === '--exec' || literalValue(arg) === '--sh-exec')) {
    return { text: null, dynamic: `${base} hands a program to whoever is at the other end of the connection` };
  }
  if (base !== null && SCHEDULERS.has(base)) return fromScheduler(command, base, args);
  if (base !== null && INTERPRETERS.test(base)) return fromPipeToInterpreter(command, base, args);
  if (base === null || !SHELLS.has(base)) return null;
  return fromShell(command, base, args);
}

function isShellVariable(name: Word | null): boolean {
  return name?.parts.length === 1 && name.parts[0]!.kind === 'variable' && name.parts[0]!.name === 'SHELL';
}

function fromShell(command: ParsedCommand, base: string, args: Word[]): NestedScript | null {
  let readsStdin = false;
  let commandString = false;
  for (let index = 0; index < args.length; index++) {
    const arg = literalValue(args[index]!);
    if (arg === null) return { text: null, dynamic: `${base} is given arguments that cannot be read` };
    if (SHELL_VALUED_OPTIONS.has(arg)) {
      index++;
      continue;
    }
    if (arg === '--' || arg === '-') {
      if (arg === '--' && index + 1 < args.length) return null;
      break;
    }
    if (!/^[-+]/.test(arg)) {
      // With `-c` seen, the first word that is not an option is the script; otherwise it is a script file.
      return commandString ? fromWord(args[index], `${base} -c`) : null;
    }
    if (arg.startsWith('--')) continue;
    if (arg.includes('c')) commandString = true;
    // `-o name` and `-O name` inside a cluster (`-co errexit`) each take the next word.
    index += [...arg].filter(letter => letter === 'o' || letter === 'O').length;
    if (arg.includes('s')) readsStdin = true;
  }

  if (commandString) return { text: null, dynamic: `${base} -c is given no script that can be read` };
  return fromStdin(command, base, readsStdin);
}

/**
 * `at` and `batch` run shell commands later, outside this command and this
 * session. Text piped in from a literal `echo` is read like any script; a job
 * from a file or anywhere else is reported as unread. Listing, showing and
 * removing jobs (`-l`, `-c`, `-r`, `-d`) schedule nothing.
 */
function fromScheduler(command: ParsedCommand, base: string, args: Word[]): NestedScript | null {
  if (args.some(arg => /^-[A-Za-z]*[lcrd]/.test(literalValue(arg) ?? ''))) return null;
  return fromStdin(command, base, true)
    ?? { text: null, dynamic: `${base} schedules commands that are not in the command` };
}

/** `trap 'commands' SIGNAL…`: the text runs when the signal arrives. `trap - INT` and `trap -p` set nothing. */
function fromTrap(args: Word[]): NestedScript | null {
  const first = literalValue(args[0] ?? null);
  if (args.length < 2 || first === '-' || first === '' || (first !== null && /^-[lp]/.test(first))) return null;
  return fromWord(args[first === '--' ? 1 : 0], 'trap');
}

/** `find … -exec sh -c '…' …`: the shell text runs once per match. */
function fromFind(args: Word[]): NestedScript | null {
  for (let index = 0; index < args.length; index++) {
    if (!FIND_RUNS.has(literalValue(args[index]!) ?? '')) continue;
    const run = commandBaseName(args[index + 1] ?? null);
    if (run === null || !SHELLS.has(run)) continue;
    let end = index + 2;
    while (end < args.length && ![';', '+'].includes(literalValue(args[end]!) ?? '')) end++;
    const flag = args.slice(index + 2, end).findIndex(arg => /^-[A-Za-z]*c/.test(literalValue(arg) ?? ''));
    if (flag !== -1) return fromWord(args[index + 2 + flag + 1], `find -exec ${run} -c`);
  }
  return null;
}

/** `curl … | python3`: the program is whatever arrives. A script operand or `-c` means stdin is only data. */
function fromPipeToInterpreter(command: ParsedCommand, base: string, args: Word[]): NestedScript | null {
  if (command.connector !== '|') return null;
  const operands = args.map(literalValue).filter(arg => arg === null || arg === '-' || !arg.startsWith('-'));
  const inline = args.some(arg => /^-[A-Za-z]*[ce]$/.test(literalValue(arg) ?? '') || literalValue(arg) === '-m');
  if (inline || operands.some(arg => arg !== '-')) return null;
  return { text: null, dynamic: `${base} runs a program read from a pipe` };
}

function fromEval(args: Word[]): NestedScript {
  const values = args.map(literalValue);
  if (values.some(value => value === null)) return { text: null, dynamic: 'eval runs text that cannot be read' };
  return { text: values.join(' '), dynamic: null };
}

function fromWord(word: Word | undefined, what: string): NestedScript {
  const text = literalValue(word ?? null);
  return text === null
    ? { text: null, dynamic: `${what} runs text that cannot be read` }
    : { text, dynamic: null };
}

function fromStdin(command: ParsedCommand, shell: string, explicit: boolean): NestedScript | null {
  // The last redirect of stdin is the one the shell reads.
  for (const redirect of [...command.redirects].reverse()) {
    if (redirect.effect === 'heredoc' && redirect.heredoc) {
      const { body, expands } = redirect.heredoc;
      return {
        text: body,
        dynamic: expands && /[$`\\]/.test(body) ? `the heredoc ${shell} runs is expanded before it is run` : null,
      };
    }
    if (redirect.effect === 'herestring') return fromWord(redirect.target ?? undefined, `${shell} <<<`);
    // `< file`: the shell runs a file, which is not text from this command.
    if (redirect.effect === 'read') return null;
  }
  if (command.connector === '|') return { text: null, dynamic: `${shell} reads its script from a pipe` };
  return explicit ? { text: null, dynamic: `${shell} reads a script that is not in the command` } : null;
}
