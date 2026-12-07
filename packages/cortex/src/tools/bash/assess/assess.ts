/**
 * Assess a shell command before it runs: is it refused outright, and what
 * should whoever approves it know?
 *
 * An assessment adds protection and never grants permission. No concerns means
 * "nothing found by these checks", not "safe": a program can do anything once
 * it runs, and containing that is the sandbox's job. The consumer's permission
 * flow decides who judges a command; this only tells it what was seen.
 *
 * POSIX shells only. See docs/cortex/command-safety-design.md.
 */

import { posix as path } from 'node:path';
import { classifyDestroyTarget, findCatastrophicCommand } from '../catastrophic.js';
import { literalValue, type ParsedCommand, type ParsedScript, type Word } from '../parse/model.js';
import type { BashParser } from '../parse/parse-bash.js';
import { commandBaseName } from '../parse/wrappers.js';
import {
  matchCredentialStore,
  matchPersistenceLocation,
  sensitiveLocations,
  type SensitiveLocations,
} from '../../../sandbox/sensitive-locations.js';
import { classifyLocation, resolveWritePath, type LocationContext } from './locations.js';
import {
  isRuntimeArgument,
  writeTargetsOf,
  writeTargetsOfFindFeeding,
  writeTargetsOfRedirects,
  type WriteTarget,
} from './write-targets.js';

export interface AssessContext {
  /** The shell's working directory when the command starts. */
  cwd: string;
  /** Where the agent's ordinary work happens. */
  projectRoots: readonly string[];
  home: string;
  /** Temp directories beyond the standard ones (`os.tmpdir()`). */
  tempDirs?: readonly string[];
  platform?: NodeJS.Platform;
  /** Resolves links; replaceable so tests need no real files. */
  realpath?: (target: string) => string;
  /** Persistence locations beyond the built-in list, such as the consumer's own config tree. */
  extraPersistence?: readonly string[];
  /** Credential stores beyond the built-in list, such as the consumer's own credentials file. */
  extraCredentials?: readonly string[];
  /** The value of `PATH`. A write into one of its folders is reported as a sensitive write. */
  searchPath?: string;
}

export type Concern = (
  /** The command could not be fully read, so the other checks may have missed something. */
  | { kind: 'uncertain'; detail: string }
  | { kind: 'write-outside-project'; path: string; by: string }
  /** A write whose target depends on something only known when the command runs. */
  | { kind: 'unresolved-write-target'; target: string; by: string }
  | { kind: 'link-outside-project'; path: string }
  /** A destructive command whose target cannot be worked out. */
  | { kind: 'destructive-unresolved-target'; detail: string }
  /** Recursive deletion of a project root, a folder above it, or a top-level folder in home. */
  | { kind: 'deletes-project'; path: string }
  | { kind: 'elevated'; via: string }
  /** A write to a place where a file runs later without asking: a shell startup file, a git hook. */
  | { kind: 'sensitive-write'; path: string; by: string }
  /** The command names a credential store: SSH keys, cloud tokens, a keychain. */
  | { kind: 'credential-access'; path: string }
) & {
  /** Only a person may approve this; a classifier's allow is not enough. */
  humanOnly: boolean;
};

export interface CommandAssessment {
  /** Set when the command is on the floor. Final: no mode, rule or approval overrides it. */
  refusal: { category: string; reason: string } | null;
  concerns: Concern[];
  humanOnly: boolean;
  /**
   * True when the command is proven to do nothing but read inside the project
   * and temp folders (see `proveReadOnly`). Absent or false means not proven,
   * which is no finding against the command: someone still has to judge it.
   */
  readOnly?: boolean;
}

/** Scopes whose changes to the working directory and variables stay inside them. */
const ISOLATED = new Set(['subshell', 'substitution', 'pipeline-stage', 'nested-script']);
/** Builtins that change variables or the directory in ways not followed here. */
const REWRITES_STATE = new Set(['eval', 'source', '.', 'read', 'mapfile', 'readarray', 'getopts', 'unset', 'let']);
const RUNS_IN_THIS_SHELL = new Set(['eval', 'source', '.']);
const DECLARES = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const SPECIAL_VARIABLES = new Set(['HOME', 'PWD', 'OLDPWD', 'CDPATH', 'IFS']);
/** Commands that write their input out unchanged and never run it. */
const COPIES_STDIN = new Set(['cat', 'tee']);
/** Commands that run the file named by their first operand. */
const RUNS_A_FILE = /^(?:sh|bash|dash|ash|ksh|zsh|source|\.|python[\d.]*|node|perl|ruby|php)$/;
/** Variables whose value a program runs as a command line. */
const COMMAND_VARIABLES = new Set([
  'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_ASKPASS',
  'PAGER', 'MANPAGER', 'EDITOR', 'VISUAL', 'PROMPT_COMMAND', 'RSYNC_RSH', 'LESSOPEN',
]);
const MAX_VALUES = 64;

type Values = string[] | null;
type Expansion =
  | { known: true; values: Array<{ value: string; pattern: boolean }> }
  | { known: false; emptied: string };

export function assessParsedCommand(command: string, script: ParsedScript, context: AssessContext): CommandAssessment {
  return new Assessment(command, script, context).run();
}

/** Assess with a loaded parser. */
export function assessCommandWith(parser: BashParser, command: string, context: AssessContext): CommandAssessment {
  // macOS resolves command names without regard to case: `RM` runs `rm`.
  const foldCommandNames = (context.platform ?? process.platform) === 'darwin';
  return assessParsedCommand(command, parser.parse(command, { foldCommandNames }), context);
}

/**
 * The assessment when the parser itself is unavailable. The floor still reads
 * the raw text; everything else is unknown, so a person has to decide.
 */
export function assessWithoutParser(command: string, context: AssessContext, cause: string): CommandAssessment {
  const finding = findCatastrophicCommand(command, context);
  return {
    refusal: finding && finding.category !== 'unresolved-target'
      ? { category: finding.category, reason: finding.reason }
      : null,
    concerns: [{ kind: 'uncertain', detail: `the command parser is unavailable (${cause})`, humanOnly: true }],
    humanOnly: true,
  };
}

class Assessment {
  private refusal: CommandAssessment['refusal'] = null;
  private readonly concerns = new Map<string, Concern>();
  private readonly cwds = new Map<number, Values>();
  private readonly variables = new Map<number, Map<string, Values>>();
  private readonly entered = new Set<number>();
  /** Resolved paths this script downloads to (`curl -o`, `wget -O`). */
  private readonly downloaded = new Set<string>();
  /** Resolved paths this script writes a heredoc to, with the text written. */
  private readonly written = new Map<string, string>();
  /** `CDPATH` is set somewhere in the script, so a relative `cd` may land elsewhere. */
  private readonly cdpathSet: boolean;
  private readonly locations: LocationContext;
  private readonly sensitive: SensitiveLocations;
  private readonly realpath: ((target: string) => string) | undefined;
  /** False once something in the script may have changed variables behind our back. */
  private readonly variablesKnown: boolean;
  private readonly homeKnown: boolean;

  constructor(
    private readonly command: string,
    private readonly script: ParsedScript,
    private readonly context: AssessContext,
  ) {
    this.realpath = context.realpath;
    const roots = context.projectRoots.map(root => path.resolve(root));
    this.locations = {
      // A root reached through a link is the project under either name.
      projectRoots: [...new Set([...roots, ...roots.map(root => resolveWritePath(root, this.realpath))])],
      tempDirs: context.tempDirs ?? [],
      caseInsensitive: (context.platform ?? process.platform) === 'darwin',
      home: context.home,
    };

    this.sensitive = sensitiveLocations({
      home: context.home,
      projectRoots: this.locations.projectRoots,
      platform: context.platform ?? process.platform,
      ...(context.extraPersistence && { extraPersistence: context.extraPersistence }),
      ...(context.extraCredentials && { extraCredentials: context.extraCredentials }),
      ...(context.searchPath && { searchPath: context.searchPath }),
    });

    const names = script.commands.map(effectiveBase);
    const assigned = script.commands.flatMap(command => command.assignments.map(assignment => assignment.name));
    this.variablesKnown = !names.some(name => name !== null && REWRITES_STATE.has(name))
      && !assigned.some(name => SPECIAL_VARIABLES.has(name))
      && !script.commands.some(command => effectiveBase(command) === 'printf' && argumentValues(command).includes('-v'));
    this.cdpathSet = assigned.includes('CDPATH');
    this.homeKnown = !assigned.includes('HOME') && !names.some(name => name !== null && RUNS_IN_THIS_SHELL.has(name));
    this.cwds.set(0, [path.resolve(context.cwd)]);
  }

  run(): CommandAssessment {
    for (const uncertainty of this.script.uncertain) {
      this.concern({ kind: 'uncertain', detail: describeUncertainty(uncertainty.reason, uncertainty.detail), humanOnly: false });
    }
    this.floor(this.floorView(this.command, 0), this.context.cwd);

    let previous: ParsedCommand | null = null;
    for (const command of this.script.commands) {
      this.enter(command.scope);
      const via = command.wrapped?.via.find(wrapper => wrapper === 'sudo' || wrapper === 'doas');
      if (via) this.concern({ kind: 'elevated', via, humanOnly: false });
      const named = this.withReadableName(command);
      this.floorOnParsed(named);
      this.noteCredentialAccess(named);
      this.floorOnCommandVariables(named);
      this.noteRunsOwnFile(named);
      this.noteWrittenScript(named);
      // `find ROOT … | xargs rm`: the arguments are what find hands over, so judge those.
      const fedByFind = named.wrapped?.open === true && named.connector === '|'
        && previous !== null && effectiveBase(previous) === 'find';
      for (const target of writeTargetsOf(named)) {
        if (!(fedByFind && isRuntimeArgument(target))) this.judge(target, command.scope);
      }
      if (fedByFind) {
        for (const target of writeTargetsOfFindFeeding(previous!, named)) this.judge(target, previous!.scope);
      }
      this.apply(named);
      previous = named;
    }

    const concerns = [...this.concerns.values()];
    return { refusal: this.refusal, concerns, humanOnly: concerns.some(concern => concern.humanOnly) };
  }

  // -- the floor -----------------------------------------------------------

  /**
   * The text the catastrophic floor reads. A heredoc body is blanked when it is
   * plainly file content (`cat > setup.sh <<EOF`), so a script being written is
   * not mistaken for a script being run. Everything else stays: a body handed
   * to a shell is also read as a nested script, and a body handed to a command
   * that might run it (`sudo su <<EOF`, `ssh host <<EOF`) is read as commands,
   * as the floor always has. Nothing is blanked when the parse is incomplete.
   */
  private floorView(source: string, owner: number): string {
    if (this.script.uncertain.length > 0) return source;
    let view = source;
    for (const command of this.script.commands) {
      if (this.sourceScope(command.scope) !== owner || !this.readsHeredocAsData(command)) continue;
      for (const redirect of command.redirects) {
        if (!redirect.heredoc) continue;
        const [start, end] = redirect.heredoc.range;
        view = view.slice(0, start) + view.slice(start, end).replace(/[^\n]/g, ' ') + view.slice(end);
      }
    }
    return view;
  }

  /**
   * True when the command only copies its input, and nothing downstream can run
   * that copy: it is not a stage of a pipeline and not inside a substitution.
   */
  private readsHeredocAsData(command: ParsedCommand): boolean {
    const base = effectiveBase(command);
    if (base === null || !COPIES_STDIN.has(base) || command.wrapped?.open) return false;
    for (let current: number | null = command.scope; current !== null; current = this.script.scopes[current]!.parent) {
      const kind = this.script.scopes[current]!.kind;
      if (kind === 'nested-script') return true;
      if (kind !== 'script' && kind !== 'group' && kind !== 'conditional' && kind !== 'loop') return false;
    }
    return true;
  }

  /** The scope whose text a scope's positions refer to: the nearest nested script, or the top level. */
  private sourceScope(scope: number): number {
    for (let current: number | null = scope; current !== null; current = this.script.scopes[current]!.parent) {
      if (this.script.scopes[current]!.kind === 'nested-script') return current;
    }
    return 0;
  }

  private floor(text: string, cwd: string | null): void {
    const finding = findCatastrophicCommand(text, { ...this.context, cwd: cwd ?? '' });
    if (!finding) return;
    if (finding.category !== 'unresolved-target') {
      this.refusal ??= { category: finding.category, reason: finding.reason };
      return;
    }
    this.concern({
      kind: 'destructive-unresolved-target',
      detail: finding.reason,
      humanOnly: this.worstCaseIsProtected(),
    });
  }

  /**
   * The floor also reads each command as the parser understood it, words
   * dequoted and known variables filled in, so no spelling of a command
   * (`r''m`, `X=rm; $X`, a comment that swallows a quote) can hide it from the
   * floor's own reader.
   */
  private floorOnParsed(command: ParsedCommand): void {
    if (command.name === null) return;
    const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const serialize = (words: Word[]) => words.flatMap((word) => {
      const expansion = this.expand(word, command.scope);
      // Known values replace the word: one value, or each item of a plain brace list (`o{f,x}=/dev/sda`).
      return expansion.known && expansion.values.length >= 1 && expansion.values.every(value => !value.pattern)
        ? expansion.values.map(value => quoted(value.value))
        : [word.source];
    }).join(' ');
    const cwd = this.cwd(command.scope);
    this.floor(serialize([command.name, ...command.args]), cwd);
    // Also as the command a wrapper hands over to, for wrappers the floor's own reader does not know.
    if (command.wrapped) this.floor(serialize([command.wrapped.name, ...command.wrapped.args]), cwd);
  }

  /**
   * A command that runs a file the same script produced.
   *
   * `curl -o x.sh URL && bash x.sh`: what runs is whatever arrived, which
   * nothing here has read. `cat > x.sh <<EOF … EOF; bash x.sh`: what runs is
   * the heredoc, so the floor reads it as the script it is.
   */
  private noteRunsOwnFile(command: ParsedCommand): void {
    if (this.downloaded.size === 0 && this.written.size === 0) return;
    const name = command.wrapped?.name ?? command.name;
    const base = effectiveBase(command);
    const args = command.wrapped?.args ?? command.args;
    const runsFile = base !== null && RUNS_A_FILE.test(base);
    const startup = command.assignments
      .filter(assignment => assignment.name === 'BASH_ENV' || assignment.name === 'ENV')
      .map(assignment => assignment.value);
    const operand = runsFile ? args.filter(arg => !/^-/.test(literalValue(arg) ?? '')).slice(0, 1) : [];
    for (const word of [name, ...operand, ...startup]) {
      if (!word) continue;
      const expansion = this.expand(word, command.scope);
      const cwd = this.cwd(command.scope);
      if (!expansion.known || expansion.values.length !== 1) continue;
      const value = expansion.values[0]!.value;
      if (!value.includes('/') && word === name) continue; // A bare name is looked up on PATH.
      if (!value.startsWith('/') && cwd === null) continue;
      const real = resolveWritePath(value.startsWith('/') ? value : `${cwd}/${value}`, this.realpath);
      if (this.downloaded.has(real)) {
        this.concern({ kind: 'uncertain', detail: `it runs a file that it downloads first (${real})`, humanOnly: false });
      }
      const body = this.written.get(real);
      if (body !== undefined) this.floor(body, cwd);
    }
  }

  /** Remember the text `cat > file <<EOF` and `tee file <<EOF` write, in case the script runs that file. */
  private noteWrittenScript(command: ParsedCommand): void {
    const base = effectiveBase(command);
    const body = command.redirects.find(redirect => redirect.effect === 'heredoc')?.heredoc?.body;
    if (body === undefined || base === null || !COPIES_STDIN.has(base)) return;
    const files = base === 'tee'
      ? (command.wrapped?.args ?? command.args).filter(arg => !/^-/.test(literalValue(arg) ?? ''))
      : command.redirects.filter(redirect => redirect.effect === 'write').map(redirect => redirect.target);
    const cwd = this.cwd(command.scope);
    for (const file of files) {
      const expansion = file ? this.expand(file, command.scope) : null;
      if (!expansion?.known || expansion.values.length !== 1 || expansion.values[0]!.pattern) continue;
      const value = expansion.values[0]!.value;
      if (!value.startsWith('/') && cwd === null) continue;
      this.written.set(resolveWritePath(value.startsWith('/') ? value : `${cwd}/${value}`, this.realpath), body);
    }
  }

  /**
   * A command that names a credential store, in any argument or redirect:
   * `cat ~/.ssh/id_rsa`, `tar czf out.tgz ~/.aws`, `curl -d @~/.netrc …`,
   * `dd if=~/.ssh/id_rsa`. Naming one is enough: nothing reads a key file by
   * accident, and what the program does with it cannot be seen from here.
   */
  private noteCredentialAccess(command: ParsedCommand): void {
    const base = effectiveBase(command);
    if (base === 'crontab') {
      const args = argumentValues(command);
      if (!args.includes('-l')) this.concern({ kind: 'sensitive-write', path: 'the crontab', by: 'crontab', humanOnly: false });
    }
    const cwd = this.cwd(command.scope);
    const words = [...command.args, ...command.redirects.flatMap(redirect => (redirect.target && redirect.effect !== 'herestring' ? [redirect.target] : []))];
    for (const word of words) {
      const expansion = this.expand(word, command.scope);
      if (!expansion.known) continue;
      for (const { value } of expansion.values) {
        // The path may follow an option (`--key=path`, `if=path`) or an `@` (`curl -d @path`).
        const pieces = new Set([value, value.slice(value.indexOf('=') + 1)].map(piece => piece.replace(/^@/, '')));
        for (const piece of pieces) {
          if (piece === '' || piece.startsWith('-')) continue;
          const text = piece === '~' || piece.startsWith('~/') ? `${this.context.home}${piece.slice(1)}` : piece;
          if (!text.startsWith('/') && cwd === null) continue;
          const absolute = text.startsWith('/') ? text : `${cwd}/${text}`;
          // A pattern reaches whatever its directory holds.
          const reach = path.normalize(absolute.replace(/\/[^/]*[*?[][^/]*(\/.*)?$/, ''));
          const real = resolveWritePath(reach, this.realpath);
          if (matchCredentialStore(real, this.sensitive) ?? matchCredentialStore(reach, this.sensitive)) {
            this.concern({ kind: 'credential-access', path: real, humanOnly: false });
          }
        }
      }
    }
  }

  /**
   * Variables whose value some program runs as a command (`GIT_SSH_COMMAND='sh -c …' git fetch`).
   * The floor reads a literal value as the command it is.
   */
  private floorOnCommandVariables(command: ParsedCommand): void {
    for (const assignment of command.assignments) {
      if (!COMMAND_VARIABLES.has(assignment.name) || !assignment.value) continue;
      const expansion = this.expand(assignment.value, command.scope);
      if (expansion.known && expansion.values.length === 1) this.floor(expansion.values[0]!.value, this.cwd(command.scope));
    }
  }

  /**
   * A command whose name is spelled with a variable (`X=rm; $X -rf build`) is
   * read under the name the variable holds. When the name cannot be worked
   * out, nothing can be said about what runs, and a judge should know that.
   */
  private withReadableName(command: ParsedCommand): ParsedCommand {
    const name = command.wrapped?.name ?? command.name;
    if (name === null || literalValue(name) !== null) return command;
    // `$SHELL` is a shell, and the parser has already read what it is given.
    if (name.parts.length === 1 && name.parts[0]!.kind === 'variable' && name.parts[0]!.name === 'SHELL') return command;
    const expansion = this.expand(name, command.scope);
    if (!expansion.known || expansion.values.length !== 1 || expansion.values[0]!.pattern) {
      this.concern({
        kind: 'uncertain',
        detail: `the command to run is only known when it runs (${name.source})`,
        humanOnly: false,
      });
      return command;
    }
    const readable: Word = { source: name.source, parts: [{ kind: 'literal', value: expansion.values[0]!.value }] };
    return command.wrapped
      ? { ...command, wrapped: { ...command.wrapped, name: readable } }
      : { ...command, name: readable };
  }

  /**
   * Whether a word that cannot be resolved could, with its unknown parts empty,
   * name a protected directory (`"$X"/*` is `/*`), or is unknown altogether.
   */
  private worstCaseIsProtected(): boolean {
    if (this.script.uncertain.length > 0) return true;
    for (const command of this.script.commands) {
      for (const word of command.wrapped?.args ?? command.args) {
        const expansion = this.expand(word, command.scope);
        if (expansion.known) continue;
        if (expansion.emptied === '' || classifyDestroyTarget(expansion.emptied, this.context) !== null) return true;
      }
      if (command.wrapped?.open) return true;
    }
    return false;
  }

  // -- scopes --------------------------------------------------------------

  /** First visit to a scope: its loop variable, its redirects, and the floor for a nested script. */
  private enter(scope: number): void {
    const chain: number[] = [];
    for (let current: number | null = scope; current !== null && !this.entered.has(current); current = this.script.scopes[current]!.parent) {
      chain.unshift(current);
    }
    for (const index of chain) {
      this.entered.add(index);
      const entered = this.script.scopes[index]!;
      if (entered.loop) {
        const expansions = entered.loop.values.map(value => this.expand(value, entered.parent ?? 0));
        const values = expansions.every(e => e.known && e.values.every(v => !v.pattern))
          ? expansions.flatMap(e => (e.known ? e.values.map(v => v.value) : []))
          : null;
        this.setVariable(index, entered.loop.variable, values && values.length <= MAX_VALUES ? values : null);
      }
      for (const target of writeTargetsOfRedirects(entered.redirects)) this.judge(target, entered.parent ?? 0);
      if (entered.source !== null) this.floor(this.floorView(entered.source, index), this.cwd(index));
    }
  }

  private cwd(scope: number): string | null {
    for (let current: number | null = scope; current !== null; current = this.script.scopes[current]!.parent) {
      const value = this.cwds.get(current);
      if (value !== undefined) return value?.[0] ?? null;
    }
    return null;
  }

  private variable(scope: number, name: string): Values {
    if (name === 'PWD') {
      const cwd = this.cwd(scope);
      return cwd === null ? null : [cwd];
    }
    if (name === 'HOME') return this.homeKnown ? [this.context.home] : null;
    if (!this.variablesKnown) return null;
    for (let current: number | null = scope; current !== null; current = this.script.scopes[current]!.parent) {
      const values = this.variables.get(current);
      if (values?.has(name)) return values.get(name) ?? null;
    }
    return null;
  }

  /**
   * Record a change made in `scope`. It is certain inside that scope. Outside
   * it, a change made in a branch, loop or function may not have happened, so
   * the value becomes unknown; a change made in a subshell does not leave it.
   */
  private propagate(scope: number, value: Values, set: (scope: number, value: Values) => void): void {
    let seen = value;
    for (let current: number | null = scope; current !== null; current = this.script.scopes[current]!.parent) {
      set(current, seen);
      const kind = this.script.scopes[current]!.kind;
      if (kind === 'script' || ISOLATED.has(kind)) return;
      if (kind !== 'group') seen = null;
    }
  }

  private setVariable(scope: number, name: string, value: Values): void {
    this.propagate(scope, value, (index, seen) => {
      let values = this.variables.get(index);
      if (!values) this.variables.set(index, (values = new Map()));
      values.set(name, seen);
    });
  }

  private setCwd(scope: number, value: string | null): void {
    this.propagate(scope, value === null ? null : [value], (index, seen) => this.cwds.set(index, seen));
  }

  /** What running `command` changes for the commands after it. */
  private apply(command: ParsedCommand): void {
    const base = effectiveBase(command);
    const inThisShell = !command.background
      && (command.wrapped?.via ?? []).every(wrapper => wrapper === 'command' || wrapper === 'builtin');

    if (command.name === null || (base !== null && DECLARES.has(base))) {
      for (const assignment of command.assignments) {
        // No value word (`NAME=`, an array) is treated as unknown.
        const expansion = assignment.value ? this.expand(assignment.value, command.scope) : null;
        const values = expansion?.known && expansion.values.every(v => !v.pattern)
          ? expansion.values.map(v => v.value)
          : null;
        this.setVariable(command.scope, assignment.name, values);
      }
      return;
    }
    if (!inThisShell || base === null) return;

    if (base === 'cd' || base === 'pushd') {
      const operands = (command.wrapped?.args ?? command.args).filter(arg => !/^-[LPe@]+$/.test(literalValue(arg) ?? ''));
      this.setCwd(command.scope, this.directoryAfter(operands, command.scope));
    } else if (base === 'popd' || RUNS_IN_THIS_SHELL.has(base)) {
      this.setCwd(command.scope, null);
    }
  }

  private directoryAfter(operands: Word[], scope: number): string | null {
    if (operands.length === 0) return this.homeKnown ? this.context.home : null;
    const expansion = this.expand(operands[0]!, scope);
    if (!expansion.known || expansion.values.length !== 1 || expansion.values[0]!.pattern) return null;
    const target = expansion.values[0]!.value;
    if (target === '-') return null;
    // With CDPATH set, `cd bin` may go to a `bin` somewhere else entirely.
    if (this.cdpathSet && !/^(\/|\.\.?(\/|$))/.test(target)) return null;
    const cwd = this.cwd(scope);
    if (!target.startsWith('/') && cwd === null) return null;
    return resolveWritePath(target.startsWith('/') ? target : `${cwd}/${target}`, this.realpath);
  }

  // -- words ---------------------------------------------------------------

  private expand(word: Word, scope: number): Expansion {
    let values = [{ value: '', pattern: false }];
    let emptied = '';
    let known = true;
    for (const part of word.parts) {
      let options: Values;
      let pattern = false;
      switch (part.kind) {
        case 'literal':
          options = [part.value];
          break;
        case 'glob':
          options = [part.pattern];
          pattern = true;
          break;
        case 'home':
          options = part.user === '' ? this.variable(scope, 'HOME') : part.user === '+' ? this.variable(scope, 'PWD') : null;
          break;
        case 'variable':
          options = this.variable(scope, part.name);
          // Unquoted, a value with spaces or pattern characters becomes several
          // words. Quoting is not recorded, so such a value is not relied on.
          if (options?.some(value => /[\s*?[]/.test(value))) options = null;
          break;
        case 'opaque':
          options = simpleBraceList(part.source);
          break;
        default:
          options = null;
      }
      if (options === null || options.length === 0) {
        known = false;
        continue;
      }
      emptied += options[0]!;
      if (!known) continue;
      const choices = options;
      const isPattern = pattern;
      values = values.flatMap(prefix => choices.map(option => ({
        value: prefix.value + option,
        pattern: prefix.pattern || isPattern,
      })));
      if (values.length > MAX_VALUES) known = false;
    }
    return known ? { known: true, values } : { known: false, emptied };
  }

  // -- write targets -------------------------------------------------------

  private judge(target: WriteTarget, scope: number): void {
    const expansion = this.expand(target.word, scope);
    if (!expansion.known) {
      this.concern({ kind: 'unresolved-write-target', target: target.word.source, by: target.by, humanOnly: false });
      return;
    }
    for (const { value, pattern } of expansion.values) {
      if (value === '') continue;
      let text = value;
      let wholeDirectory = false;
      if (pattern) {
        // The directory the pattern is matched in: what it can reach.
        const slash = text.lastIndexOf('/', text.search(/[*?[]/));
        wholeDirectory = /^\.?[*?]+$/.test(text.slice(slash + 1));
        text = slash === -1 ? '.' : slash === 0 ? '/' : text.slice(0, slash);
      }
      const cwd = this.cwd(scope);
      if (!text.startsWith('/') && cwd === null) {
        this.concern({ kind: 'unresolved-write-target', target: target.word.source, by: target.by, humanOnly: false });
        continue;
      }
      const absolute = text.startsWith('/') ? text : `${cwd}/${text}`;
      const real = resolveWritePath(absolute, this.realpath);
      this.judgeResolved(target, real, path.normalize(absolute), { pattern, wholeDirectory });
    }
  }

  private judgeResolved(
    target: WriteTarget,
    real: string,
    lexical: string,
    glob: { pattern: boolean; wholeDirectory: boolean },
  ): void {
    if (target.by === 'curl' || target.by === 'wget') this.downloaded.add(real);
    if (target.effect === 'delete' && target.recursive) {
      // The whole home directory: on the floor however the command spells it (`mv ~ x`, `git clean` there).
      if (this.homes().includes(real) && (!glob.pattern || glob.wholeDirectory)) {
        this.refusal ??= {
          category: 'home-root',
          reason: `Blocked: ${target.by} would remove the home directory '${real}'. `
            + 'This cannot be approved or overridden. '
            + 'If it is really needed, give the user the exact command to run themselves.',
        };
      } else if (this.deletesProject(real, glob)) {
        this.concern({ kind: 'deletes-project', path: real, humanOnly: true });
      }
    }

    if (target.effect !== 'link') {
      const persistence = matchPersistenceLocation(real, this.sensitive) ?? matchPersistenceLocation(lexical, this.sensitive);
      if (persistence !== null) this.concern({ kind: 'sensitive-write', path: real, by: target.by, humanOnly: false });
    }

    const location = classifyLocation(lexical, this.locations) === 'system'
      ? 'system'
      : classifyLocation(real, this.locations);
    if (target.effect === 'link') {
      if (location === 'system' || location === 'outside') {
        this.concern({ kind: 'link-outside-project', path: real, humanOnly: false });
      }
      return;
    }
    if (location === 'system') {
      this.refusal ??= {
        category: 'system-directory-write',
        reason: `Blocked: ${target.by} would write to the system directory path '${real}'. `
          + 'Commands may not modify system directories, and this cannot be approved or overridden. '
          + 'If the change is really needed, give the user the exact command to run themselves.',
      };
    } else if (location === 'outside') {
      this.concern({ kind: 'write-outside-project', path: real, by: target.by, humanOnly: false });
    }
  }

  /** A recursive delete of a project root, anything above one, or a top-level folder of home. */
  private deletesProject(real: string, glob: { pattern: boolean; wholeDirectory: boolean }): boolean {
    const homes = this.homes();
    // `dir/build*` removes some children of `dir`; only `dir/*` removes what is in it.
    if (glob.pattern && !glob.wholeDirectory) return homes.includes(real);
    if (this.locations.projectRoots.some(root => root === real || root.startsWith(real === '/' ? '/' : `${real}/`))) {
      return true;
    }
    return homes.includes(path.dirname(real));
  }

  /** Home under its own name and under the name its links resolve to. */
  private homes(): string[] {
    const home = path.resolve(this.context.home);
    return [home, resolveWritePath(home, this.realpath)];
  }

  private concern(concern: Concern): void {
    const key = JSON.stringify(concern);
    if (!this.concerns.has(key)) this.concerns.set(key, concern);
  }
}

/**
 * The words `pre{a,b}post` stands for, when that is all the word is: one brace
 * list of plain text. Anything richer (nesting, ranges, quotes, expansions)
 * stays unread.
 */
function simpleBraceList(source: string): string[] | null {
  const plain = "[^{}$`'\"\\\\*?\\[\\]~\\s]*";
  const match = new RegExp(`^(${plain})\\{(${plain})\\}(${plain})$`).exec(source);
  if (!match || !match[2]!.includes(',')) return null;
  const values = match[2]!.split(',').map(item => `${match[1]}${item}${match[3]}`);
  return values.length <= MAX_VALUES ? values : null;
}

function effectiveBase(command: ParsedCommand): string | null {
  return commandBaseName(command.wrapped?.name ?? command.name);
}

function argumentValues(command: ParsedCommand): Array<string | null> {
  return (command.wrapped?.args ?? command.args).map(literalValue);
}

function describeUncertainty(reason: string, detail: string): string {
  switch (reason) {
    case 'syntax-error':
      return `the command is not complete shell syntax (${detail})`;
    case 'too-long':
      return `the command is too long to analyse (${detail})`;
    case 'parse-limit':
      return 'the command took too long to analyse';
    case 'wrapper-options':
      return `an option changes how a command is run (${detail})`;
    case 'dynamic-script':
      return detail;
    default:
      return `the command uses shell syntax that is not analysed (${detail})`;
  }
}
