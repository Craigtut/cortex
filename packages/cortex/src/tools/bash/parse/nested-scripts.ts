/**
 * Text that a command hands to a shell to run: `bash -c '…'`, a heredoc on a
 * shell's stdin, `eval`. The parser reads it as commands, so the checks see
 * `rm -rf /` inside `bash <<EOF` the same as at the top level.
 */

import { literalValue, type ParsedCommand, type Word } from './model.js';
import { commandBaseName } from './wrappers.js';

/** Shells whose input is read with the bash grammar. */
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh']);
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
  const base = commandBaseName(name);
  if (base === 'eval') return fromEval(args);
  if (base === null || !SHELLS.has(base)) return null;

  let readsStdin = false;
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
    if (!/^[-+]/.test(arg)) return null; // A script file: the shell runs that, not text from here.
    if (arg.startsWith('--')) continue;
    if (arg.includes('c') && arg.startsWith('-')) return fromWord(args[index + 1], `${base} -c`);
    if (arg.includes('s')) readsStdin = true;
  }

  return fromStdin(command, base, readsStdin);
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
  return explicit ? { text: null, dynamic: `${shell} -s reads a script that is not in the command` } : null;
}
