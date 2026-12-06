/**
 * The bash front end: a command string in, the structured view out.
 *
 * Text handed to another shell is parsed in turn and its commands are added to
 * the same script, so a consumer walks one list. Anything that keeps the view
 * from being complete is recorded in `uncertain`; a consumer must read a
 * non-empty `uncertain` as "not understood", never as "nothing found".
 */

import type { Parser } from 'web-tree-sitter';
import { readBashSyntax } from './bash-syntax.js';
import { loadBashGrammar } from './grammar.js';
import { literalValue, type ParsedScript, type Redirect } from './model.js';
import { nestedScriptOf } from './nested-scripts.js';
import { foldCase, unwrapCommand } from './wrappers.js';

/** Analysed length limit, not counting heredoc bodies (agents write whole files through them). */
export const DEFAULT_MAX_LENGTH = 10_000;
/** Longer than this is not parsed at all. */
const MAX_SOURCE_LENGTH = 1_000_000;
const DEFAULT_MAX_PARSE_MS = 1_000;
const MAX_NESTING = 5;

export interface BashParseOptions {
  maxLength?: number;
  maxParseMs?: number;
  /** Read command names without regard to case, as a case-insensitive file system resolves them (macOS). */
  foldCommandNames?: boolean;
}

export interface BashParser {
  parse(source: string, options?: BashParseOptions): ParsedScript;
}

/** Load the grammar once; parsing is synchronous afterwards. Rejects if the grammar cannot be loaded. */
export async function loadBashParser(): Promise<BashParser> {
  const parser = await loadBashGrammar();
  return {
    parse(source, options = {}) {
      const script: ParsedScript = { commands: [], scopes: [], uncertain: [] };
      parseInto(parser, script, source, { kind: 'script', parent: null, depth: 0 }, {
        maxLength: options.maxLength ?? DEFAULT_MAX_LENGTH,
        deadline: Date.now() + (options.maxParseMs ?? DEFAULT_MAX_PARSE_MS),
        foldNames: options.foldCommandNames === true,
      });
      return script;
    },
  };
}

interface Placement {
  kind: 'script' | 'nested-script' | 'substitution';
  parent: number | null;
  depth: number;
}

/** The text a plain `echo` or `printf '%s'` stage writes into the pipe, when every word is literal. */
function echoedText(producer: ParsedScript['commands'][number] | undefined, consumerScope: number, script: ParsedScript): string | null {
  if (!producer || producer.wrapped || producer.redirects.length > 0) return null;
  // Both must be stages of the same pipeline.
  if (script.scopes[producer.scope]?.parent !== script.scopes[consumerScope]?.parent) return null;
  if (script.scopes[producer.scope]?.kind !== 'pipeline-stage') return null;
  const name = literalValue(producer.name);
  const args = producer.args.map(literalValue);
  if (args.some(arg => arg === null)) return null;
  const words = args as string[];
  if (name === 'printf') {
    // One argument with no conversions is printed as written, bar `\n` and `\t`.
    const [format, ...rest] = words;
    if (format === undefined || rest.length > 0 || format.startsWith('-') || format.includes('%')) return null;
    const text = format.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
    return text.includes('\\') ? null : text;
  }
  if (name !== 'echo') return null;
  // `echo -e` rewrites escapes, and some shells' echo does so without it: a
  // backslash means the text that arrives is not the text written here.
  if (words.some(word => word.includes('\\'))) return null;
  if (words.length > 0 && /^-[neE]+$/.test(words[0]!)) return /e/.test(words[0]!) ? null : words.slice(1).join(' ');
  return words.join(' ');
}

interface Limits {
  maxLength: number;
  deadline: number;
  foldNames: boolean;
}

function parseInto(parser: Parser, script: ParsedScript, source: string, at: Placement, limits: Limits): void {
  if (source.length > MAX_SOURCE_LENGTH) {
    script.uncertain.push({ reason: 'too-long', detail: `${source.length} characters` });
    return;
  }

  const tree = parser.parse(source, null, { progressCallback: () => Date.now() > limits.deadline });
  if (!tree) {
    script.uncertain.push({ reason: 'parse-limit', detail: 'parsing took too long' });
    return;
  }

  const firstCommand = script.commands.length;
  const firstScope = script.scopes.length;
  try {
    readBashSyntax(tree.rootNode, source, script, at.kind, at.parent);
  } finally {
    tree.delete();
  }
  const lastCommand = script.commands.length;
  const lastScope = script.scopes.length;

  const heredocLength = [
    ...script.commands.slice(firstCommand).flatMap(command => command.redirects),
    ...script.scopes.slice(firstScope).flatMap(scope => scope.redirects),
  ].reduce((total, redirect: Redirect) => total + (redirect.heredoc?.body.length ?? 0), 0);
  if (source.length - heredocLength > limits.maxLength) {
    script.uncertain.push({ reason: 'too-long', detail: `${source.length - heredocLength} characters` });
  }

  // The grammar reads `$(…)` in a heredoc body but leaves backticks as text,
  // and the shell runs both. Read each backtick span as the substitution it is.
  const owners = [
    ...script.commands.slice(firstCommand, lastCommand).map(command => ({ redirects: command.redirects, scope: command.scope })),
    ...script.scopes.slice(firstScope, lastScope).map((scope, offset) => ({ redirects: scope.redirects, scope: firstScope + offset })),
  ];
  for (const owner of owners) {
    for (const redirect of owner.redirects) {
      if (!redirect.heredoc?.expands || !redirect.heredoc.body.includes('`')) continue;
      const body = redirect.heredoc.body;
      const spans = [...body.matchAll(/(?<!\\)`((?:[^`\\]|\\.)*)`/g)];
      const unpaired = body.replace(/(?<!\\)`(?:[^`\\]|\\.)*`/g, '').replace(/\\`/g, '').includes('`');
      if (unpaired || at.depth >= MAX_NESTING) {
        script.uncertain.push({ reason: 'unmodelled', detail: 'backticks in a heredoc body' });
        continue;
      }
      for (const span of spans) {
        parseInto(parser, script, span[1]!, { kind: 'substitution', parent: owner.scope, depth: at.depth + 1 }, limits);
      }
    }
  }

  // Nested scripts append to the same list; only this parse's own commands are examined here.
  for (let index = firstCommand; index < lastCommand; index++) {
    const command = script.commands[index]!;
    if (command.name) {
      if (limits.foldNames) command.name = foldCase(command.name);
      const unwrapped = unwrapCommand(command.name, command.args, limits.foldNames);
      if (unwrapped.readable) command.wrapped = unwrapped.wrapped;
      else script.uncertain.push({ reason: 'wrapper-options', detail: unwrapped.detail });
    }

    let nested = nestedScriptOf(command);
    if (!nested) continue;
    // `echo 'text' | sh`: the script is in the command after all.
    if (nested.text === null && command.connector === '|') {
      const fed = echoedText(script.commands[index - 1], command.scope, script);
      if (fed !== null) nested = { text: fed, dynamic: null };
    }
    if (nested.dynamic) script.uncertain.push({ reason: 'dynamic-script', detail: nested.dynamic });
    if (nested.text === null) continue;
    if (at.depth >= MAX_NESTING) {
      script.uncertain.push({ reason: 'dynamic-script', detail: 'scripts nested too deeply' });
      continue;
    }
    parseInto(parser, script, nested.text, { kind: 'nested-script', parent: command.scope, depth: at.depth + 1 }, limits);
  }
}
