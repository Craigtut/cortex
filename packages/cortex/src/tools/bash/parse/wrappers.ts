/**
 * Commands that run another command (`sudo`, `env`, `timeout`, `xargs`, …).
 * Reading past them is what lets `sudo rm -rf x` be judged as `rm`.
 *
 * Each wrapper lists only the options known to be harmless to skip. An option
 * that is not listed, or one that changes where or as what the command runs
 * (`sudo --chdir`, `env -S`), makes the wrapper unreadable; the caller records
 * that the script is not fully understood.
 */

import { literalValue, type Word } from './model.js';

interface WrapperSpec {
  /** Options that take no value. */
  flags?: string[];
  /** Options whose value is the next word, or attached to a short option. */
  valued?: string[];
  /** Words after the options and before the command (`timeout 5 cmd`). */
  positional?: number;
  /** `NAME=value` words may precede the command (`env`). */
  assignments?: boolean;
  /** `-10` style numeric options (`nice`). */
  numeric?: boolean;
  /** Options that make the wrapper report on a command and not run it (`command -v`). */
  inert?: string[];
  /** More arguments are added when the command runs (`xargs`). */
  open?: boolean;
  /** A lone `-` is an option (`env -` clears the environment), before or after `--`. */
  bareDash?: boolean;
}

const WRAPPERS: Record<string, WrapperSpec> = {
  sudo: {
    flags: ['-A', '-b', '-E', '-H', '-n', '-P', '-S', '-k', '-K', '-i', '-s', '--askpass', '--background',
      '--preserve-env', '--set-home', '--non-interactive', '--preserve-groups', '--stdin',
      '--reset-timestamp', '--login', '--shell'],
    valued: ['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '--user', '--group', '--host', '--prompt',
      '--close-from', '--command-timeout', '--role', '--type'],
    inert: ['-l', '-v', '-V', '--list', '--validate', '--version'],
  },
  doas: { flags: ['-n', '-s'], valued: ['-u', '-C'] },
  env: { flags: ['-i', '-0', '--ignore-environment', '--null'], valued: ['-u', '--unset'], assignments: true, bareDash: true },
  nice: { valued: ['-n', '--adjustment'], numeric: true },
  timeout: {
    flags: ['--preserve-status', '--foreground', '-v', '--verbose'],
    valued: ['-s', '--signal', '-k', '--kill-after'],
    positional: 1,
  },
  nohup: {},
  time: { flags: ['-p'] },
  command: { flags: ['-p'], inert: ['-v', '-V'] },
  builtin: {},
  exec: { flags: ['-c', '-l'], valued: ['-a'] },
  stdbuf: { valued: ['-i', '-o', '-e', '--input', '--output', '--error'] },
  ionice: { flags: ['-t', '--ignore'], valued: ['-c', '-n', '--class', '--classdata'] },
  setsid: { flags: ['-w', '-f', '-c', '--wait', '--fork', '--ctty'] },
  // Multi-call binaries: `busybox rm` is `rm`.
  busybox: {},
  toybox: {},
  // Runs its arguments, joined, again and again.
  watch: {
    flags: ['-d', '-t', '-b', '-e', '-g', '-c', '-x', '-p', '-w', '--differences', '--no-title', '--beep',
      '--errexit', '--chgexit', '--color', '--exec', '--precise', '--no-wrap'],
    valued: ['-n', '--interval'],
  },
  strace: {
    flags: ['-f', '-ff', '-c', '-C', '-q', '-qq', '-v', '-y', '-yy', '-r', '-t', '-tt', '-ttt', '-T', '-d', '-i',
      '-k', '-x', '-xx', '-Z', '-z', '-F', '-w', '-D', '-n'],
    valued: ['-e', '-o', '-s', '-u', '-a', '-E', '-I', '-O', '-P', '-S', '-b', '-U', '-X'],
  },
  ltrace: { flags: ['-f', '-c', '-C', '-i', '-L', '-r', '-S', '-t', '-tt', '-T'], valued: ['-e', '-o', '-s', '-u', '-a', '-n', '-l', '-x'] },
  // Paths inside are relative to the new root, but a device or a root wipe is still one.
  chroot: { flags: ['--skip-chdir'], valued: ['--userspec', '--groups'], positional: 1 },
  flock: {
    flags: ['-s', '-x', '-e', '-u', '-n', '-o', '--shared', '--exclusive', '--unlock', '--nonblock', '--close', '--verbose'],
    valued: ['-w', '-E', '--timeout', '--conflict-exit-code'],
    positional: 1,
  },
  caffeinate: { flags: ['-d', '-i', '-m', '-s', '-u'], valued: ['-t', '-w'] },
  parallel: {
    flags: ['-k', '--keep-order', '-0', '--null', '-q', '-X', '-m', '-u', '--ungroup', '--line-buffer', '--lb',
      '--bar', '--eta', '--progress', '--halt-on-error', '--will-cite', '-r', '--no-run-if-empty'],
    valued: ['-j', '--jobs', '-I', '-N', '-n', '--max-args', '-a', '--arg-file', '--colsep', '-C', '--delay',
      '--timeout', '--retries', '--joblog', '--results', '--tmpdir', '--halt'],
    open: true,
  },
  xargs: {
    flags: ['-0', '-r', '-t', '-x', '-p', '-o', '--null', '--no-run-if-empty', '--verbose', '--exit',
      '--interactive', '--open-tty'],
    valued: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '--replace', '--max-args', '--max-procs',
      '--max-lines', '--max-chars', '--delimiter', '--eof', '--arg-file'],
    open: true,
  },
};

const MAX_DEPTH = 8;

export type Unwrapped =
  /** `wrapped` is null when the command is not a wrapper, or the wrapper runs nothing. */
  | { readable: true; wrapped: { name: Word; args: Word[]; via: string[]; open: boolean } | null }
  | { readable: false; detail: string };

/** A command name without its directory: `/usr/bin/sudo` is `sudo`. */
export function commandBaseName(name: Word | null): string | null {
  const value = literalValue(name);
  if (value === null) return null;
  return value.slice(value.lastIndexOf('/') + 1);
}

/** The word lowercased when it is literal. On a case-insensitive file system `RM` runs `rm`. */
export function foldCase(word: Word): Word {
  const value = literalValue(word);
  return value === null || value === value.toLowerCase()
    ? word
    : { source: word.source, parts: [{ kind: 'literal', value: value.toLowerCase() }] };
}

export function unwrapCommand(name: Word, args: Word[], foldNames = false): Unwrapped {
  const via: string[] = [];
  let open = false;
  let current = { name: foldNames ? foldCase(name) : name, args };

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const base = commandBaseName(current.name);
    const spec = base === null ? undefined : WRAPPERS[base];
    if (base === null || !spec) {
      return { readable: true, wrapped: via.length > 0 ? { ...current, via, open } : null };
    }

    const commandAt = skipOptions(base, spec, current.args);
    if (typeof commandAt === 'string') return { readable: false, detail: commandAt };
    if (commandAt === null) return { readable: true, wrapped: null };

    via.push(base);
    open ||= spec.open === true;
    const next = current.args[commandAt]!;
    current = { name: foldNames ? foldCase(next) : next, args: current.args.slice(commandAt + 1) };
  }
  return { readable: false, detail: 'wrappers nested too deeply' };
}

/** The index of the wrapped command's name, null when there is none, or why the options are unreadable. */
function skipOptions(wrapper: string, spec: WrapperSpec, args: Word[]): number | null | string {
  const flags = new Set(spec.flags);
  const valued = new Set(spec.valued);
  const inert = new Set(spec.inert);
  let positional = spec.positional ?? 0;
  let index = 0;

  for (; index < args.length; index++) {
    const arg = literalValue(args[index]!);
    // A word that is not literal cannot be an option we recognise: it is the command.
    if (arg === null) break;
    if (arg === '--') {
      index++;
      while (spec.bareDash && literalValue(args[index] ?? null) === '-') index++;
      break;
    }
    if (arg === '-' && spec.bareDash) continue;
    if (inert.has(arg)) return null;
    if (spec.assignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue;
    if (!arg.startsWith('-') || arg === '-') break;
    if (spec.numeric && /^-\d+$/.test(arg)) continue;

    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const option = equals === -1 ? arg : arg.slice(0, equals);
      if (flags.has(option)) continue;
      if (valued.has(option)) {
        if (equals === -1 && isSplittable(args[++index])) return `${wrapper} ${option} with a value that is not known here`;
        continue;
      }
      return `${wrapper} ${option}`;
    }

    // A cluster of short options: `-nE`, or `-u root` / `-uroot`.
    for (let char = 1; char < arg.length; char++) {
      const option = `-${arg[char]}`;
      if (inert.has(option)) return null;
      if (flags.has(option)) continue;
      if (valued.has(option)) {
        if (char === arg.length - 1 && isSplittable(args[++index])) return `${wrapper} ${option} with a value that is not known here`;
        break;
      }
      return `${wrapper} ${option}`;
    }
  }

  for (; positional > 0 && index < args.length; positional--, index++) {
    if (isSplittable(args[index])) return `${wrapper} with an operand that is not known here`;
  }
  return index < args.length ? index : null;
}

/**
 * A word the wrapper takes as one value, which the shell may split into
 * several: `timeout $T ls` runs `rm` when `T` is `5 rm`. The command it runs
 * is then not the word it appears to be.
 */
function isSplittable(word: Word | undefined): boolean {
  return word !== undefined && literalValue(word) === null;
}
