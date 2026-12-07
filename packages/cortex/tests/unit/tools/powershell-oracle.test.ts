import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ParsedCommand, ParsedScript, Word } from '../../../src/tools/bash/parse/model.js';
import { loadPowerShellParser, type PowerShellParser } from '../../../src/tools/bash/parse/parse-powershell.js';
import { ORACLE_FIXTURES } from './powershell-oracle/fixtures.js';

// PowerShell's own parser is the oracle for the PowerShell front end. On a
// Windows machine, `powershell-oracle/parse-with-powershell.ps1` writes how
// `pwsh` and `powershell.exe` parse each fixture (parse only: no fixture is
// ever run). Where those files exist, the front end's reading is compared
// with them here; where they do not, the comparison is skipped. The files from
// the last Windows CI run are committed beside the script (CI keeps them as the
// `powershell-oracle` artifact); after changing the fixtures, take the new ones
// from that artifact.

const file = (name: string) => fileURLToPath(new URL(`./powershell-oracle/${name}`, import.meta.url));

interface OracleElement {
  kind: string;
  text: string;
  value: string | null;
  argument?: OracleElement;
  items?: OracleElement[];
}
interface OracleCommand {
  name: string | null;
  nameText: string;
  invocation: string;
  elements: OracleElement[];
  redirects: Array<{ kind: string; text: string; stream: string; target?: string; append?: boolean }>;
}
interface OracleResult {
  source: string;
  errors: string[];
  commands: OracleCommand[];
}
interface Oracle {
  edition: string;
  version: string;
  results: OracleResult[];
}

/** One spelling for what both parsers may write differently without meaning anything different. */
const sameSpelling = (text: string) => text
  .replace(/^[\u2013\u2014\u2015](?=[A-Za-z_?])/, '-')
  .replace(/\s*,\s*/g, ',')
  .replace(/:\s+/, ':');

/** The text a command receives for a word, when nothing in it is expanded. */
function staticText(word: Word): string | null {
  let text = '';
  for (const part of word.parts) {
    if (part.kind === 'literal') text += part.value;
    else if (part.kind === 'glob') text += part.pattern;
    else if (part.kind === 'home') text += '~';
    else return null;
  }
  return text;
}

/** The commands of the script itself: nested scripts are text to PowerShell's parser. */
function ownCommands(script: ParsedScript): ParsedCommand[] {
  const nested = (scope: number): boolean => {
    for (let current: number | null = scope; current !== null; current = script.scopes[current]!.parent) {
      if (script.scopes[current]!.kind === 'nested-script') return true;
    }
    return false;
  };
  return script.commands.filter(command => command.name !== null && !nested(command.scope));
}

/** The front end's command in the oracle's terms: dot-sourcing is an invocation there, not a name. */
function inOracleTerms(command: ParsedCommand): { name: Word; args: Word[] } {
  const name = command.name!;
  return name.source === '.' && command.args.length > 0
    ? { name: command.args[0]!, args: command.args.slice(1) }
    : { name, args: command.args };
}

describe('the PowerShell oracle fixtures', () => {
  it('keeps the list the script reads in step with the fixtures', () => {
    const expected = `${JSON.stringify(ORACLE_FIXTURES, null, 2)}\n`;
    if (process.env['UPDATE_POWERSHELL_ORACLE'] === '1') writeFileSync(file('commands.json'), expected);
    // A Windows checkout may turn the line endings into CRLF; the list is the same.
    const written = readFileSync(file('commands.json'), 'utf8').replace(/\r\n/g, '\n');
    expect(written, 'run with UPDATE_POWERSHELL_ORACLE=1 to regenerate commands.json').toBe(expected);
  });

  it('never runs a fixture: the script only calls the parser', () => {
    const script = readFileSync(file('parse-with-powershell.ps1'), 'utf8');
    const code = script.replace(/<#[\s\S]*?#>/g, '').replace(/#.*$/gm, '');
    expect(code).toContain('::ParseInput(');
    expect(code).not.toMatch(/Invoke-Expression|\biex\b|Invoke-Command|Start-Process|\[scriptblock\]|\.Invoke\(|&\s*\$/i);
  });
});

/**
 * Errors Windows PowerShell 5.1 gives for syntax PowerShell 7 added: `&&` and
 * `||` between pipelines, and `&` to run in the background. The front end reads
 * PowerShell 7's grammar. Windows PowerShell parses a whole script before it
 * runs any of it, so a script it rejects runs nothing, and reading that script
 * the way PowerShell 7 would can never misjudge something that runs.
 */
const NEWER_SYNTAX_ERRORS = new Set(['InvalidEndOfLine', 'AmpersandNotAllowed']);
const coreOracle: Oracle | null = existsSync(file('oracle.core.json'))
  ? JSON.parse(readFileSync(file('oracle.core.json'), 'utf8').replace(/^\uFEFF/, '')) as Oracle
  : null;

/** Windows PowerShell rejected it only for newer syntax, and PowerShell 7 parsed the same text cleanly. */
function newerSyntaxOnly(oracle: Oracle, result: OracleResult): boolean {
  if (oracle.edition !== 'desktop' || coreOracle === null) return false;
  if (!result.errors.every(error => NEWER_SYNTAX_ERRORS.has(error))) return false;
  const core = coreOracle.results.find(entry => entry.source === result.source);
  return core !== undefined && core.errors.length === 0;
}

describe.each(['oracle.core.json', 'oracle.desktop.json'])('the PowerShell front end against %s', (name) => {
  const present = existsSync(file(name));
  let parser: PowerShellParser;
  let oracle: Oracle;
  beforeAll(async () => {
    if (!present) return;
    parser = await loadPowerShellParser();
    oracle = JSON.parse(readFileSync(file(name), 'utf8').replace(/^\uFEFF/, '')) as Oracle;
  });

  // Only Windows can regenerate the files, and CI does so on every run before
  // this test, so that is where they must match the fixtures exactly. Elsewhere
  // the committed files are compared for the fixtures they cover.
  it.skipIf(!present || process.platform !== 'win32')('covers the fixtures as they are now', () => {
    expect(oracle.results.map(result => result.source)).toEqual(ORACLE_FIXTURES);
  });

  it.skipIf(!present)('never reads as understood what PowerShell rejects', () => {
    const wrong = oracle.results
      .filter(result => result.errors.length > 0 && parser.parse(result.source).uncertain.length === 0)
      .filter(result => !newerSyntaxOnly(oracle, result))
      .map(result => result.source);
    expect(wrong).toEqual([]);
  });

  it.skipIf(!present)('reads the same commands and arguments wherever it claims a full reading', () => {
    const differences: string[] = [];
    let compared = 0;
    for (const result of oracle.results) {
      const script = parser.parse(result.source);
      if (script.uncertain.length > 0 || result.errors.length > 0) continue;
      compared++;
      const ours = ownCommands(script).map(inOracleTerms);
      const theirs = result.commands;
      const summary = (list: string[][]) => JSON.stringify(list);
      const oursText = ours.map(command => [command.name.source, ...command.args.map(arg => arg.source)].map(sameSpelling));
      const theirsText = theirs.map(command => [command.nameText, ...command.elements.map(element => element.text)].map(sameSpelling));
      if (summary(oursText) !== summary(theirsText)) {
        differences.push(`${result.source}\n  front end:  ${summary(oursText)}\n  PowerShell: ${summary(theirsText)}`);
        continue;
      }
      // Where PowerShell gives a constant string, the value after quotes and escapes must match too.
      ours.forEach((command, index) => {
        command.args.forEach((arg, position) => {
          const element = theirs[index]!.elements[position]!;
          const mine = staticText(arg);
          if (!element.kind.startsWith('String:') || mine === null || mine === element.value) return;
          differences.push(`${result.source}\n  value of ${element.text}: front end ${JSON.stringify(mine)}, PowerShell ${JSON.stringify(element.value)}`);
        });
      });
      const ourRedirects = ownCommands(script).flatMap(command => command.redirects)
        .filter(redirect => redirect.effect === 'write')
        .map(redirect => [redirect.operator.includes('>>'), redirect.target?.source ?? null]);
      const theirRedirects = theirs.flatMap(command => command.redirects)
        .filter(redirect => redirect.kind === 'FileRedirectionAst')
        .map(redirect => [redirect.append === true, redirect.target ?? null]);
      if (theirs.length > 0 && JSON.stringify(ourRedirects) !== JSON.stringify(theirRedirects)) {
        differences.push(`${result.source}\n  redirects: front end ${JSON.stringify(ourRedirects)}, PowerShell ${JSON.stringify(theirRedirects)}`);
      }
    }
    expect(compared, 'no fixture was read in full, so nothing was compared').toBeGreaterThan(50);
    expect(differences.join('\n\n')).toBe('');
  });
});
