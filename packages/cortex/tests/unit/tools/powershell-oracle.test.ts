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
// with them here; where they do not, the comparison is skipped.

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
    expect(readFileSync(file('commands.json'), 'utf8'), 'run with UPDATE_POWERSHELL_ORACLE=1 to regenerate commands.json').toBe(expected);
  });

  it('never runs a fixture: the script only calls the parser', () => {
    const script = readFileSync(file('parse-with-powershell.ps1'), 'utf8');
    const code = script.replace(/<#[\s\S]*?#>/g, '').replace(/#.*$/gm, '');
    expect(code).toContain('::ParseInput(');
    expect(code).not.toMatch(/Invoke-Expression|\biex\b|Invoke-Command|Start-Process|\[scriptblock\]|\.Invoke\(|&\s*\$/i);
  });
});

describe.each(['oracle.core.json', 'oracle.desktop.json'])('the PowerShell front end against %s', (name) => {
  const present = existsSync(file(name));
  let parser: PowerShellParser;
  let oracle: Oracle;
  beforeAll(async () => {
    if (!present) return;
    parser = await loadPowerShellParser();
    oracle = JSON.parse(readFileSync(file(name), 'utf8').replace(/^\uFEFF/, '')) as Oracle;
  });

  it.skipIf(!present)('covers the fixtures as they are now', () => {
    expect(oracle.results.map(result => result.source)).toEqual(ORACLE_FIXTURES);
  });

  it.skipIf(!present)('never reads as understood what PowerShell rejects', () => {
    const wrong = oracle.results
      .filter(result => result.errors.length > 0 && parser.parse(result.source).uncertain.length === 0)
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
