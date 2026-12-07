/**
 * Windows commands that run other command text: `cmd /c "…"`, a nested
 * `powershell -Command …` or `-EncodedCommand …`, `Invoke-Expression "…"`,
 * `Start-Process cmd -ArgumentList '…'`, and cmd's `if exist … <command>`,
 * `for … do <command>` and `forfiles /c "<command>"`.
 *
 * `commandsLaunchedBy` returns the text each one runs, so the catastrophic
 * floor can read it like any other command. It makes no judgement itself.
 * A launcher whose text cannot be read (a variable, a script file) returns
 * nothing: that is for a classifier or a person, not the floor.
 */

export interface Launched {
  command: string;
  /** The directory the command starts in, when the launcher sets one. */
  cwd?: string;
}

/** PowerShell takes `-`, `/`, an en dash, an em dash or a horizontal bar before a parameter name. */
const PARAMETER = /^[-/\u2013\u2014\u2015]([A-Za-z]+)$/;

/**
 * Which parameter of `powershell.exe` or `pwsh` a word is, or null when it is
 * not a parameter. PowerShell accepts any unambiguous prefix of a parameter
 * name; these are the prefixes it resolves.
 */
export function powershellParameter(word: string): string | null {
  const name = PARAMETER.exec(word)?.[1]?.toLowerCase();
  if (name === undefined) return null;
  const is = (full: string, shortest: string) => full.startsWith(name) && name.startsWith(shortest);
  if (is('command', 'c')) return 'command';
  if (is('encodedcommand', 'e') || name === 'ec') return 'encodedcommand';
  if (is('file', 'f')) return 'file';
  if (is('workingdirectory', 'wo') || name === 'wd') return 'workingdirectory';
  if (is('executionpolicy', 'ex') || name === 'ep') return 'valued';
  if (is('windowstyle', 'w') || is('inputformat', 'inp') || name === 'if' || is('outputformat', 'o') || name === 'of'
    || is('configurationname', 'config') || is('version', 'v') || is('psconsolefile', 'psc')
    || is('custompipename', 'cus') || is('settingsfile', 'se') || is('encodedarguments', 'encodeda')) return 'valued';
  return 'switch';
}

/**
 * Words joined back into one command line. A single word is the whole command
 * line as it was quoted (`cmd /c "rd /s /q C:\"`); among several, a word that
 * holds a space was one quoted argument and is quoted again.
 */
function join(words: readonly string[]): string {
  if (words.length === 1) return words[0]!.trim();
  return words.map(word => (/\s/.test(word) ? `"${word}"` : word)).join(' ').trim();
}

function decodeEncodedCommand(value: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const text = Buffer.from(value, 'base64').toString('utf16le');
  return /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+$/.test(text) ? text : null;
}

function fromPowerShell(args: readonly string[]): Launched[] {
  let cwd: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const parameter = powershellParameter(args[index]!);
    if (parameter === 'command') return [{ command: join(args.slice(index + 1)), ...(cwd !== undefined && { cwd }) }];
    if (parameter === 'encodedcommand') {
      const decoded = decodeEncodedCommand(args[index + 1] ?? '');
      return decoded === null ? [] : [{ command: decoded, ...(cwd !== undefined && { cwd }) }];
    }
    if (parameter === 'file') return [];
    if (parameter === 'workingdirectory') cwd = args[++index];
    else if (parameter === 'valued') index++;
    else if (parameter === null) {
      // No `-Command`: Windows PowerShell runs the rest as a command. PowerShell 7 reads a
      // file name here, so this is the wider of the two readings.
      return [{ command: join(args.slice(index)), ...(cwd !== undefined && { cwd }) }];
    }
  }
  return [];
}

function fromStartProcess(args: readonly string[]): Launched[] {
  let program: string | undefined;
  const programArgs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const name = /^-([A-Za-z]+)$/.exec(args[index]!)?.[1]?.toLowerCase();
    if (name === undefined) {
      if (program === undefined) program = args[index];
      else programArgs.push(args[index]!.replace(/,$/, ''));
    } else if ('filepath'.startsWith(name)) {
      program = args[++index];
    } else if ('argumentlist'.startsWith(name) || name === 'args') {
      while (index + 1 < args.length && !/^-[A-Za-z]+$/.test(args[index + 1]!)) programArgs.push(args[++index]!.replace(/,$/, ''));
    } else if (/^(verb|workingdirectory|windowstyle|credential|redirectstandard\w*)$/.test(name)) {
      index++;
    }
  }
  return program === undefined ? [] : [{ command: `${program} ${programArgs.join(' ')}`.trim() }];
}

/** `for [/d] %v in (a b) do body`: the body once per item. Other forms keep the variable, which stays unread. */
function fromFor(raw: string): Launched[] {
  const match = /^\s*for\s+((?:\/[A-Za-z]\s+(?:"[^"]*"\s+)?)*)%%?([A-Za-z])\s+in\s*\(([^)]*)\)\s*do\s+(.+)$/is.exec(raw);
  if (!match) return [];
  const [, switches = '', variable, set = '', body = ''] = match;
  const items = /\/[rlf]/i.test(switches) ? [] : set.split(/[\s,;]+/).filter(Boolean);
  const reference = new RegExp(`%%?${variable}`, 'g');
  return items.length === 0
    ? [{ command: body }]
    : items.map(item => ({ command: body.replace(reference, () => item) }));
}

/** `forfiles /p DIR /s /c "cmd /c del @path"`: the command once per file found under DIR. */
function fromForfiles(args: readonly string[]): Launched[] {
  const valueOf = (flag: string) => {
    const at = args.findIndex(arg => arg.toLowerCase() === flag);
    return at === -1 ? undefined : args[at + 1];
  };
  const command = valueOf('/c');
  if (command === undefined) return [];
  const directory = (valueOf('/p') ?? '.').replace(/[\\/]+$/, '');
  // With /s the files come from the whole tree, so a delete of each is a delete of the tree.
  const everything = args.some(arg => arg.toLowerCase() === '/s') ? `${directory}\\` : `${directory}\\*`;
  const deletes = /\b(del|erase|rd|rmdir|remove-item|ri)\b/i.test(command);
  return [{ command: command.replace(/@(path|file)\b/gi, () => `"${everything}"`) },
    ...(deletes && everything.endsWith('\\') ? [{ command: `rd /s /q "${everything}"` }] : [])];
}

/**
 * The command text `verb` runs, given its dequoted arguments and the raw text
 * of the whole command. Empty when it runs none, or none that can be read.
 */
export function commandsLaunchedBy(verb: string, args: readonly string[], raw: string): Launched[] {
  switch (verb) {
    case 'cmd': {
      const at = args.findIndex(arg => /^\/[ck]$/i.test(arg));
      const command = at === -1 ? '' : join(args.slice(at + 1));
      return command ? [{ command }] : [];
    }
    case 'powershell':
    case 'pwsh':
      return fromPowerShell(args).filter(launched => launched.command !== '');
    case 'iex':
    case 'invoke-expression': {
      const command = join(args.filter(arg => !/^-command$/i.test(arg)));
      return command ? [{ command }] : [];
    }
    case 'start-process':
    case 'saps':
    case 'start':
      return fromStartProcess(args);
    case 'if': {
      // `if [not] exist PATH command`.
      const at = args.findIndex(arg => arg.toLowerCase() === 'exist');
      const command = at === -1 ? '' : join(args.slice(at + 2));
      return command ? [{ command }] : [];
    }
    case 'for':
      return fromFor(raw);
    case 'forfiles':
      return fromForfiles(args);
    default:
      return [];
  }
}
