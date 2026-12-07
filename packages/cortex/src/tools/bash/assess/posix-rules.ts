/**
 * The assessment's rules for POSIX shells (bash and its relatives on macOS and
 * Linux): how paths behave, and what the shell's own commands mean.
 */

import { posix as path } from 'node:path';
import { literalValue, type ParsedCommand, type ParsedScript } from '../parse/model.js';
import { commandBaseName } from '../parse/wrappers.js';
import { classifyLocation, resolveWritePath, type LocationContext } from './locations.js';
import type { AssessContext, AssessRules, PathRules, ShellRules } from './rules.js';
import {
  isRuntimeArgument,
  writeTargetsOf,
  writeTargetsOfFindFeeding,
  writeTargetsOfRedirects,
} from './write-targets.js';

/** Builtins that change variables or the directory in ways not followed here. */
const REWRITES_STATE = new Set(['eval', 'source', '.', 'read', 'mapfile', 'readarray', 'getopts', 'unset', 'let']);
const RUNS_IN_THIS_SHELL = new Set(['eval', 'source', '.']);
const DECLARES = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const SPECIAL_VARIABLES = new Set(['HOME', 'PWD', 'OLDPWD', 'CDPATH', 'IFS']);
/** Commands that run the file named by their first operand. */
const RUNS_A_FILE = /^(?:sh|bash|dash|ash|ksh|zsh|source|\.|python[\d.]*|node|perl|ruby|php)$/;
const MAX_VALUES = 64;

export function posixRules(script: ParsedScript, context: AssessContext): AssessRules {
  const paths = posixPathRules(context);
  return { paths, shell: posixShellRules(script, context) };
}

function posixPathRules(context: AssessContext): PathRules {
  const realpath = context.realpath;
  const roots = context.projectRoots.map(root => path.resolve(root));
  const locations: LocationContext = {
    // A root reached through a link is the project under either name.
    projectRoots: [...new Set([...roots, ...roots.map(root => resolveWritePath(root, realpath))])],
    tempDirs: context.tempDirs ?? [],
    caseInsensitive: (context.platform ?? process.platform) === 'darwin',
    home: context.home,
  };
  // Home under its own name and under the name its links resolve to.
  const home = path.resolve(context.home);
  const homes = [home, resolveWritePath(home, realpath)];

  return {
    projectRoots: locations.projectRoots,
    startDirectory: path.resolve(context.cwd),
    absolute: (text, cwd) => (text.startsWith('/') ? text : cwd === null ? null : `${cwd}/${text}`),
    normalize: absolute => path.normalize(absolute),
    real: absolute => resolveWritePath(absolute, realpath),
    namesAFile: text => text.includes('/'),
    reach(pattern) {
      const slash = pattern.lastIndexOf('/', pattern.search(/[*?[]/));
      return {
        directory: slash === -1 ? '.' : slash === 0 ? '/' : pattern.slice(0, slash),
        wholeDirectory: /^\.?[*?]+$/.test(pattern.slice(slash + 1)),
      };
    },
    beforePattern: absolute => absolute.replace(/\/[^/]*[*?[][^/]*(\/.*)?$/, ''),
    classify: target => classifyLocation(target, locations),
    isHome: target => homes.includes(target),
    isAtOrUnder: (target, ancestor) => target === ancestor || target.startsWith(ancestor === '/' ? '/' : `${ancestor}/`),
    parent: target => path.dirname(target),
  };
}

function posixShellRules(script: ParsedScript, context: AssessContext): ShellRules {
  const baseName = (command: ParsedCommand) => commandBaseName(command.wrapped?.name ?? command.name);
  const argumentValues = (command: ParsedCommand) => (command.wrapped?.args ?? command.args).map(literalValue);

  const names = script.commands.map(baseName);
  const assigned = script.commands.flatMap(command => command.assignments.map(assignment => assignment.name));
  const variablesKnown = !names.some(name => name !== null && REWRITES_STATE.has(name))
    && !assigned.some(name => SPECIAL_VARIABLES.has(name))
    && !script.commands.some(command => baseName(command) === 'printf' && argumentValues(command).includes('-v'));
  /** `CDPATH` is set somewhere in the script, so a relative `cd` may land elsewhere. */
  const cdpathSet = assigned.includes('CDPATH');
  const homeKnown = !assigned.includes('HOME') && !names.some(name => name !== null && RUNS_IN_THIS_SHELL.has(name));

  return {
    baseName,
    elevatedBy: command => command.wrapped?.via.find(wrapper => wrapper === 'sudo' || wrapper === 'doas') ?? null,
    special(name, cwd) {
      if (name === 'PWD') return cwd === null ? null : [cwd];
      if (name === 'HOME') return homeKnown ? [context.home] : null;
      return undefined;
    },
    variablesKnown,
    // Unquoted, a value with spaces or pattern characters becomes several
    // words. Quoting is not recorded, so such a value is not relied on.
    unreliableValue: /[\s*?[]/,
    alternatives: simpleBraceList,
    quote: value => `'${value.replace(/'/g, `'\\''`)}'`,
    onlyAssigns(command) {
      const base = baseName(command);
      return command.name === null || (base !== null && DECLARES.has(base));
    },
    directoryChange(command) {
      const base = baseName(command);
      const inThisShell = !command.background
        && (command.wrapped?.via ?? []).every(wrapper => wrapper === 'command' || wrapper === 'builtin');
      if (!inThisShell || base === null) return null;
      if (base === 'cd' || base === 'pushd') {
        return { operands: (command.wrapped?.args ?? command.args).filter(arg => !/^-[LPe@]+$/.test(literalValue(arg) ?? '')) };
      }
      return base === 'popd' || RUNS_IN_THIS_SHELL.has(base) ? 'unknown' : null;
    },
    directoryWithoutOperand: () => (homeKnown ? context.home : null),
    // `cd -` goes back; with CDPATH set, `cd bin` may go to a `bin` somewhere else entirely.
    directoryIsElsewhere: target => target === '-' || (cdpathSet && !/^(\/|\.\.?(\/|$))/.test(target)),
    targets(command, previous) {
      // `find ROOT … | xargs rm`: the arguments are what find hands over, so judge those.
      const fedByFind = command.wrapped?.open === true && command.connector === '|'
        && previous !== null && baseName(previous) === 'find';
      const targets = writeTargetsOf(command)
        .filter(target => !(fedByFind && isRuntimeArgument(target)))
        .map(target => ({ target, scope: command.scope }));
      if (fedByFind) {
        for (const target of writeTargetsOfFindFeeding(previous, command)) targets.push({ target, scope: previous.scope });
      }
      return targets;
    },
    redirectTargets: writeTargetsOfRedirects,
    downloads: target => target.by === 'curl' || target.by === 'wget',
    filesRun(command) {
      const base = baseName(command);
      const args = command.wrapped?.args ?? command.args;
      const operand = base !== null && RUNS_A_FILE.test(base)
        ? args.filter(arg => !/^-/.test(literalValue(arg) ?? '')).slice(0, 1)
        : [];
      const startup = command.assignments
        .filter(assignment => assignment.name === 'BASH_ENV' || assignment.name === 'ENV')
        .flatMap(assignment => (assignment.value ? [assignment.value] : []));
      return [...operand, ...startup];
    },
    schedules(command) {
      if (baseName(command) !== 'crontab' || argumentValues(command).includes('-l')) return null;
      return { path: 'the crontab', by: 'crontab' };
    },
    pathPieces(value) {
      // The path may follow an option (`--key=path`, `if=path`) or an `@` (`curl -d @path`).
      const pieces = new Set([value, value.slice(value.indexOf('=') + 1)].map(piece => piece.replace(/^@/, '')));
      return [...pieces]
        .filter(piece => piece !== '' && !piece.startsWith('-'))
        .map(piece => (piece === '~' || piece.startsWith('~/') ? `${context.home}${piece.slice(1)}` : piece));
    },
  };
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
