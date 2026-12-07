/**
 * The read-only proof: whether a parsed script can only read.
 *
 * A proven command runs without anyone judging it, so this is an allowlist and
 * every doubt answers "not proven". Not proven is not an accusation: it means a
 * person or a classifier looks at the command, as they would have anyway.
 *
 * What is proved: the script runs only known programs, in forms that neither
 * write a file nor run another program, and every path it names is inside the
 * folders it may read. Paths are compared as written: a link inside the
 * project that points out of it is followed by the program, not by this proof.
 *
 * What is assumed: the shell is bash or a POSIX `sh` (zsh gives some of the
 * same text another meaning), the programs on `PATH` are the real ones, and
 * the repository's own git configuration is trusted. Writes to the folders on
 * `PATH` and to git configuration are reported as sensitive by the assessment.
 */

import * as path from 'node:path';
import { literalValue, type ParsedCommand, type ParsedScript, type Redirect, type Word } from '../parse/model.js';

export interface ReadScope {
  /** Where the command starts. */
  cwd: string;
  home: string;
  /** Folders whose contents the command may read without anyone judging it. */
  readableRoots: readonly string[];
}

export type ReadOnlyProof = { readOnly: true } | { readOnly: false; because: string };

/** The arguments as a checker sees them. A word that is not fully known is a positional placeholder. */
type Check = (args: string[]) => boolean;

/** No option of these programs writes a file or runs a program, so their arguments may be anything. */
const ANY_ARGUMENTS = new Set([
  'cat', 'head', 'tail', 'wc', 'ls', 'pwd', 'echo', 'true', 'false', 'stat', 'du', 'df',
  'basename', 'dirname', 'realpath', 'readlink', 'which', 'type', 'whoami', 'id', 'groups', 'uname', 'nproc',
  'tr', 'cut', 'nl', 'rev', 'tac', 'fold', 'comm', 'cmp', 'diff', 'column', 'md5sum', 'sha1sum', 'sha256sum',
  'sha512sum', 'shasum', 'cksum', 'od', 'hexdump', 'strings', 'seq', 'sleep', 'grep', 'egrep', 'fgrep',
  'uptime', 'arch', 'jq',
]);

const startsWithAny = (arg: string, prefixes: readonly string[]) => prefixes.some(prefix => arg.startsWith(prefix));
/** A short-option cluster (`-nO`) holding one of these letters. */
const clusterHas = (arg: string, letters: string) =>
  /^-[^-]/.test(arg) && [...letters].some(letter => arg.slice(1).includes(letter));
const positionals = (args: string[]) => args.filter(arg => !arg.startsWith('-'));

const GIT_GLOBAL_FLAGS = new Set(['--no-pager', '--no-optional-locks', '--literal-pathspecs', '--no-replace-objects']);
/** Options that write a file or run a configured program, on any subcommand. */
const GIT_UNSAFE_PREFIXES = ['--output', '--ext-diff', '--textconv', '--filters', '--show-signature', '--exec',
  '--upload-pack', '--open-files-in-pager', '--paginate', '--web', '--man', '--info'];
const GIT_LISTING = new Set([
  'status', 'log', 'show', 'diff', 'whatchanged', 'shortlog', 'blame', 'rev-list', 'rev-parse', 'diff-tree',
  'diff-index', 'diff-files', 'ls-files', 'ls-tree', 'cat-file', 'merge-base', 'describe', 'name-rev',
  'for-each-ref', 'show-ref', 'count-objects', 'check-ignore', 'check-attr', 'grep', 'version',
]);
const GIT_LIST_MODE = ['--list', '-l', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at'];
const GIT_BRANCH_FLAGS = new Set([...GIT_LIST_MODE, '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose',
  '--show-current', '--color', '--no-color', '--no-column']);
const GIT_CONFIG_SCOPES = new Set(['--global', '--local', '--system', '--worktree', '--show-origin', '--show-scope', '-z', '--null']);

function gitSubcommand(sub: string, rest: string[]): boolean {
  if (GIT_LISTING.has(sub)) return sub !== 'grep' || !rest.some(arg => clusterHas(arg, 'O'));
  const flags = rest.filter(arg => arg.startsWith('-'));
  const words = positionals(rest);
  switch (sub) {
    case 'branch': {
      const known = flags.every(flag => GIT_BRANCH_FLAGS.has(flag) || startsWithAny(flag, ['--sort=', '--format=', ...GIT_LIST_MODE.map(mode => `${mode}=`)]));
      const listing = flags.some(flag => startsWithAny(flag, GIT_LIST_MODE));
      return known && (words.length === 0 || listing);
    }
    case 'tag':
      return rest.length === 0
        || ((rest[0] === '-l' || rest[0] === '--list')
          && flags.every(flag => flag === '-l' || flag === '--list' || /^-n\d*$/.test(flag) || startsWithAny(flag, ['--sort=', '--format=', '--contains', '--merged', '--no-merged', '--points-at'])));
    case 'remote':
      return rest.length === 0
        || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'))
        || (rest.length === 2 && rest[0] === 'get-url' && !rest[1]!.startsWith('-'));
    case 'stash':
      return rest[0] === 'list' || rest[0] === 'show';
    case 'reflog':
      return words[0] === undefined || words[0] === 'show';
    case 'worktree':
      return rest.length === 1 && rest[0] === 'list';
    case 'config': {
      const others = rest.filter(arg => !GIT_CONFIG_SCOPES.has(arg));
      const [verb, ...operands] = others;
      if (verb === undefined || operands.some(operand => operand.startsWith('-'))) return false;
      if (verb === '--list' || verb === '-l' || verb === 'list') return operands.length === 0;
      if (verb === '--get' || verb === '--get-all' || verb === '--get-regexp' || verb === 'get') return operands.length >= 1 && operands.length <= 2;
      // `git config name` reads; `git config name value` writes.
      return !verb.startsWith('-') && operands.length === 0;
    }
    default:
      return false;
  }
}

const git: Check = (args) => {
  if (args.length === 1 && args[0] === '--version') return true;
  if (args.some(arg => startsWithAny(arg, GIT_UNSAFE_PREFIXES))) return false;
  let index = 0;
  // Any other option before the subcommand changes which repository or configuration is used.
  while (index < args.length && args[index]!.startsWith('-')) {
    if (!GIT_GLOBAL_FLAGS.has(args[index]!)) return false;
    index += 1;
  }
  const sub = args[index];
  return sub !== undefined && gitSubcommand(sub, args.slice(index + 1));
};

const VERSION_FLAGS: Record<string, readonly string[]> = Object.fromEntries([
  ...['node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'npx'].map(tool => [tool, ['--version', '-v']] as const),
  ...['python', 'python3', 'pip', 'pip3', 'cargo', 'rustc', 'rustup', 'uv'].map(tool => [tool, ['--version', '-V']] as const),
  ...['go'].map(tool => [tool, ['version']] as const),
  ...['java', 'ruby', 'gcc', 'cc', 'clang', 'make', 'cmake', 'docker', 'bash', 'zsh', 'curl', 'wget', 'gh', 'rg', 'tar', 'perl', 'php']
    .map(tool => [tool, ['--version']] as const),
]);

function testIsPlain(args: string[]): boolean {
  return !args.some(arg => arg === '-v' || arg === '-R' || (arg !== '[' && /[[$`]/.test(arg)));
}

/** Programs with options that write or run something: only the listed safe forms are proven. */
const CHECKED: Record<string, Check> = {
  git,
  find: args => !args.some(arg => ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(arg)),
  fd: args => !args.some(arg => startsWithAny(arg, ['--exec', '--exec-batch']) || clusterHas(arg, 'xX')),
  rg: args => !args.some(arg => startsWithAny(arg, ['--pre', '--hostname-bin'])),
  // `-o FILE` writes; `--compress-program` runs one. Long options may be abbreviated.
  sort: args => !args.some(arg => clusterHas(arg, 'oT') || startsWithAny(arg, ['--o', '--co', '--t', '--files0'])),
  // The second operand is an output file.
  uniq: args => positionals(args).length <= 1 && !args.some(arg => clusterHas(arg, 'fsw') || arg.startsWith('--')),
  file: args => !args.some(arg => clusterHas(arg, 'C') || arg.startsWith('--c')),
  tree: args => !args.some(arg => clusterHas(arg, 'o') || arg.startsWith('--o')),
  // Printing a line range is the one sed script read here; `w` and `e` in a script write and run.
  sed: args => args.length >= 2 && args[0] === '-n' && /^(\d+|\$)(,(\d+|\$))?p$/.test(args[1]!) && args.slice(2).every(arg => !arg.startsWith('-')),
  // With an operand, `date` and `hostname` set the clock and the name.
  date: args => args.every(arg => arg.startsWith('+') || ['-u', '--utc', '--universal', '-R', '--rfc-email', '-I'].includes(arg) || /^(-I|--iso-8601=|--rfc-3339=)[a-z]+$/.test(arg)),
  hostname: args => args.length === 0,
  // Only into a folder named right here; a bare `cd` or `cd -` goes somewhere else.
  cd: args => args.length === 1 && !args[0]!.startsWith('-'),
  // `-v` and `-R` evaluate an array subscript, which can run a command, and a
  // shell may evaluate the operands of a number comparison the same way.
  test: testIsPlain,
  // `printf -v NAME` assigns a shell variable.
  printf: args => !args[0]?.startsWith('-'),
  command: args => (args[0] === '-v' || args[0] === '-V') && args.slice(1).every(arg => !arg.startsWith('-')),
};

/** Wrappers a proven command may run under. One level only. */
const PLAIN_WRAPPERS = new Set(['timeout', 'time', 'nice', 'stdbuf']);

/** What the proof knows while it walks one script. */
interface Walk {
  script: ParsedScript;
  scope: ReadScope;
}

function isInside(target: string, roots: readonly string[]): boolean {
  const resolved = path.posix.normalize(target);
  return roots.some((root) => {
    const base = path.posix.normalize(root).replace(/\/+$/, '') || '/';
    return resolved === base || resolved.startsWith(base === '/' ? '/' : `${base}/`);
  });
}

/** The loop that gives `name` its values at the point where `scopeIndex` runs, if any. */
function enclosingLoop(walk: Walk, scopeIndex: number, name: string): { values: Word[] } | null {
  for (let index: number | null = scopeIndex; index !== null; index = walk.script.scopes[index]?.parent ?? null) {
    const loop = walk.script.scopes[index]?.loop;
    if (loop?.variable === name) return loop;
  }
  return null;
}

/**
 * Why a word could name something outside the readable folders, or null.
 *
 * Text that is not known here (a variable, the output of a command) could be
 * any path, so only a loop variable is accepted, and its values are checked
 * where the loop is declared. A pattern with a parenthesis is refused: bash
 * reads `*(…)` as a pattern, and zsh reads the same text as a qualifier that
 * can run code.
 */
function pathEscape(word: Word, scopeIndex: number, walk: Walk): string | null {
  let text = '';
  for (const [index, part] of word.parts.entries()) {
    switch (part.kind) {
      case 'literal':
        text += part.value;
        break;
      case 'home':
        if (part.user !== '') return 'it names another home directory';
        text += walk.scope.home;
        break;
      case 'glob':
        if (/[()]/.test(part.pattern)) return 'a pattern is not fully readable';
        text += part.pattern;
        break;
      case 'variable':
        if (!enclosingLoop(walk, scopeIndex, part.name)) return `the value of $${part.name} is not known here`;
        // The loop's words are relative paths (checked at the loop), so this
        // one stays inside unless it is glued onto something else.
        if (index !== 0) return `the value of $${part.name} is not known here`;
        text += 'x';
        break;
      default:
        return 'an argument is not fully readable';
    }
  }
  // `a/../b` is refused outright: where it lands depends on where an earlier `cd` went.
  const segments = text.split('/');
  if (segments.includes('..')) return 'it names a parent folder';
  // `.*` matches `..` in bash, so a pattern can climb out without naming it.
  if (segments.some(segment => segment.startsWith('.') && /[*?[]/.test(segment))) return 'a pattern could match a parent folder';

  // The whole word, and what follows each `=` (`--file=/etc/hosts`).
  const candidates = [text, ...[...text.matchAll(/=/g)].map(match => text.slice(match.index + 1))];
  // An option with a path attached (`-f/etc/hosts`).
  if (/^-[^-]/.test(text) && text.includes('/')) return 'an option carries a path';
  for (const candidate of candidates) {
    if (candidate.startsWith('~')) return 'it names a home directory';
    if (!candidate.startsWith('/')) continue;
    if (candidate === '/dev/null') continue;
    // For a pattern, the folder that holds the first wildcard is what gets read.
    const wildcard = candidate.search(/[*?[]/);
    const fixed = wildcard === -1 ? candidate : candidate.slice(0, candidate.lastIndexOf('/', wildcard) + 1);
    if (!isInside(fixed, walk.scope.readableRoots)) return `${fixed} is outside the folders it may read`;
  }
  return null;
}

/** `[ -f path ]` and `[ a = b ]` with plain operands: the only bracket tests proven. */
const BRACKET_TEST = /^\[\s+(?:!\s+)?(?:-[bcdefghknprstuwxzLNOGS]\s+([\w./+:,@%-]+)|([\w./+:,@%-]+)\s+(?:=|==|!=)\s+([\w./+:,@%-]+))\s+\]$/;

function bracketTestProblem(command: ParsedCommand, walk: Walk): string | null {
  const match = BRACKET_TEST.exec(command.source.trim());
  if (!match) return 'this test is not known to be read-only';
  for (const operand of match.slice(1)) {
    if (operand === undefined) continue;
    const escape = pathEscape({ source: operand, parts: [{ kind: 'literal', value: operand }] }, command.scope, walk);
    if (escape !== null) return escape;
  }
  return null;
}

function redirectProblem(redirect: Redirect, scopeIndex: number, walk: Walk): string | null {
  if (redirect.effect === 'write') return literalValue(redirect.target) === '/dev/null' ? null : 'it writes to a file';
  // A here-string is text handed to the program, not a path; commands inside it are checked on their own.
  if (redirect.effect === 'herestring') {
    for (const part of redirect.target?.parts ?? []) {
      if (part.kind === 'opaque') return 'an argument is not fully readable';
      if (part.kind === 'variable' && !enclosingLoop(walk, scopeIndex, part.name)) return `the value of $${part.name} is not known here`;
    }
    return null;
  }
  if (redirect.heredoc?.expands && redirect.heredoc.body.includes('$')) return 'a here-document expands a value that is not known here';
  return redirect.target ? pathEscape(redirect.target, scopeIndex, walk) : null;
}

/**
 * The word as a checker should read it, or null when it could turn into an
 * option nobody can see: one that starts with a dash and is not fully literal,
 * or one that starts with an expansion (a variable holding `-delete`, a glob
 * matching a file named `--pre=…`).
 */
function checkedArgument(word: Word): string | null {
  const literal = literalValue(word);
  if (literal !== null) return literal;
  const first = word.parts[0];
  if (!first) return '';
  if (first.kind === 'home') return '~';
  if (first.kind !== 'literal' || first.value === '' || first.value.startsWith('-')) return null;
  return first.value;
}

function commandIsReadOnly(command: ParsedCommand, walk: Walk): string | null {
  if (command.assignments.length > 0) return 'it sets a variable';
  for (const redirect of command.redirects) {
    const problem = redirectProblem(redirect, command.scope, walk);
    if (problem !== null) return problem;
  }
  if (!command.name) return null;

  let name = literalValue(command.name);
  // The parser records `[ … ]` without its words, so it is read from its text.
  if (name === '[' && command.args.length === 0) return bracketTestProblem(command, walk);
  let args = command.args;
  if (command.wrapped) {
    const { via } = command.wrapped;
    // `xargs` is not here: it turns whatever arrives on its input into paths.
    const isPlain = via.length === 1 && PLAIN_WRAPPERS.has(via[0]!) && name === via[0];
    if (!isPlain || command.wrapped.open) return `it runs through ${via.join(' ')}`;
    name = literalValue(command.wrapped.name);
    args = command.wrapped.args;
    // An expansion among the wrapper's own words can split into several, and
    // then the command is not the word it appears to be (`timeout $T ls`).
    const ownWords = command.args.slice(0, command.args.length - args.length - 1);
    if (ownWords.some(word => literalValue(word) === null)) return `an argument to ${via[0]} is not known here`;
  }
  // Only bare names are in the tables below: a path (`./ls`) names a file, which may be anything.
  if (name === null) return 'the program it runs is not known';
  for (const word of args) {
    const escape = pathEscape(word, command.scope, walk);
    if (escape !== null) return escape;
  }

  if (ANY_ARGUMENTS.has(name)) return null;
  const check = CHECKED[name];
  const versionFlags = VERSION_FLAGS[name];
  if (!check && !versionFlags) return `${name} is not known to be read-only`;
  const checked = args.map(checkedArgument);
  if (checked.some(arg => arg === null)) return `an argument to ${name} could become an option`;
  const known = checked as string[];
  if (check?.(known)) return null;
  if (versionFlags && known.length === 1 && versionFlags.includes(known[0]!)) return null;
  return `this use of ${name} is not known to be read-only`;
}

/** Decide whether the script is proven to do nothing but read inside the folders it may read. */
export function proveReadOnly(script: ParsedScript, scope: ReadScope): ReadOnlyProof {
  const no = (because: string): ReadOnlyProof => ({ readOnly: false, because });
  if (script.uncertain.length > 0) return no('the command was not fully understood');
  if (script.commands.length === 0) return no('there is no command');
  // A relative path is inside only if the starting folder is.
  if (!isInside(scope.cwd, scope.readableRoots)) return no('it starts outside the folders it may read');

  const walk: Walk = { script, scope };
  for (const [index, current] of script.scopes.entries()) {
    if (current.kind === 'nested-script') return no('it hands a script to another shell');
    if (current.kind === 'function') return no('it defines a function');
    for (const redirect of current.redirects) {
      const problem = redirectProblem(redirect, index, walk);
      if (problem !== null) return no(problem);
    }
    if (!current.loop) continue;
    // A loop variable is an assignment: `for PATH in .` changes which programs run.
    if (!/^[a-z_][a-z0-9_]*$/.test(current.loop.variable)) return no('a loop sets a variable that programs read');
    for (const value of current.loop.values) {
      const problem = pathEscape(value, current.parent ?? index, walk);
      if (problem !== null) return no(problem);
      // A use of the variable must always be a relative path: not absolute, and
      // not empty (`"$d/etc"` with an empty `d` is `/etc`).
      const first = value.parts[0];
      const relative = first !== undefined && first.kind !== 'home' && !(first.kind === 'literal' && /^(\/|$)/.test(first.value));
      if (!relative || literalValue(value) === '') return no('a loop word is not a relative path');
    }
  }
  for (const command of script.commands) {
    const because = commandIsReadOnly(command, walk);
    if (because !== null) return no(because);
  }
  return { readOnly: true };
}
