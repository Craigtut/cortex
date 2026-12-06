/**
 * The files a command says it will write, read from its parsed words.
 *
 * This is a list of what can be seen, not of everything a command does. A
 * command with no entry here (`python3`, `make`, `apt-get`) makes no claim, so
 * an empty result never means "writes nothing". Callers use the result to add
 * protection (refuse a system directory, raise a concern) and never to grant
 * permission.
 */

import { literalValue, type ParsedCommand, type Redirect, type Word } from '../parse/model.js';
import { commandBaseName, unwrapCommand } from '../parse/wrappers.js';

export type WriteEffect =
  | 'write'
  | 'delete'
  /** A link is created pointing at the target, which later writes can follow. */
  | 'link';

export interface WriteTarget {
  word: Word;
  effect: WriteEffect;
  /** The operation covers everything below the target (`rm -r`, `chmod -R`, `find -delete`). */
  recursive: boolean;
  /** What writes it: the command name or the redirect operator. */
  by: string;
}

/** A target supplied when the command runs (`xargs`), so it cannot be read here. */
const RUNTIME_ARGUMENT: Word = { source: '<arguments from stdin>', parts: [{ kind: 'opaque', source: '<stdin>' }] };

export function isRuntimeArgument(target: WriteTarget): boolean {
  return target.word === RUNTIME_ARGUMENT;
}

interface Scanned {
  operands: Word[];
  /** Option name to its value word (or null for a flag), in the spelling the command used. */
  options: Map<string, Word | null>;
}

/**
 * Split arguments into options and operands. `valued` lists the options whose
 * value is a separate word. An unknown option is taken as a flag, so at worst
 * its value is read as an extra operand: an extra target, never a missed one.
 */
function scan(args: readonly Word[], valued: readonly string[] = []): Scanned {
  const takesValue = new Set(valued);
  const scanned: Scanned = { operands: [], options: new Map() };
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    const arg = literalValue(word);
    if (arg === null || !arg.startsWith('-') || arg === '-') {
      scanned.operands.push(word);
      continue;
    }
    if (arg === '--') {
      scanned.operands.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      if (equals !== -1) {
        scanned.options.set(arg.slice(0, equals), literalWord(arg.slice(equals + 1)));
      } else if (takesValue.has(arg) && index + 1 < args.length) {
        scanned.options.set(arg, args[++index]!);
      } else {
        scanned.options.set(arg, null);
      }
      continue;
    }
    for (let char = 1; char < arg.length; char++) {
      const option = `-${arg[char]}`;
      if (!takesValue.has(option)) {
        scanned.options.set(option, null);
        continue;
      }
      const attached = arg.slice(char + 1);
      if (attached !== '') scanned.options.set(option, literalWord(attached));
      else if (index + 1 < args.length) scanned.options.set(option, args[++index]!);
      break;
    }
  }
  return scanned;
}

function literalWord(value: string): Word {
  return { source: value, parts: [{ kind: 'literal', value }] };
}

const has = (scanned: Scanned, ...names: string[]) => names.some(name => scanned.options.has(name));
const valueOf = (scanned: Scanned, ...names: string[]) => {
  for (const name of names) {
    const value = scanned.options.get(name);
    if (value) return value;
  }
  return null;
};

type Extractor = (args: readonly Word[], add: (word: Word | null | undefined, effect?: WriteEffect, recursive?: boolean) => void) => void;

const all = (valued: readonly string[] = [], effect: WriteEffect = 'write', recursiveFlags: readonly string[] = []): Extractor =>
  (args, add) => {
    const scanned = scan(args, valued);
    const recursive = has(scanned, ...recursiveFlags);
    for (const operand of scanned.operands) add(operand, effect, recursive);
  };

/** `cp`, `install`, `ln`, `rsync`: the last operand, or the directory named by `-t`. */
const destination = (valued: readonly string[]): Extractor => (args, add) => {
  const scanned = scan(args, ['-t', '--target-directory', ...valued]);
  const directory = valueOf(scanned, '-t', '--target-directory');
  if (directory) add(directory);
  else if (scanned.operands.length >= 2) add(scanned.operands.at(-1));
};

const EXTRACTORS: Record<string, Extractor> = {
  rm: all([], 'delete', ['-r', '-R', '--recursive']),
  unlink: all([], 'delete'),
  rmdir: all([], 'delete'),
  shred: all(['-n', '-s', '--iterations', '--size', '--random-source']),
  // Moving a file removes it from where it was, so every operand is written.
  // What is moved is gone from where it was, whole tree included.
  mv: (args, add) => {
    const scanned = scan(args, ['-t', '--target-directory', '-S', '--suffix']);
    const directory = valueOf(scanned, '-t', '--target-directory');
    add(directory);
    const sources = directory || scanned.operands.length < 2 ? scanned.operands : scanned.operands.slice(0, -1);
    for (const source of sources) add(source, 'delete', true);
    if (!directory && scanned.operands.length >= 2) add(scanned.operands.at(-1));
  },
  cp: destination(['-S', '--suffix']),
  rsync: (args, add) => {
    const scanned = scan(args, RSYNC_VALUED);
    if (scanned.operands.length < 2) return;
    // `--delete` removes whatever the destination has that the source lacks: everything, from an empty source.
    const deletes = [...scanned.options.keys()].some(option => /^--(delete|del)(-|$)/.test(option) || option === '--remove-source-files');
    add(scanned.operands.at(-1), deletes ? 'delete' : 'write', deletes);
    if (scanned.options.has('--remove-source-files')) {
      for (const source of scanned.operands.slice(0, -1)) add(source, 'delete', true);
    }
  },
  sort: (args, add) => add(valueOf(scan(args, ['-o', '--output', '-k', '--key', '-t', '--field-separator', '-S',
    '--buffer-size', '-T', '--temporary-directory', '--parallel', '--files0-from']), '-o', '--output')),
  install: (args, add) => {
    const scanned = scan(args, ['-t', '--target-directory', '-m', '--mode', '-o', '--owner', '-g', '--group', '-S', '--suffix']);
    if (has(scanned, '-d', '--directory')) {
      for (const operand of scanned.operands) add(operand);
      return;
    }
    const directory = valueOf(scanned, '-t', '--target-directory');
    if (directory) add(directory);
    else if (scanned.operands.length >= 2) add(scanned.operands.at(-1));
  },
  ln: (args, add) => {
    const scanned = scan(args, ['-t', '--target-directory', '-S', '--suffix']);
    const directory = valueOf(scanned, '-t', '--target-directory');
    const sources = directory || scanned.operands.length < 2 ? scanned.operands : scanned.operands.slice(0, -1);
    if (directory) add(directory);
    else if (scanned.operands.length >= 2) add(scanned.operands.at(-1));
    for (const source of sources) add(source, 'link');
  },
  chmod: (args, add) => {
    const scanned = scan(args, ['--reference']);
    // A mode can look like an option (`chmod -x file`); then every operand is a file.
    const modeAsOption = has(scanned, '-r', '-w', '-x', '-X', '-s', '-t');
    const files = modeAsOption || has(scanned, '--reference') ? scanned.operands : scanned.operands.slice(1);
    for (const file of files) add(file, 'write', has(scanned, '-R', '--recursive'));
  },
  chown: (args, add) => {
    const scanned = scan(args, ['--reference', '--from']);
    const files = has(scanned, '--reference') ? scanned.operands : scanned.operands.slice(1);
    for (const file of files) add(file, 'write', has(scanned, '-R', '--recursive'));
  },
  touch: all(['-d', '--date', '-r', '--reference', '-t']),
  mkdir: all(['-m', '--mode']),
  mkfifo: all(['-m', '--mode']),
  truncate: all(['-s', '--size', '-r', '--reference']),
  tee: all(),
  sed: (args, add) => {
    const scanned = scan(args, ['-e', '--expression', '-f', '--file', '-l', '--line-length']);
    const inPlace = [...scanned.options.keys()].some(option => option === '-i' || option === '--in-place');
    if (!inPlace) return;
    // Without -e or -f, the first operand is the script.
    const files = has(scanned, '-e', '--expression', '-f', '--file') ? scanned.operands : scanned.operands.slice(1);
    for (const file of files) add(file);
  },
  dd: (args, add) => {
    for (const arg of args) {
      const value = literalValue(arg);
      if (value === null) add(arg); // An operand that cannot be read might be `of=`.
      else if (value.startsWith('of=')) add(literalWord(value.slice(3)));
    }
  },
  curl: (args, add) => {
    for (let index = 0; index < args.length; index++) {
      const arg = literalValue(args[index]!);
      if (arg === null) continue;
      const long = /^--(output|output-dir|dump-header|cookie-jar|trace|trace-ascii|libcurl|stderr)(?:=(.*))?$/.exec(arg);
      if (long) add(long[2] !== undefined ? literalWord(long[2]) : args[index + 1]);
      // A short cluster ending in an option that names a file: `-o`, `-sSLo`, `-D`, `-c`.
      else if (/^-[A-Za-z]*[oDc]$/.test(arg)) add(args[index + 1]);
    }
  },
  wget: (args, add) => {
    const scanned = scan(args, ['-O', '--output-document', '-P', '--directory-prefix', '-o', '--output-file',
      '-a', '--append-output']);
    add(valueOf(scanned, '-O', '--output-document'));
    add(valueOf(scanned, '-P', '--directory-prefix'));
    add(valueOf(scanned, '-o', '--output-file'));
    add(valueOf(scanned, '-a', '--append-output'));
  },
  tar: (args, add) => {
    // `tar xzf a.tgz` spells its options without a dash.
    const first = literalValue(args[0] ?? null);
    const bundled = first !== null && /^[A-Za-z]+$/.test(first);
    const scanned = scan(bundled ? [literalWord(`-${first}`), ...args.slice(1)] : args,
      ['-f', '--file', '-C', '--directory', '-T', '--files-from', '-X', '--exclude-from']);
    const creating = has(scanned, '-c', '--create', '-r', '--append', '-u', '--update');
    if (creating) add(valueOf(scanned, '-f', '--file'));
    else if (has(scanned, '-x', '--extract', '--get')) add(valueOf(scanned, '-C', '--directory'));
  },
  unzip: (args, add) => add(valueOf(scan(args, ['-d', '-x', '-P']), '-d')),
  patch: (args, add) => {
    const scanned = scan(args, ['-o', '--output', '-d', '--directory', '-i', '--input', '-p', '--strip']);
    add(valueOf(scanned, '-o', '--output'));
    add(valueOf(scanned, '-d', '--directory'));
  },
  git: (args, add) => {
    const scanned = scan(args, ['-C', '--git-dir', '--work-tree', '-c', '--exec-path', '--namespace']);
    const [subcommand, ...rest] = scanned.operands;
    const name = literalValue(subcommand ?? null);
    if (name === null || GIT_READ_ONLY.has(name)) return;
    add(valueOf(scanned, '-C'));
    add(valueOf(scanned, '--work-tree'));
    add(valueOf(scanned, '--git-dir'));
    if (name === 'clean') {
      // Removes everything git does not track under the paths given, for good.
      // The options written after `clean` are its own, not git's.
      const clean = scan(args.slice(args.indexOf(subcommand!) + 1), ['-e', '--exclude']);
      if (!has(clean, '-f', '--force') || has(clean, '-n', '--dry-run')) return;
      const paths = clean.operands.length > 0 ? clean.operands : [valueOf(scanned, '-C') ?? literalWord('.')];
      for (const path of paths) add(path, 'delete', true);
    }
    if (name === 'rm') {
      // Removes the files from the working tree as well as the index, unless `--cached`.
      const removed = scan(args.slice(args.indexOf(subcommand!) + 1), ['--pathspec-from-file']);
      if (has(removed, '--cached', '-n', '--dry-run')) return;
      for (const path of removed.operands) add(path, 'delete', has(removed, '-r'));
    }
    if (name === 'clone' || name === 'init') {
      const operands = scan(rest, ['-b', '--branch', '-o', '--origin', '--depth', '--reference', '--template',
        '-c', '--config', '-j', '--jobs', '--separate-git-dir', '--initial-branch']).operands;
      // `git clone URL DIR`, `git init DIR`. Without a directory the write is in the cwd.
      add(name === 'clone' ? operands[1] : operands[0]);
    }
  },
  find: (args, add) => {
    // Roots come first; the expression starts at the first `-option`, `(` or `!`.
    const expressionAt = args.findIndex(arg => /^(-|\(|!)/.test(literalValue(arg) ?? ''));
    const roots = expressionAt === -1 ? args : args.slice(0, expressionAt);
    const expression = expressionAt === -1 ? [] : args.slice(expressionAt);
    const texts = expression.map(literalValue);
    for (let index = 0; index < texts.length; index++) {
      if (/^-(fprint|fprint0|fprintf|fls)$/.test(texts[index] ?? '')) add(expression[index + 1]);
    }
    // What happens to each match: deleted, written, or only read.
    let onMatches: WriteEffect | null = texts.includes('-delete') ? 'delete' : null;
    let firstAction = texts.indexOf('-delete');
    for (let index = 0; index < texts.length; index++) {
      if (!FIND_RUNS.has(texts[index] ?? '')) continue;
      if (firstAction === -1 || index < firstAction) firstAction = index;
      let end = index + 1;
      while (end < texts.length && texts[end] !== ';' && texts[end] !== '+') end++;
      const ran = expression.slice(index + 1, end);
      // `-exec sudo rm {} +` runs `rm`.
      const unwrapped = ran[0] ? unwrapCommand(ran[0], ran.slice(1)) : null;
      const [name, ...rest] = unwrapped?.readable && unwrapped.wrapped
        ? [unwrapped.wrapped.name, ...unwrapped.wrapped.args]
        : ran;
      const base = commandBaseName(name ?? null);
      // A shell can do anything with the match; any other unknown command makes no claim.
      if (base !== null && FIND_SHELLS.has(base)) onMatches ??= 'write';
      const extractor = base === null ? undefined : EXTRACTORS[base];
      extractor?.(rest, (word, effect = 'write', recursive = false) => {
        if (!word) return;
        if (word.source !== '{}') add(word, effect, recursive);
        else if (effect === 'delete' || (effect === 'write' && onMatches === null)) onMatches = effect;
      });
      index = end;
    }
    if (onMatches === null) return;
    // With no test narrowing the matches, the action reaches everything under the roots.
    const narrowed = texts.slice(0, firstAction)
      .some(text => text !== null && /^-/.test(text) && !FIND_NOT_A_TEST.has(text));
    for (const root of roots.length > 0 ? roots : [literalWord('.')]) add(root, onMatches, !narrowed);
  },
  perl: (args, add) => {
    const scanned = scan(args, ['-e', '-E', '-I', '-M', '-m', '-x', '-C', '-F']);
    if (!has(scanned, '-i')) return;
    // Without -e, the first operand is the program file.
    for (const file of has(scanned, '-e', '-E') ? scanned.operands : scanned.operands.slice(1)) add(file);
  },
};
EXTRACTORS['chgrp'] = EXTRACTORS['chown']!;
// `7z x archive -o/dir`: the output directory is attached to its option.
for (const name of ['7z', '7za', '7zr']) {
  EXTRACTORS[name] = (args, add) => {
    const texts = args.map(literalValue);
    if (!texts.some(text => text === 'x' || text === 'e')) return;
    const at = texts.findIndex(text => text !== null && /^-o./.test(text));
    if (at !== -1) add(literalWord(texts[at]!.slice(2)));
  };
}
// These replace each file they are given, unless told to write to stdout or only test.
for (const name of ['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz']) {
  EXTRACTORS[name] = (args, add) => {
    const scanned = scan(args, ['-S', '--suffix']);
    if (has(scanned, '-c', '--stdout', '--to-stdout', '-t', '--test', '-l', '--list')) return;
    for (const file of scanned.operands) add(file);
  };
}

const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const FIND_SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh']);

/**
 * `find` words that act or order the walk without choosing which files match.
 * `-type` is here on purpose: `find . -type f -delete` empties the tree.
 */
const FIND_NOT_A_TEST = new Set([
  '-delete', '-depth', '-print', '-print0', '-xdev', '-mount', '-true', '-type', '-mindepth', '-maxdepth',
  '-L', '-H', '-P', '-follow', '-noleaf', '-daystart',
]);

const RSYNC_VALUED = ['-e', '--rsh', '-f', '--filter', '--exclude', '--include', '--files-from', '--exclude-from',
  '--include-from', '--link-dest', '--compare-dest', '--copy-dest', '--log-file', '--partial-dir', '-T', '--temp-dir',
  '--backup-dir', '--suffix', '--chmod', '--chown', '--bwlimit', '--max-size', '--min-size', '--timeout', '--port'];

/** Git subcommands that only read the repository. A `-C` there names nothing written. */
const GIT_READ_ONLY = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'rev-parse', 'rev-list',
  'describe', 'cat-file', 'shortlog', 'reflog', 'whatchanged', 'merge-base', 'name-rev', 'for-each-ref',
]);

function redirectTargets(redirects: readonly Redirect[]): WriteTarget[] {
  return redirects
    .filter(redirect => redirect.effect === 'write' && redirect.target)
    .map(redirect => ({ word: redirect.target!, effect: 'write' as const, recursive: false, by: redirect.operator }));
}

/** Write targets of redirects on a group (`{ …; } > out`, `done > log`). */
export function writeTargetsOfRedirects(redirects: readonly Redirect[]): WriteTarget[] {
  return redirectTargets(redirects);
}

/**
 * `find ROOT … | xargs rm`: the files come from `find`, so the command reaches
 * what `find ROOT … -exec rm {} +` would. Returns the targets of that reading.
 */
export function writeTargetsOfFindFeeding(find: ParsedCommand, consumer: ParsedCommand): WriteTarget[] {
  if (!consumer.wrapped) return [];
  const marker = literalWord('{}');
  const exec = [literalWord('-exec'), consumer.wrapped.name, ...consumer.wrapped.args, marker, literalWord('+')];
  return writeTargetsOf({ ...find, wrapped: null, redirects: [], args: [...find.args, ...exec] });
}

/** The write targets a command names: its redirects, and its operands when the command is known. */
export function writeTargetsOf(command: ParsedCommand): WriteTarget[] {
  const targets = redirectTargets(command.redirects);
  const name = command.wrapped?.name ?? command.name;
  const args = command.wrapped?.args ?? command.args;
  const base = commandBaseName(name);
  const extractor = base === null ? undefined : EXTRACTORS[base];
  if (!base || !extractor) return targets;

  const before = targets.length;
  extractor(args, (word, effect = 'write', recursive = false) => {
    if (word) targets.push({ word, effect, recursive, by: base });
  });
  // `xargs rm`: the files arrive on stdin.
  if (command.wrapped?.open) {
    const effect = targets[before]?.effect ?? (base === 'rm' || base === 'rmdir' || base === 'unlink' ? 'delete' : 'write');
    const recursive = base === 'rm' && has(scan(args), '-r', '-R', '--recursive');
    targets.push({ word: RUNTIME_ARGUMENT, effect, recursive, by: base });
  }
  return targets;
}
