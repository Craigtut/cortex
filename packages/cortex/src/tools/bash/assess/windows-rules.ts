/**
 * The assessment's rules for Windows, where the shell is PowerShell and the
 * text it hands to `cmd`: what its commands mean and which variables the
 * system sets. Paths are `windows-paths.ts`; cmdlet names and parameters are
 * `cmdlets.ts`; what each command writes is `windows-write-targets.ts`.
 */

import { plainValue, type ParsedCommand, type ParsedScript } from '../parse/model.js';
import { bindArguments, identifyCommand, type CmdletParameters } from './cmdlets.js';
import type { AssessContext, AssessRules, ShellRules, Values } from './rules.js';
import { windowsPathRules } from './windows-paths.js';
import { windowsRedirectTargets, windowsWriteTargetsOf } from './windows-write-targets.js';

/** Commands that run PowerShell text in this session, so variables and the directory may change unseen. */
const RUNS_IN_THIS_SESSION = new Set(['.', 'invoke-expression', 'import-module', 'pop-location']);
/** Cmdlets that set a variable named by an argument. */
const SETS_VARIABLES = new Set(['set-variable', 'new-variable', 'remove-variable', 'clear-variable']);
/** A common parameter that stores a cmdlet's output in a variable: `-OutVariable x`, `-ov x`. */
const VARIABLE_PARAMETER = /^-(?:ov|pv|ev|wv|iv|variable|outv\w*|pipelinev\w*|errorv\w*|warningv\w*|informationv\w*)$/i;
const FETCHES = new Set(['invoke-webrequest', 'invoke-restmethod', 'start-bitstransfer', 'curl', 'wget', 'certutil', 'bitsadmin']);
/** Programs that run the file named by their first operand. */
const RUNS_A_FILE = /^(?:\.|invoke-item|python[\d.]*|py|node|perl|ruby|php|cscript|wscript|mshta|rundll32|regsvr32|msiexec)$/;

const LOCATION: CmdletParameters = { positional: ['path'], valued: ['literalpath', 'stackname'], switches: ['passthru'], aliases: { pspath: 'literalpath', lp: 'literalpath' } };
const START_PROCESS: CmdletParameters = {
  positional: ['filepath', 'argumentlist'],
  valued: ['verb', 'workingdirectory', 'credential', 'windowstyle', 'redirectstandardoutput', 'redirectstandarderror', 'redirectstandardinput'],
  switches: ['wait', 'passthru', 'nonewwindow', 'usenewenvironment'],
  aliases: { args: 'argumentlist' },
};

export function windowsRules(script: ParsedScript, context: AssessContext): AssessRules {
  return { paths: windowsPathRules(context), shell: windowsShellRules(script, context) };
}

function windowsShellRules(script: ParsedScript, context: AssessContext): ShellRules {
  const identity = (command: ParsedCommand) => {
    const name = plainValue(command.wrapped?.name ?? command.name);
    return name === null ? null : identifyCommand(name);
  };
  const args = (command: ParsedCommand) => command.wrapped?.args ?? command.args;
  const argumentTexts = (command: ParsedCommand) => args(command).map(word => plainValue(word)?.toLowerCase() ?? null);
  const runsSession = (command: ParsedCommand) => RUNS_IN_THIS_SESSION.has(identity(command)?.name ?? '');

  const names = script.commands.map(command => identity(command)?.name ?? null);
  const assigned = new Set(script.commands.flatMap(command => command.assignments.map(assignment => assignment.name)));
  const variablesKnown = !names.some(name => name !== null && (RUNS_IN_THIS_SESSION.has(name) || SETS_VARIABLES.has(name)))
    && !script.commands.some(command => args(command).some(word => VARIABLE_PARAMETER.test(plainValue(word) ?? '')));

  const directories = {
    systemRoot: context.windows?.systemRoot ?? 'C:\\Windows',
    programFiles: context.windows?.programFiles ?? 'C:\\Program Files',
    programFilesX86: context.windows?.programFilesX86 ?? 'C:\\Program Files (x86)',
    programData: context.windows?.programData ?? 'C:\\ProgramData',
  };
  const home = context.home.replace(/\//g, '\\').replace(/\\+$/, '');
  const profiles = ['PowerShell', 'WindowsPowerShell'].map(folder => `${home}\\Documents\\${folder}\\Microsoft.PowerShell_profile.ps1`);
  /** Variables Windows and PowerShell set, by lower-case name. Each holds unless the script assigns it. */
  const specials: Record<string, string[]> = {
    home: [home],
    'env:userprofile': [home],
    'env:home': [home],
    'env:systemroot': [directories.systemRoot],
    'env:windir': [directories.systemRoot],
    'env:systemdrive': [directories.systemRoot.slice(0, 2)],
    'env:programfiles': [directories.programFiles],
    'env:programw6432': [directories.programFiles],
    'env:programfiles(x86)': [directories.programFilesX86],
    'env:programdata': [directories.programData],
    'env:allusersprofile': [directories.programData],
    'env:appdata': [`${home}\\AppData\\Roaming`],
    'env:localappdata': [`${home}\\AppData\\Local`],
    'env:temp': [`${home}\\AppData\\Local\\Temp`],
    'env:tmp': [`${home}\\AppData\\Local\\Temp`],
    pshome: [`${directories.systemRoot}\\System32\\WindowsPowerShell\\v1.0`],
    // Which of the two exists depends on the PowerShell that runs; both are startup files.
    profile: profiles,
    // `> $null` discards: an empty name is no target.
    null: [''],
    true: ['True'],
    false: ['False'],
  };

  const special = (name: string, cwd: string | null): Values | undefined => {
    const key = name.toLowerCase();
    if (key === 'pwd') return cwd === null || assigned.has(key) ? null : [cwd];
    const values = specials[key];
    if (values === undefined) return undefined;
    return assigned.has(key) ? null : values;
  };

  return {
    baseName: command => identity(command)?.name ?? null,
    elevatedBy(command) {
      const via = command.wrapped?.via.find(wrapper => wrapper === 'sudo' || wrapper === 'gsudo');
      if (via) return via;
      const name = identity(command)?.name;
      if (name === 'runas') return 'runas';
      if (name !== 'start-process') return null;
      const verb = bindArguments(args(command), START_PROCESS).values.get('verb');
      return verb && plainValue(verb)?.toLowerCase() === 'runas' ? 'Start-Process -Verb RunAs' : null;
    },
    special,
    variablesKnown,
    // PowerShell does not split a value into words, but a cmdlet expands the
    // pattern characters in it, so such a value is not one path.
    unreliableValue: /[*?[]/,
    alternatives: () => null,
    // The floor's Windows reader has no escape for a quote inside quotes.
    quote: value => (/['\r\n]/.test(value) ? null : `'${value}'`),
    onlyAssigns: command => command.name === null,
    directoryChange(command) {
      const id = identity(command);
      if (id === null || command.background) return null;
      // `D:` switches drive, to whatever directory was last used there.
      if (/^[a-z]:$/.test(id.written) || runsSession(command)) return 'unknown';
      // `cd..` and `cd\` are functions PowerShell defines; cmd reads them the same way.
      const glued = /^(?:cd|chdir)(\.\.|\\|\/)$/.exec(id.written);
      if (glued) return { operands: [{ source: glued[1]!, parts: [{ kind: 'literal', value: glued[1]! }] }] };
      if (id.name !== 'set-location' && id.name !== 'push-location') return null;
      // cmd's `cd /d` changes drive as well.
      const bound = bindArguments(args(command).filter(word => plainValue(word)?.toLowerCase() !== '/d'), LOCATION);
      const target = bound.values.get('path') ?? bound.values.get('literalpath');
      // With no operand, PowerShell 7 goes home and Windows PowerShell stays put.
      return target ? { operands: [target] } : 'unknown';
    },
    directoryWithoutOperand: () => null,
    // `cd -` and `cd +` walk the location history.
    directoryIsElsewhere: target => target === '-' || target === '+',
    targets: windowsWriteTargetsOf,
    redirectTargets: windowsRedirectTargets,
    downloads: target => FETCHES.has(identifyCommand(target.by).name) || FETCHES.has(target.by),
    filesRun(command) {
      const id = identity(command);
      if (id === null) return [];
      const words = args(command);
      const texts = argumentTexts(command);
      if (id.name === 'powershell' || id.name === 'pwsh') {
        const at = texts.findIndex(text => text !== null && /^-f(?:i(?:le?)?)?$/.test(text));
        return at === -1 ? [] : words.slice(at + 1, at + 2);
      }
      if (id.name === 'cmd') {
        const at = texts.findIndex(text => text === '/c' || text === '/k');
        return at === -1 ? [] : words.slice(at + 1, at + 2);
      }
      if (id.name === 'start-process') {
        const file = bindArguments(words, START_PROCESS).values.get('filepath');
        return file ? [file] : [];
      }
      return RUNS_A_FILE.test(id.name) ? words.filter((_, index) => !/^[-/]/.test(texts[index] ?? '')).slice(0, 1) : [];
    },
    schedules(command) {
      const id = identity(command);
      if (id === null) return null;
      const texts = argumentTexts(command);
      const by = id.written;
      if (id.name === 'schtasks' && texts.some(text => text === '/create' || text === '/change')) return { path: 'a scheduled task', by };
      if (/^(?:register|set|new)-scheduledtask$/.test(id.name)) return { path: 'a scheduled task', by };
      // `sc create` and `sc config` set what a service runs; in Windows PowerShell `sc` is also Set-Content.
      if (id.written === 'sc' && (texts[0] === 'create' || texts[0] === 'config')) return { path: 'a Windows service', by };
      if (id.name === 'new-service' || id.name === 'set-service') return { path: 'a Windows service', by };
      if (id.name === 'setx') return { path: 'the environment of every later program', by };
      return null;
    },
    pathPieces(value) {
      // The path may follow an option: `-Name:path`, `/flag:path`, `--key=path`.
      const attached = /^[-/][\w-]+[:=](.+)$/.exec(value)?.[1];
      return [value, ...(attached === undefined ? [] : [attached])].filter(piece => piece !== '' && !piece.startsWith('-'));
    },
  };
}
