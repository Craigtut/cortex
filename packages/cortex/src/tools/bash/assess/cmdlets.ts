/**
 * What PowerShell knows about a command before it runs it: which cmdlet a name
 * stands for, and which parameter each argument is bound to.
 *
 * Names are matched without regard to case, an alias stands for its cmdlet
 * (`rm`, `del` and `ri` are all `Remove-Item`), a parameter may be written as
 * any prefix that names only one (`-Rec`), a value may be attached with a colon
 * (`-Path:x`), and arguments without a parameter name fill the cmdlet's
 * positional parameters in order.
 */

import { plainValue, type Word } from '../parse/model.js';

/** Built-in aliases and functions, to the cmdlet each one runs. */
const ALIASES: Record<string, string> = {
  rm: 'remove-item', del: 'remove-item', erase: 'remove-item', ri: 'remove-item', rd: 'remove-item', rmdir: 'remove-item',
  cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item',
  mv: 'move-item', move: 'move-item', mi: 'move-item',
  ren: 'rename-item', rni: 'rename-item',
  sc: 'set-content', ac: 'add-content', clc: 'clear-content',
  ni: 'new-item', md: 'mkdir',
  cd: 'set-location', sl: 'set-location', chdir: 'set-location', pushd: 'push-location', popd: 'pop-location',
  iwr: 'invoke-webrequest', curl: 'invoke-webrequest', wget: 'invoke-webrequest', irm: 'invoke-restmethod',
  gci: 'get-childitem', ls: 'get-childitem', dir: 'get-childitem',
  gc: 'get-content', cat: 'get-content', type: 'get-content',
  si: 'set-item', cli: 'clear-item',
  sp: 'set-itemproperty', rp: 'remove-itemproperty', clp: 'clear-itemproperty', rnp: 'rename-itemproperty',
  iex: 'invoke-expression', saps: 'start-process', start: 'start-process', ii: 'invoke-item',
  tee: 'tee-object', epcsv: 'export-csv',
  sv: 'set-variable', set: 'set-variable', nv: 'new-variable', rv: 'remove-variable', clv: 'clear-variable',
  echo: 'write-output', write: 'write-output',
};

/**
 * Names that are both an alias and a program, depending on the PowerShell
 * version: `sc` is `Set-Content` in Windows PowerShell and `sc.exe` in
 * PowerShell 7, and `curl` and `wget` are `Invoke-WebRequest` only in the
 * former. Both readings are checked.
 */
const ALSO_A_PROGRAM = new Set(['sc', 'curl', 'wget']);

export interface CommandIdentity {
  /** The cmdlet or program, lower case, without directory or extension: `remove-item`, `robocopy`. */
  name: string;
  /** The name as written, without directory or extension, lower case: `rd` for `Remove-Item`. */
  written: string;
  /** The same word may run a program of that name instead of the cmdlet. */
  alsoProgram: boolean;
}

/** Which command a name runs. A path or an extension names a program, never an alias. */
export function identifyCommand(text: string): CommandIdentity {
  const file = text.replace(/^.*[\\/]/, '');
  const written = file.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  const program = file.length !== text.length || written.length !== file.length;
  const alias = program ? undefined : ALIASES[written];
  return { name: alias ?? written, written, alsoProgram: !program && ALSO_A_PROGRAM.has(written) };
}

export interface CmdletParameters {
  /** Parameters that take a value and may be given without their name, in positional order. */
  positional: readonly string[];
  /** Other parameters that take a value. */
  valued?: readonly string[];
  switches?: readonly string[];
  /** Other names for a parameter. An alias must be written in full. */
  aliases?: Readonly<Record<string, string>>;
}

/** Parameters every cmdlet accepts. */
const COMMON_VALUED = [
  'erroraction', 'warningaction', 'informationaction', 'progressaction',
  'errorvariable', 'warningvariable', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable',
];
const COMMON_SWITCHES = ['verbose', 'debug', 'whatif', 'confirm'];
const COMMON_ALIASES: Record<string, string> = {
  ea: 'erroraction', wa: 'warningaction', infa: 'informationaction', proga: 'progressaction',
  ev: 'errorvariable', wv: 'warningvariable', iv: 'informationvariable', ov: 'outvariable', ob: 'outbuffer',
  pv: 'pipelinevariable', vb: 'verbose', db: 'debug', wi: 'whatif', cf: 'confirm',
};

export interface BoundArguments {
  /** Parameter name (lower case) to the word bound to it, by name or by position. */
  values: Map<string, Word>;
  /** Switches that are on. */
  switches: Set<string>;
  /** Arguments left over once every positional parameter is filled. */
  extra: Word[];
}

/** True when the word is written as a parameter: a dash and a name, outside quotes. */
export function isParameter(word: Word): boolean {
  return /^-[A-Za-z_?]/.test(word.source) && word.parts[0]?.kind === 'literal';
}

/**
 * Bind arguments the way PowerShell's parameter binder does. A parameter that
 * is not recognised, or whose prefix fits several, is taken as a switch: at
 * worst its value is then read as one more positional argument, which gives an
 * extra target and never a missed one.
 */
export function bindArguments(args: readonly Word[], parameters: CmdletParameters): BoundArguments {
  const valued = new Set([...parameters.positional, ...(parameters.valued ?? []), ...COMMON_VALUED]);
  const switches = new Set([...(parameters.switches ?? []), ...COMMON_SWITCHES]);
  const aliases = { ...COMMON_ALIASES, ...parameters.aliases };
  const names = [...valued, ...switches];
  const resolve = (written: string): string | null => {
    const name = written.toLowerCase();
    if (valued.has(name) || switches.has(name)) return name;
    if (aliases[name] !== undefined) return aliases[name]!;
    const matches = names.filter(candidate => candidate.startsWith(name));
    return matches.length === 1 ? matches[0]! : null;
  };

  const bound: BoundArguments = { values: new Map(), switches: new Set(), extra: [] };
  const loose: Word[] = [];
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    // `--` ends the parameters; what follows is taken as written.
    if (word.source === '--') {
      loose.push(...args.slice(index + 1));
      break;
    }
    if (!isParameter(word)) {
      loose.push(word);
      continue;
    }
    const first = (word.parts[0] as { value: string }).value;
    const colon = first.indexOf(':');
    const name = resolve(first.slice(1, colon === -1 ? undefined : colon));
    const attached = colon === -1 ? null : valueAfterColon(word, colon);
    if (name !== null && valued.has(name)) {
      const value = attached ?? args[++index];
      if (value) bound.values.set(name, value);
    } else if (name !== null) {
      // `-Recurse:$false` turns a switch off.
      if (attached === null || !isFalse(attached)) bound.switches.add(name);
    } else if (colon === -1 && word.parts.length > 1) {
      // Not a parameter after all (`-$x`): an ordinary argument.
      loose.push(word);
    }
  }

  const open = parameters.positional.filter(name => !bound.values.has(name));
  loose.forEach((word, index) => {
    const name = open[index];
    if (name === undefined) bound.extra.push(word);
    else bound.values.set(name, word);
  });
  return bound;
}

/** The value of `-Name:value`, as a word of its own. */
function valueAfterColon(word: Word, colon: number): Word {
  const first = (word.parts[0] as { value: string }).value;
  const rest = first.slice(colon + 1);
  return {
    source: word.source.slice(word.source.indexOf(':') + 1),
    parts: rest === '' ? word.parts.slice(1) : [{ kind: 'literal', value: rest }, ...word.parts.slice(1)],
  };
}

function isFalse(word: Word): boolean {
  const part = word.parts.length === 1 ? word.parts[0]! : null;
  if (part?.kind === 'variable') return part.name === 'false';
  return plainValue(word) === '0';
}
