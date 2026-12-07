/**
 * The files and registry keys a Windows command says it will write, read from
 * its parsed words: PowerShell's item cmdlets, the cmd built-ins they are
 * aliased to, and the Windows programs that copy, delete or reconfigure.
 *
 * As for POSIX commands (`write-targets.ts`), this lists what can be seen. A
 * command with no entry makes no claim, and where a word could be read two
 * ways both are reported: an extra target, never a missed one.
 */

import { listItems, plainValue, type ParsedCommand, type Redirect, type Word } from '../parse/model.js';
import { bindArguments, identifyCommand, type BoundArguments, type CmdletParameters } from './cmdlets.js';
import { registryKeyPath } from './windows-paths.js';
import { writeTargetsOf, type WriteEffect, type WriteTarget } from './write-targets.js';

type Emit = (word: Word | null | undefined, effect?: WriteEffect, recursive?: boolean) => void;

interface Extractor {
  parameters: CmdletParameters;
  extract(bound: BoundArguments, emit: Emit, invoked: Invocation): void;
  /** What the cmdlet does to items it is handed through a pipeline, when it is given no path. */
  piped?: { effect: WriteEffect; recursive(bound: BoundArguments): boolean };
}

interface Invocation {
  /** cmd switches that were written (`/s`, `/q`), lower case. */
  cmdSwitches: Set<string>;
}

/** A target that arrives through the pipeline, so it cannot be read here. */
const PIPELINE_INPUT: Word = { source: '<objects from the pipeline>', parts: [{ kind: 'opaque', source: '<pipeline>' }] };

const literal = (value: string): Word => ({ source: value, parts: value === '' ? [] : [{ kind: 'literal', value }] });
const joined = (base: Word, ...parts: Word['parts']): Word => ({ source: base.source, parts: [...base.parts, ...parts] });

/** Path parameters every item cmdlet shares. `-LiteralPath` takes its value as written, without patterns. */
const PATHS = { valued: ['literalpath', 'filter', 'include', 'exclude', 'credential', 'stream'], aliases: { pspath: 'literalpath', lp: 'literalpath' } };

/** The items a cmdlet is pointed at with `-Path` or `-LiteralPath`. */
function pathsOf(bound: BoundArguments, name = 'path'): Word[] {
  const literalPath = bound.values.get('literalpath');
  return [
    ...(bound.values.get(name) ? listItems(bound.values.get(name)!) : []),
    ...(literalPath ? listItems(literalPath).map(asWritten) : []),
  ];
}

/** A word whose pattern characters are ordinary text, as `-LiteralPath` reads it. */
function asWritten(word: Word): Word {
  return {
    source: word.source,
    parts: word.parts.map(part => (part.kind === 'glob' ? { kind: 'literal', value: part.pattern } : part)),
  };
}

const writesPath = (first: string, more: readonly string[] = [], switches: readonly string[] = []): Extractor => ({
  parameters: { positional: [first, ...more], valued: PATHS.valued, switches: ['force', 'passthru', 'append', 'noclobber', ...switches], aliases: PATHS.aliases },
  extract: (bound, emit) => pathsOf(bound, first).forEach(word => emit(word)),
  piped: { effect: 'write', recursive: () => false },
});

const EXTRACTORS: Record<string, Extractor> = {
  'remove-item': {
    parameters: { positional: ['path'], valued: PATHS.valued, switches: ['recurse', 'force'], aliases: PATHS.aliases },
    extract(bound, emit, invoked) {
      // `rd /s /q dir` and `del /s *.log` are the cmd spellings of a recursive delete.
      const recursive = bound.switches.has('recurse') || invoked.cmdSwitches.has('/s');
      for (const word of [...pathsOf(bound), ...bound.extra]) emit(word, 'delete', recursive);
    },
    piped: { effect: 'delete', recursive: bound => bound.switches.has('recurse') },
  },
  'set-content': writesPath('path', ['value'], ['nonewline']),
  'add-content': writesPath('path', ['value'], ['nonewline']),
  'clear-content': writesPath('path'),
  'out-file': writesPath('filepath', ['encoding']),
  'tee-object': writesPath('filepath'),
  'export-csv': writesPath('path', ['delimiter']),
  'export-clixml': writesPath('path'),
  'start-transcript': writesPath('path'),
  'set-item': writesPath('path', ['value']),
  'clear-item': writesPath('path'),
  'set-acl': writesPath('path', ['aclobject']),
  'set-itemproperty': writesPath('path', ['name', 'value']),
  'new-itemproperty': writesPath('path', ['name'], []),
  'remove-itemproperty': writesPath('path', ['name']),
  'clear-itemproperty': writesPath('path', ['name']),
  'rename-itemproperty': writesPath('path', ['name', 'newname']),
  'copy-item': {
    parameters: { positional: ['path', 'destination'], valued: PATHS.valued, switches: ['recurse', 'force', 'container', 'passthru'], aliases: PATHS.aliases },
    extract: (bound, emit) => emit(bound.values.get('destination'), 'write', bound.switches.has('recurse')),
  },
  'move-item': {
    parameters: { positional: ['path', 'destination'], valued: PATHS.valued, switches: ['force', 'passthru'], aliases: PATHS.aliases },
    extract(bound, emit) {
      // Moving a directory takes everything in it.
      for (const word of pathsOf(bound)) emit(word, 'delete', true);
      emit(bound.values.get('destination'));
    },
    piped: { effect: 'delete', recursive: () => true },
  },
  'rename-item': {
    parameters: { positional: ['path', 'newname'], valued: PATHS.valued, switches: ['force', 'passthru'], aliases: PATHS.aliases },
    extract: (bound, emit) => pathsOf(bound).forEach(word => emit(word, 'delete', true)),
    piped: { effect: 'delete', recursive: () => true },
  },
  'new-item': {
    parameters: {
      positional: ['path'],
      valued: ['name', 'itemtype', 'value', 'credential'],
      switches: ['force'],
      aliases: { type: 'itemtype', target: 'value' },
    },
    extract(bound, emit) {
      const name = bound.values.get('name');
      for (const word of pathsOf(bound)) {
        emit(name ? joined(word, { kind: 'literal', value: '\\' }, ...name.parts) : word);
      }
      if (!bound.values.has('path')) emit(name);
      // A link or junction points at its `-Target`, which later writes follow.
      const type = bound.values.get('itemtype');
      if (type && /link|junction/i.test(plainValue(type) ?? 'link')) emit(bound.values.get('value'), 'link');
    },
  },
  mkdir: { parameters: { positional: ['path'], valued: ['name'], switches: ['force'] }, extract: (bound, emit) => pathsOf(bound).forEach(word => emit(word)) },
  'invoke-webrequest': {
    parameters: {
      positional: ['uri'],
      valued: ['outfile', 'method', 'body', 'headers', 'contenttype', 'infile', 'useragent', 'credential', 'proxy', 'timeoutsec', 'websession', 'sessionvariable'],
      switches: ['usebasicparsing', 'passthru', 'skipcertificatecheck', 'usedefaultcredentials'],
      aliases: { sv: 'sessionvariable' },
    },
    extract: (bound, emit) => emit(bound.values.get('outfile')),
  },
  'start-bitstransfer': {
    parameters: { positional: ['source', 'destination'], valued: ['displayname', 'credential'], switches: ['asynchronous'] },
    extract: (bound, emit) => emit(bound.values.get('destination')),
  },
  'expand-archive': {
    parameters: { positional: ['path', 'destinationpath'], valued: ['literalpath'], switches: ['force', 'passthru'] },
    // With no destination it unpacks into the current directory.
    extract: (bound, emit) => emit(bound.values.get('destinationpath') ?? literal('.'), 'write', true),
  },
  'compress-archive': {
    parameters: { positional: ['path', 'destinationpath'], valued: ['literalpath', 'compressionlevel'], switches: ['force', 'update', 'passthru'] },
    extract: (bound, emit) => emit(bound.values.get('destinationpath')),
  },
};
EXTRACTORS['invoke-restmethod'] = EXTRACTORS['invoke-webrequest']!;

/** cmd built-ins that share a name with a PowerShell alias, and take `/x` switches. */
const CMD_NAMES = new Set(['rd', 'rmdir', 'del', 'erase', 'copy', 'move', 'ren', 'md', 'mkdir', 'type', 'dir', 'cd', 'chdir', 'pushd']);
const CMD_SWITCH = /^\/-?[A-Za-z](?::\S*)?$/;

/** Windows programs, read from their own `/switch` conventions. */
const PROGRAMS: Record<string, (args: Word[], emit: Emit) => void> = {
  reg(args, emit) {
    const [verb, ...rest] = args;
    const operands = rest.filter(word => !/^\//.test(plainValue(word) ?? ''));
    const key = (word: Word | undefined): Word | undefined => {
      const text = word ? plainValue(word) : null;
      const path = text === null ? null : registryKeyPath(text);
      return path === null ? word : literal(path);
    };
    switch (plainValue(verb ?? null)?.toLowerCase()) {
      case 'add': case 'unload': case 'load': case 'restore':
        return emit(key(operands[0]));
      case 'delete':
        return emit(key(operands[0]), 'delete', true);
      case 'copy':
        return emit(key(operands[1]), 'write', true);
      case 'import':
        // The keys written are whatever the file names.
        return emit(PIPELINE_INPUT);
      case 'export': case 'save':
        return emit(operands[1]);
      default:
    }
  },
  robocopy(args, emit) {
    const switches = new Set(args.map(word => plainValue(word)?.toLowerCase() ?? '').filter(text => text.startsWith('/')));
    const [source, destination] = args.filter(word => !/^\/[A-Za-z]/.test(plainValue(word) ?? ''));
    emit(destination, 'write', true);
    // `/MIR` and `/PURGE` delete whatever the source does not have; `/MOVE` empties the source.
    if (switches.has('/mir') || switches.has('/purge')) emit(destination, 'delete', true);
    if (switches.has('/move') || switches.has('/mov')) emit(source, 'delete', switches.has('/move'));
  },
  xcopy(args, emit) {
    emit(args.filter(word => !CMD_SWITCH.test(plainValue(word) ?? ''))[1], 'write', true);
  },
  mklink(args, emit) {
    const [link, target] = args.filter(word => !CMD_SWITCH.test(plainValue(word) ?? ''));
    emit(link);
    emit(target, 'link');
  },
  icacls: (args, emit) => emit(args[0], 'write', args.some(word => plainValue(word)?.toLowerCase() === '/t')),
  takeown(args, emit) {
    const at = args.findIndex(word => plainValue(word)?.toLowerCase() === '/f');
    if (at !== -1) emit(args[at + 1], 'write', args.some(word => plainValue(word)?.toLowerCase() === '/r'));
  },
  attrib(args, emit) {
    const recursive = args.some(word => plainValue(word)?.toLowerCase() === '/s');
    for (const word of args) {
      if (!/^(?:[+-][A-Za-z]|\/[A-Za-z])$/.test(plainValue(word) ?? '')) emit(word, 'write', recursive);
    }
  },
  certutil(args, emit) {
    // `certutil -urlcache -f URL file` downloads to the file.
    if (args.some(word => /^[-/]urlcache$/i.test(plainValue(word) ?? ''))) emit(args.at(-1));
  },
  bitsadmin(args, emit) {
    if (args.some(word => /^\/transfer$/i.test(plainValue(word) ?? ''))) emit(args.at(-1));
  },
};

/** Cmdlets that list the items below a path: `Get-ChildItem dir | Remove-Item` reaches what is in `dir`. */
const LISTS_ITEMS: CmdletParameters = {
  positional: ['path', 'filter'],
  valued: ['literalpath', 'include', 'exclude', 'depth', 'attributes'],
  switches: ['recurse', 'force', 'file', 'directory', 'name', 'hidden', 'readonly', 'system'],
  aliases: PATHS.aliases,
};

export function windowsRedirectTargets(redirects: readonly Redirect[]): WriteTarget[] {
  return redirects
    .filter(redirect => redirect.effect === 'write' && redirect.target)
    .map(redirect => ({ word: redirect.target!, effect: 'write' as const, recursive: false, by: redirect.operator }));
}

/** The write targets a Windows command names, each with the scope its words are read in. */
export function windowsWriteTargetsOf(
  command: ParsedCommand,
  previous: ParsedCommand | null,
): Array<{ target: WriteTarget; scope: number }> {
  const here = (target: WriteTarget) => ({ target, scope: command.scope });
  const targets = windowsRedirectTargets(command.redirects).map(here);
  const nameWord = command.wrapped?.name ?? command.name;
  const name = plainValue(nameWord);
  if (name === null) return targets;
  const identity = identifyCommand(name);
  const allArgs = command.wrapped?.args ?? command.args;
  const emitAs = (scope: number): Emit => (word, effect = 'write', recursive = false) => {
    if (word) targets.push({ target: { word, effect, recursive, by: identity.written }, scope });
  };
  const emit = emitAs(command.scope);

  const extractor = EXTRACTORS[identity.name];
  if (extractor) {
    // Under a cmd name, `/s` and `/q` are switches, not paths.
    const cmdStyle = CMD_NAMES.has(identity.written);
    const cmdSwitches = new Set(cmdStyle
      ? allArgs.map(word => plainValue(word)?.toLowerCase() ?? '').filter(text => CMD_SWITCH.test(text))
      : []);
    const args = cmdStyle ? allArgs.filter(word => !CMD_SWITCH.test(plainValue(word) ?? '')) : allArgs;
    const bound = bindArguments(args, extractor.parameters);
    // `-WhatIf` only reports what would happen.
    if (!bound.switches.has('whatif')) {
      const before = targets.length;
      extractor.extract(bound, emit, { cmdSwitches });
      if (extractor.piped && targets.length === before && command.connector === '|') {
        pipedTargets(previous, emitAs, extractor.piped.effect, extractor.piped.recursive(bound), emit);
      }
    }
  }

  const program = PROGRAMS[identity.name] ?? (identity.alsoProgram ? PROGRAMS[identity.written] : undefined);
  if (program) program(allArgs.flatMap(listItems), emit);

  // Programs that behave the same everywhere (`git`, `tar`, `curl.exe`) are read by the shared list.
  if (!extractor || identity.alsoProgram) {
    const shared = identity.alsoProgram ? identity.written : identity.name;
    const asProgram = { ...command, wrapped: null, redirects: [], name: literal(shared), args: allArgs };
    for (const target of writeTargetsOf(asProgram)) targets.push(here(target));
  }
  return targets;
}

/**
 * What a cmdlet reaches when its items come through the pipeline. From
 * `Get-ChildItem dir` they are the contents of `dir`; from anything else they
 * are not known until the command runs.
 */
function pipedTargets(
  previous: ParsedCommand | null,
  emitAs: (scope: number) => Emit,
  effect: WriteEffect,
  recursive: boolean,
  emit: Emit,
): void {
  const feeder = previous ? plainValue(previous.wrapped?.name ?? previous.name) : null;
  if (!previous || feeder === null || identifyCommand(feeder).name !== 'get-childitem') {
    emit(PIPELINE_INPUT, effect, recursive);
    return;
  }
  const listed = bindArguments(previous.wrapped?.args ?? previous.args, LISTS_ITEMS);
  // A filter hands over some of the items, not all of them.
  const narrowed = ['filter', 'include', 'exclude'].some(name => listed.values.has(name))
    || listed.switches.has('file') || listed.switches.has('directory');
  const roots = pathsOf(listed);
  for (const root of roots.length > 0 ? roots : [literal('.')]) {
    const pattern = root.parts.some(part => part.kind === 'glob');
    const contents = pattern
      ? root
      : joined(root, { kind: 'literal', value: narrowed ? '\\x' : '\\' }, { kind: 'glob', pattern: '*' });
    emitAs(previous.scope)(contents, effect, recursive);
  }
}
