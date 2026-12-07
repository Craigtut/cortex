/**
 * The PowerShell front end: a command string in, the structured view out.
 *
 * It produces the same `ParsedScript` the bash front end does, for a small
 * literal subset of PowerShell, and records everything outside that subset in
 * `uncertain`. Text handed to another interpreter (`cmd /c`, a nested
 * `powershell -Command`, `Invoke-Expression`) is parsed in turn, cmd text by
 * the cmd reader, and its commands are added to the same script. A consumer
 * must read a non-empty `uncertain` as "not understood", never as "nothing
 * found".
 */

import type { Parser } from 'web-tree-sitter';
import { readCmdSyntax } from './cmd-syntax.js';
import { loadPowerShellGrammar } from './grammar.js';
import { plainValue, type ParsedCommand, type ParsedScript, type Word } from './model.js';
import { DEFAULT_MAX_LENGTH } from './parse-bash.js';
import { readPowerShellSyntax } from './powershell-syntax.js';
import { withPlainSpacing } from './powershell-words.js';
import { launcherVerb, windowsNestedScriptsOf, type WindowsDialect } from './windows-nested-scripts.js';

/** Longer than this is not parsed at all. */
const MAX_SOURCE_LENGTH = 1_000_000;
const DEFAULT_MAX_PARSE_MS = 1_000;
const MAX_NESTING = 5;
/** Commands that run the command after them with more rights: `sudo` for Windows, gsudo. */
const ELEVATORS = new Set(['sudo', 'gsudo']);

export interface PowerShellParseOptions {
  maxLength?: number;
  maxParseMs?: number;
}

export interface PowerShellParser {
  parse(source: string, options?: PowerShellParseOptions): ParsedScript;
}

/** Load the grammar once; parsing is synchronous afterwards. Rejects if the grammar cannot be loaded. */
export async function loadPowerShellParser(): Promise<PowerShellParser> {
  const parser = await loadPowerShellGrammar();
  return {
    parse(source, options = {}) {
      const script: ParsedScript = { commands: [], scopes: [], uncertain: [] };
      parseInto(parser, script, source, { dialect: 'powershell', kind: 'script', parent: null, depth: 0 }, {
        maxLength: options.maxLength ?? DEFAULT_MAX_LENGTH,
        deadline: Date.now() + (options.maxParseMs ?? DEFAULT_MAX_PARSE_MS),
      });
      return script;
    },
  };
}

interface Placement {
  dialect: WindowsDialect;
  kind: 'script' | 'nested-script';
  parent: number | null;
  depth: number;
  /** The directory the nested script starts in, when its launcher sets one. */
  cwd?: string;
}

interface Limits {
  maxLength: number;
  deadline: number;
}

function parseInto(parser: Parser, script: ParsedScript, source: string, at: Placement, limits: Limits): void {
  if (source.length > MAX_SOURCE_LENGTH) {
    script.uncertain.push({ reason: 'too-long', detail: `${source.length} characters` });
    return;
  }
  if (source.length > limits.maxLength) {
    script.uncertain.push({ reason: 'too-long', detail: `${source.length} characters` });
  }

  const firstCommand = script.commands.length;
  let scope: number;
  if (at.dialect === 'cmd') {
    scope = readCmdSyntax(source, script, at.parent);
  } else {
    // Only spacing differs, never length, so the reader's positions hold for both.
    source = withPlainSpacing(source);
    const tree = parser.parse(source, null, { progressCallback: () => Date.now() > limits.deadline });
    if (!tree) {
      script.uncertain.push({ reason: 'parse-limit', detail: 'parsing took too long' });
      return;
    }
    try {
      scope = readPowerShellSyntax(tree.rootNode, source, script, at.kind, at.parent);
    } finally {
      tree.delete();
    }
  }
  if (at.cwd !== undefined) script.commands.splice(firstCommand, 0, changeDirectory(at.cwd, scope));
  const lastCommand = script.commands.length;

  // Nested scripts append to the same list; only this parse's own commands are examined here.
  for (let index = firstCommand; index < lastCommand; index++) {
    const command = script.commands[index]!;
    readElevator(command, script);
    const nested = windowsNestedScriptsOf(command, at.dialect);
    if (!nested) continue;
    if (nested.unread) script.uncertain.push(nested.unread);
    for (const launched of nested.scripts) {
      if (at.depth >= MAX_NESTING) {
        script.uncertain.push({ reason: 'dynamic-script', detail: 'scripts nested too deeply' });
        break;
      }
      parseInto(parser, script, launched.text, {
        dialect: launched.dialect,
        kind: 'nested-script',
        parent: command.scope,
        depth: at.depth + 1,
        ...(launched.cwd !== undefined && { cwd: launched.cwd }),
      }, limits);
    }
  }
}

/** `pwsh -WorkingDirectory C:\ -c '…'`: the nested script starts somewhere else, which a `Set-Location` says. */
function changeDirectory(directory: string, scope: number): ParsedCommand {
  const literal = (value: string): Word => ({ source: value, parts: [{ kind: 'literal', value }] });
  return {
    name: literal('Set-Location'),
    args: [literal('-LiteralPath'), literal(directory)],
    assignments: [],
    redirects: [],
    source: `Set-Location -LiteralPath ${directory}`,
    scope,
    connector: null,
    background: false,
    wrapped: null,
  };
}

/** `sudo cmd …`, `gsudo cmd …`: the command after it is what runs. An option makes that unreadable. */
function readElevator(command: ParsedCommand, script: ParsedScript): void {
  const name = plainValue(command.name);
  if (name === null || !ELEVATORS.has(launcherVerb(name))) return;
  const [first, ...rest] = command.args;
  if (!first) return;
  const text = plainValue(first);
  if (text !== null && /^[-/]/.test(text)) {
    script.uncertain.push({ reason: 'wrapper-options', detail: `${launcherVerb(name)} ${text}` });
    return;
  }
  command.wrapped = { name: first, args: rest, via: [launcherVerb(name)], open: false };
}
