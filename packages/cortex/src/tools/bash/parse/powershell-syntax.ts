/**
 * Reads a tree-sitter-powershell syntax tree into the structured view in
 * `model.ts`.
 *
 * The grammar is approximate, so the reader trusts it for structure only and
 * accepts a small literal subset: pipelines and statement lists, commands with
 * a readable name, and arguments that are bare words, numbers, quoted strings,
 * parameters and simple variable references, plus `>` and `>>` redirects.
 * Everything else is recorded in `uncertain` and still searched for commands,
 * so a construct that is not modelled can make a script "not understood" but
 * cannot hide a command. Three checks keep a grammar mistake from passing as
 * a clean reading: a syntax error is always uncertain, every argument must be
 * delimited in the source the way the tree says it is, and every byte of the
 * source must belong to a node that was read.
 */

import type { Node } from 'web-tree-sitter';
import type {
  Assignment,
  Connector,
  ParsedCommand,
  ParsedScript,
  Redirect,
  ScopeKind,
  UncertaintyReason,
  Word,
} from './model.js';
import { ArgumentList } from './powershell-arguments.js';
import {
  bareParts,
  compoundParts,
  listWord,
  literalWord,
  looseCommands,
  looseWords,
  quotedParts,
  variablePart,
  withPlainDash,
  wordOf,
} from './powershell-words.js';

/** Expression levels that wrap a single value without changing it. */
const WRAPPERS = new Set([
  'logical_expression', 'bitwise_expression', 'comparison_expression', 'additive_expression',
  'multiplicative_expression', 'format_expression', 'range_expression', 'array_literal_expression',
  'unary_expression', 'string_literal', 'integer_literal', 'left_assignment_expression', 'redirected_file_name',
  'command_name_expr', 'path_command_name',
]);

/** Constructs whose statements run in a scope of their own kind. */
const SCOPED: Record<string, ScopeKind> = {
  // A branch, loop body or handler: it may not run.
  statement_block: 'conditional',
  // A script block or function body runs only if something invokes it.
  script_block_expression: 'function',
  function_statement: 'function',
  class_statement: 'function',
  // PowerShell runs these in the enclosing scope: a `cd` inside `$(…)` stays in effect.
  sub_expression: 'group',
  parenthesized_expression: 'group',
  array_expression: 'group',
};

/** Nodes inside a syntax error that are read the usual way. */
const RECOGNISED: Record<string, 'pipeline' | 'chain' | 'command' | 'block'> = {
  pipeline: 'pipeline',
  pipeline_chain: 'chain',
  command: 'command',
  statement_list: 'block',
};

/** What an unmodelled node is, in words a person approving the command can read. */
const DESCRIPTIONS: Record<string, string> = {
  script_block_expression: 'a script block',
  sub_expression: 'a subexpression',
  parenthesized_expression: 'a parenthesized expression',
  array_expression: 'an array expression',
  hash_literal_expression: 'a hashtable',
  member_access: 'a property access',
  element_access: 'an index into a value',
  invokation_expression: 'a method call',
  cast_expression: 'a type cast',
  type_literal: 'a type name',
  expression_with_unary_operator: 'an operator expression',
  expandable_here_string_literal: 'a here-string',
  verbatim_here_string_characters: 'a here-string',
  stop_parsing: 'the stop-parsing token --%',
  verbatim_command_argument: 'the stop-parsing token --%',
  argument_list: 'a method-style argument list',
  if_statement: 'an if statement',
  switch_statement: 'a switch statement',
  foreach_statement: 'a foreach loop',
  for_statement: 'a for loop',
  while_statement: 'a while loop',
  do_statement: 'a do loop',
  function_statement: 'a function definition',
  class_statement: 'a class definition',
  enum_statement: 'an enum definition',
  try_statement: 'a try statement',
  trap_statement: 'a trap statement',
  data_statement: 'a data section',
  param_block: 'a param block',
};

/** A plain decimal number: its text is the value a command receives. Hex, exponents and size suffixes are not. */
const PLAIN_NUMBER = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
/** `-Name`, `--long-flag`, `-A5`. */
const PARAMETER = /^-+[A-Za-z_?][A-Za-z0-9_?-]*$/;
/** What may follow a complete argument in the source. */
const AFTER_ARGUMENT = /[\s;|&)},:]/;
const BEFORE_ARGUMENT = /[\s;|&({,:>]/;

/**
 * Append everything under `root` to `script`, in a new scope of `kind`, and
 * return that scope. Nested scripts call this again with the scope they were
 * found in as parent.
 */
export function readPowerShellSyntax(
  root: Node,
  source: string,
  script: ParsedScript,
  kind: ScopeKind,
  parent: number | null,
): number {
  const reader = new SyntaxReader(source, script);
  const scope = reader.newScope(kind, parent);
  if (kind === 'nested-script') script.scopes[scope]!.source = source;
  if (root.type === 'program') reader.block(root, scope);
  else reader.recover(root, scope);
  if (root.hasError) reader.uncertain('syntax-error', 'the command is not complete PowerShell syntax');
  reader.reportUnread();
  return scope;
}

class SyntaxReader {
  /** One flag per source character: set when a node that was read covers it. */
  private readonly read: Uint8Array;
  private syntaxError = false;
  /** How far into the source a token read from the text itself, past its node, has reached. */
  private extent = 0;

  constructor(
    private readonly source: string,
    private readonly script: ParsedScript,
  ) {
    this.read = new Uint8Array(source.length);
  }

  newScope(kind: ScopeKind, parent: number | null): number {
    this.script.scopes.push({ kind, parent, redirects: [], loop: null, source: null });
    return this.script.scopes.length - 1;
  }

  uncertain(reason: UncertaintyReason, detail: string): void {
    if (reason === 'syntax-error') {
      // One syntax error is enough to say the script was not understood.
      if (this.syntaxError) return;
      this.syntaxError = true;
    }
    if (this.script.uncertain.some(u => u.reason === reason && u.detail === detail)) return;
    this.script.uncertain.push({ reason, detail });
  }

  /** Any text no node accounted for means the tree does not describe the whole source. */
  reportUnread(): void {
    for (let index = 0; index < this.source.length; index++) {
      if (this.read[index] === 1 || /\s/.test(this.source[index]!)) continue;
      // A backtick alone at the end of a line continues the line.
      if (this.source[index] === '`' && /^`\r?\n/.test(this.source.slice(index, index + 3))
        && (index === 0 || /\s/.test(this.source[index - 1]!))) continue;
      let end = index;
      while (end < this.source.length && this.read[end] !== 1) end++;
      this.uncertain('unmodelled', `text the parser did not account for (${excerpt(this.source.slice(index, end))})`);
      return;
    }
  }

  private cover(node: Node): void {
    this.read.fill(1, node.startIndex, node.endIndex);
  }

  // -- statements ----------------------------------------------------------

  /** Run through a node's children as a sequence of statements. */
  block(node: Node, scope: number, initial: Connector = null): void {
    let connector = initial;
    let statementStart = this.script.commands.length;
    for (const child of node.children) {
      if (!child) continue;
      if (child.isMissing) this.uncertain('syntax-error', `missing ${child.type}`);
      switch (child.type) {
        case 'comment':
        case 'empty_statement':
          this.cover(child);
          break;
        case 'statement_list':
          this.block(child, scope, connector);
          break;
        case 'pipeline':
          statementStart = this.script.commands.length;
          this.pipeline(child, scope, connector);
          break;
        case 'background_operator':
          this.cover(child);
          for (const command of this.script.commands.slice(statementStart)) command.background = true;
          break;
        case 'flow_control_statement':
          // `exit 1`, `return`, `break`: the keyword runs nothing; an operand is read like any pipeline.
          for (const part of child.children) {
            if (part?.type === 'pipeline') this.pipeline(part, scope, connector);
            else if (part && !part.isNamed) this.cover(part);
            else if (part) this.unmodelled(part, scope);
          }
          break;
        case 'ERROR':
          this.recover(child, scope);
          break;
        default:
          statementStart = this.script.commands.length;
          this.unmodelled(child, scope);
      }
      connector = ';';
    }
  }

  /**
   * A construct that is not modelled. It is recorded, and whatever statements
   * it holds are still read, each kind of body in a scope that says whether it
   * is certain to run.
   */
  private unmodelled(node: Node, scope: number, description?: string): void {
    this.cover(node);
    if (node.type === 'ERROR') {
      this.uncertain('syntax-error', excerpt(node.text));
    } else {
      this.uncertain('unmodelled', description ?? DESCRIPTIONS[node.type]
        ?? (node.type.endsWith('_expression') ? 'an operator expression' : node.type.replace(/_/g, ' ')));
    }
    const kind = SCOPED[node.type];
    this.search(node, kind ? this.newScope(kind, scope) : scope);
  }

  /** Read the statements inside a node that is not itself understood, and forget the variables it may change. */
  private search(node: Node, scope: number, forgetting = true): void {
    for (const child of node.children) {
      if (!child) continue;
      if (child.type === 'pipeline') this.pipeline(child, scope, ';');
      else if (child.type === 'statement_list') this.block(child, scope, ';');
      else if (child.type === 'variable') {
        if (forgetting) this.forget(child, scope);
      } else if (SCOPED[child.type]) this.search(child, this.newScope(SCOPED[child.type]!, scope), forgetting);
      else this.search(child, scope, forgetting);
    }
  }

  /**
   * A variable mentioned where its use is not understood (a loop variable,
   * `$x++`, the left of an assignment that is not followed) may be given a new
   * value there, so what was known about it no longer holds.
   */
  private forget(node: Node, scope: number): void {
    const part = node.text.startsWith('$') ? variablePart(node.text.replace(/^\$\{?|\}$/g, '')) : null;
    if (part?.kind !== 'variable') return;
    this.push(node, scope, ';', { assignments: [{ name: part.name, value: null }] });
  }

  /**
   * Text around a syntax error. What the grammar still recognised is read as
   * usual; the text between is read loosely, as a guess the checks may add to.
   */
  recover(node: Node, scope: number): void {
    this.cover(node);
    this.uncertain('syntax-error', excerpt(node.text));
    let cursor = node.startIndex;
    /** The command the loose text may be the rest of. */
    let previous: ParsedCommand | null = null;
    for (const child of node.children) {
      if (!child) continue;
      const read = RECOGNISED[child.type];
      if (!read) {
        // A script block or a subexpression inside the error still holds commands.
        if (child.isNamed && child.type !== 'variable') {
          this.search(child, SCOPED[child.type] ? this.newScope(SCOPED[child.type]!, scope) : scope, false);
        }
        continue;
      }
      this.loose(this.source.slice(cursor, child.startIndex), scope, previous);
      if (read === 'pipeline') this.pipeline(child, scope, ';');
      else if (read === 'chain') this.chain(child, scope, ';');
      else if (read === 'command') this.command(child, scope, ';');
      else this.block(child, scope, ';');
      cursor = Math.max(child.endIndex, this.extent);
      previous = this.script.commands.at(-1) ?? null;
    }
    if (cursor < node.endIndex) this.loose(this.source.slice(cursor, node.endIndex), scope, previous);
  }

  /** Words the grammar gave up on: more arguments of the command before them, or commands of their own. */
  private loose(text: string, scope: number, previous: ParsedCommand | null): void {
    const { continues, commands } = looseCommands(text);
    commands.forEach((words, index) => {
      if (index === 0 && continues && previous?.scope === scope && previous.name !== null) {
        previous.args.push(...words);
        previous.source = `${previous.source} ${words.map(word => word.source).join(' ')}`;
        return;
      }
      const [name, ...args] = words;
      this.script.commands.push({
        name: name ?? null,
        args,
        assignments: [],
        redirects: [],
        source: words.map(word => word.source).join(' '),
        scope,
        connector: ';',
        background: false,
        wrapped: null,
      });
    });
  }

  private pipeline(node: Node, scope: number, initial: Connector): void {
    let connector = initial;
    for (const child of node.children) {
      if (!child) continue;
      if (child.type === 'assignment_expression') this.assignment(child, scope, connector);
      else if (child.type === 'pipeline_chain') this.chain(child, scope, connector);
      else if (child.type === 'pipeline_chain_tail') {
        this.cover(child);
        connector = child.text === '&&' ? '&&' : '||';
      } else if (child.type === 'ERROR') this.recover(child, scope);
      else this.unmodelled(child, scope);
    }
  }

  /** One pipeline: a command or a value, then `| command` stages. */
  private chain(node: Node, scope: number, initial: Connector): void {
    let connector = initial;
    // A value's redirects are written after it: `"text" > file`.
    const redirects = node.children
      .filter((child): child is Node => child?.type === 'redirections')
      .flatMap(child => this.redirections(child, scope));
    for (const child of node.children) {
      if (!child) continue;
      if (child.type === '|') {
        this.cover(child);
        connector = '|';
      } else if (child.type === 'command') {
        this.command(child, scope, connector);
      } else if (child.type === 'redirections') {
        continue;
      } else if (child.type === 'ERROR') {
        this.recover(child, scope);
      } else if (child.type === 'verbatim_command_argument') {
        this.unmodelled(child, scope);
      } else {
        // A value at the head of a pipeline runs nothing itself; it is kept so
        // the stage after it knows what it is fed.
        const value = this.value(child, scope);
        this.push(child, scope, connector, { args: [value], redirects });
      }
    }
  }

  private redirections(node: Node, scope: number): Redirect[] {
    const redirects: Redirect[] = [];
    for (const child of node.children) {
      if (child?.type === 'redirection') redirects.push(this.redirection(child, scope));
      else if (child) this.unmodelled(child, scope);
    }
    return redirects;
  }

  /** `$name = value`. A literal value is followed; anything else leaves the variable unknown. */
  private assignment(node: Node, scope: number, connector: Connector): void {
    const left = node.children.find(child => child?.type === 'left_assignment_expression') ?? null;
    const operator = node.children.find(child => child?.type === 'assignement_operator') ?? null;
    const value = node.childForFieldName('value');
    const target = left ? unwrap(left) : null;
    const name = target?.type === 'variable' ? this.variableName(target) : null;

    if (left) this.cover(left);
    if (operator) this.cover(operator);
    if (name === null) {
      this.uncertain('unmodelled', 'an assignment to something other than a simple variable');
      if (left) this.search(left, scope);
    }

    let assigned: Word | null = null;
    if (value?.type === 'pipeline' && operator?.text === '=') {
      const literal = simpleValueOf(value);
      if (literal) {
        this.cover(value);
        const word = this.value(literal, scope);
        // A list is several values; no single word describes the variable.
        assigned = word.parts.some(part => part.kind === 'separator' || part.kind === 'opaque') ? null : word;
      } else {
        // `$x = Get-Content f`: the commands on the right run, and what they return is not known.
        this.pipeline(value, scope, connector);
      }
    } else if (value) {
      if (value.type === 'pipeline') this.pipeline(value, scope, connector);
      else this.unmodelled(value, scope);
    }
    if (name !== null) this.push(node, scope, connector, { assignments: [{ name, value: assigned }] });
  }

  private variableName(node: Node): string | null {
    const part = node.text.startsWith('$') ? variablePart(node.text.replace(/^\$\{?|\}$/g, '')) : null;
    return part?.kind === 'variable' ? part.name : null;
  }

  // -- commands ------------------------------------------------------------

  private command(node: Node, scope: number, connector: Connector): void {
    let name: Word | null = null;
    let dotSourced = false;
    let args: Word[] = [];
    let redirects: Redirect[] = [];

    for (const child of node.children) {
      if (!child) continue;
      switch (child.type) {
        case 'command_invokation_operator':
          this.cover(child);
          dotSourced = child.text === '.';
          break;
        case 'command_name':
          name = this.commandName(child, scope);
          break;
        case 'command_name_expr':
          name = this.invokedName(child, scope);
          break;
        case 'command_elements':
          ({ args, redirects } = this.elements(child, scope));
          break;
        case 'ERROR':
          this.recover(child, scope);
          break;
        default:
          this.unmodelled(child, scope);
      }
    }

    // `. script.ps1 args` runs the script in this scope, as bash's `.` does: the file is the first argument.
    if (dotSourced) this.push(node, scope, connector, { name: literalWord('.'), args: name ? [name, ...args] : args, redirects });
    else this.push(node, scope, connector, { name, args, redirects });
  }

  private commandName(node: Node, scope: number): Word {
    this.cover(node);
    if (!this.delimited(node)) return this.piecemealName(node, scope);
    const parts = bareParts(node.text, { patterns: false });
    if (!parts) this.uncertain('unmodelled', `a command name that is not plain text (${excerpt(node.text)})`);
    return wordOf(node.text, parts);
  }

  /** What `&` or `.` is applied to: a name, a quoted path, or a variable holding one. */
  private invokedName(node: Node, scope: number): Word | null {
    this.cover(node);
    if (!this.delimited(node)) return this.piecemealName(node, scope);
    const target = unwrap(node);
    if (target.type === 'command_name' || node.firstNamedChild?.type === 'path_command_name') {
      const parts = bareParts(node.text, { patterns: false });
      if (!parts) this.uncertain('dynamic-script', `the command to run is built when the command runs (${excerpt(node.text)})`);
      return wordOf(node.text, parts);
    }
    if (target.type === 'verbatim_string_characters' || target.type === 'expandable_string_literal') {
      const parts = quotedParts(target.text, { patterns: false });
      if (!parts) this.uncertain('dynamic-script', `the command to run is built when the command runs (${excerpt(node.text)})`);
      return wordOf(node.text, parts);
    }
    if (target.type === 'variable') {
      const part = target.text.startsWith('$') ? variablePart(target.text.replace(/^\$\{?|\}$/g, '')) : null;
      if (part) return { source: node.text, parts: [part] };
    }
    // A script block, a subexpression, a method call: what runs is produced when the command runs.
    this.uncertain('dynamic-script', `the call operator runs ${DESCRIPTIONS[target.type] ?? 'a value'} (${excerpt(node.text)})`);
    this.search(node, scope);
    return wordOf(node.text, null);
  }

  private elements(node: Node, scope: number): { args: Word[]; redirects: Redirect[] } {
    const list = new ArgumentList();
    /** Source position up to which the text has already been read, when a token was read in one piece. */
    let consumed = -1;
    const loosely = (child: Node) => {
      const { words, end } = this.piecemeal(child, scope);
      consumed = end;
      for (const word of words) list.add(word, false, end);
    };

    for (const child of node.children) {
      if (!child) continue;
      this.cover(child);
      if (child.endIndex <= consumed) continue;
      switch (child.type) {
        case 'command_argument_sep':
          // The grammar reads any `:` here as a separator; it is one only right after a parameter.
          if (child.text === ':' && !list.colon(child.startIndex)) {
            this.uncertain('unmodelled', 'a colon the parser read as a separator');
          }
          break;
        case ',':
          list.comma();
          break;
        case 'redirection':
          list.redirect(this.redirection(child, scope));
          break;
        case 'stop_parsing':
        case 'argument_list':
          this.unmodelled(child, scope);
          break;
        case 'ERROR':
          // Usually one argument the grammar could not read (`$HOME\Documents`): read its text loosely.
          this.uncertain('syntax-error', excerpt(child.text));
          loosely(child);
          break;
        default:
          if (!this.delimited(child) || child.hasError) {
            loosely(child);
          } else if (child.type === 'generic_token' && /[<>]/.test(child.text)) {
            const split = this.embeddedRedirect(child.text);
            if (split.argument) list.add(split.argument, false, child.endIndex);
            if (split.redirect?.target) list.redirect({ ...split.redirect, effect: 'write', heredoc: null });
            else if (split.redirect) list.awaitTarget(split.redirect);
          } else if (PARAMETER.test(withPlainDash(child.text))) {
            // `-Name`, written with any of the dashes PowerShell accepts.
            list.add(literalWord(withPlainDash(child.text)), true, child.endIndex);
          } else {
            list.add(this.value(child, scope), false, child.endIndex);
          }
      }
    }
    const read = list.finish();
    if (list.malformed) this.uncertain('unmodelled', 'a separator or a redirect with nothing after it');
    return read;
  }

  /**
   * The grammar reads a redirect written against its neighbours as plain
   * text: `2>$null`, `>out.txt`, `hi>`. Split it the way PowerShell does.
   */
  private embeddedRedirect(text: string): {
    argument: Word | null;
    redirect: { operator: string; descriptor: number | null; target: Word | null } | null;
  } {
    const match = /^([^<>]*?)([1-6*]?)(>>?)([^<>]*)$/.exec(text);
    // `<` is reserved in PowerShell, and a second redirect in one token is not read.
    if (!match || (match[1] !== '' && match[2] !== '')) {
      this.uncertain('unmodelled', `a redirect that is not read (${excerpt(text)})`);
      return { argument: wordOf(text, null), redirect: null };
    }
    const [, before = '', stream = '', operator = '>', after = ''] = match;
    const argument = before === '' ? null : this.bare(before);
    const target = after === '' ? null : this.bare(after);
    return {
      argument,
      redirect: {
        operator: stream === '*' ? `*${operator}` : operator,
        descriptor: /^[1-6]$/.test(stream) ? Number(stream) : null,
        target,
      },
    };
  }

  private redirection(node: Node, scope: number): Redirect {
    this.cover(node);
    const merging = node.children.find(child => child?.type === 'merging_redirection_operator');
    if (merging) {
      return { operator: merging.text.replace(/^[*\d]/, ''), descriptor: descriptorOf(merging.text), effect: 'duplicate', target: null, heredoc: null };
    }
    const operator = node.children.find(child => child?.type === 'file_redirection_operator')?.text ?? '>';
    const file = node.children.find(child => child?.type === 'redirected_file_name') ?? null;
    const named = file?.namedChildren.filter((child): child is Node => child !== null && child.type !== 'command_argument_sep') ?? [];
    let target: Word | null = null;
    if (named.length === 1 && this.delimited(named[0]!)) target = this.value(named[0]!, scope);
    else if (file) {
      this.uncertain('unmodelled', `a redirect target that is not read (${excerpt(file.text)})`);
      target = wordOf(file.text.trim(), null);
      this.search(file, scope);
    }
    if (operator === '<') {
      // PowerShell reserves `<` and does not run a command that uses it.
      this.uncertain('unmodelled', 'an input redirect, which PowerShell does not support');
      return { operator, descriptor: null, effect: 'read', target, heredoc: null };
    }
    return {
      operator: operator.startsWith('*') ? operator : operator.replace(/^\d/, ''),
      descriptor: descriptorOf(operator),
      effect: 'write',
      target,
      heredoc: null,
    };
  }

  // -- words ---------------------------------------------------------------

  /**
   * True when the node is a whole token in the source: whitespace or a
   * separator on both sides. When it is not, the grammar has split one token
   * into pieces and no piece means what it says.
   */
  private delimited(node: Node): boolean {
    const before = node.startIndex === 0 ? ' ' : this.source[node.startIndex - 1]!;
    const after = node.endIndex >= this.source.length ? ' ' : this.source[node.endIndex]!;
    return BEFORE_ARGUMENT.test(before) && AFTER_ARGUMENT.test(after);
  }

  /** A token the grammar split: read the whole of it from the source, loosely, and say so. */
  private piecemeal(node: Node, scope: number): { words: Word[]; end: number } {
    let start = node.startIndex;
    let end = node.endIndex;
    while (start > 0 && !/[\s;|&(){},]/.test(this.source[start - 1]!)) start--;
    while (end < this.source.length && !/[\s;|&(){},]/.test(this.source[end]!)) end++;
    const text = this.source.slice(start, end);
    this.read.fill(1, start, end);
    this.extent = Math.max(this.extent, end);
    this.uncertain('unmodelled', `an argument the parser read in pieces (${excerpt(text)})`);
    // The variables in it are read, not set.
    this.search(node, scope, false);
    return { words: looseWords(text), end };
  }

  private piecemealName(node: Node, scope: number): Word {
    const { words } = this.piecemeal(node, scope);
    return words.length === 1 ? words[0]! : wordOf(node.text, null);
  }

  private bare(text: string): Word {
    const parts = bareParts(text);
    if (!parts) this.uncertain('unmodelled', `an argument that is not plain text (${excerpt(text)})`);
    return wordOf(text, parts);
  }

  /** The word for an argument, a redirect target or a value at the head of a pipeline. */
  private value(node: Node, scope: number): Word {
    this.cover(node);
    const inner = unwrap(node);
    const text = inner.text;
    switch (inner.type) {
      case 'generic_token':
        return this.bare(text);
      case 'command_parameter': {
        if (PARAMETER.test(text)) return literalWord(text);
        // `--format=%H`, `--author="A B"`: a native option with its value attached.
        const parts = compoundParts(text);
        if (!parts) this.uncertain('unmodelled', `an option that is not plain text (${excerpt(text)})`);
        return wordOf(text, parts);
      }
      case 'verbatim_string_characters':
      case 'expandable_string_literal': {
        const parts = quotedParts(text);
        if (!parts) {
          this.uncertain('unmodelled', inner.namedChildren.some(child => child?.type === 'sub_expression')
            ? 'a subexpression inside a string'
            : `a string with an escape or expansion that is not read (${excerpt(text)})`);
          this.search(inner, scope);
        }
        return wordOf(text, parts);
      }
      case 'decimal_integer_literal':
      case 'real_literal':
        if (PLAIN_NUMBER.test(text)) return literalWord(text);
        this.uncertain('unmodelled', `a number PowerShell rewrites before passing it on (${text})`);
        return wordOf(text, null);
      case 'variable': {
        if (text.startsWith('@')) {
          this.uncertain('unmodelled', `splatting (${text})`);
          return wordOf(text, null);
        }
        const part = variablePart(text.replace(/^\$\{?|\}$/g, ''));
        if (part) return { source: text, parts: [part] };
        this.uncertain('unmodelled', `a variable form that is not read (${text})`);
        return wordOf(text, null);
      }
      case 'array_literal_expression': {
        // `a, b` and `'a', 'b'`: one argument holding several values.
        const items = inner.namedChildren.filter((child): child is Node => child !== null).map(child => this.value(child, scope));
        return listWord(text, items);
      }
      case 'expression_with_unary_operator':
        // `-5`: a negative number passed to a native command.
        if (/^-(?:0|[1-9][0-9]*)$/.test(text)) return literalWord(text);
        break;
      case 'sub_expression':
      case 'parenthesized_expression':
      case 'array_expression':
        this.unmodelled(inner, scope);
        return { source: text, parts: [{ kind: 'substitution' }] };
      default:
        break;
    }
    this.unmodelled(inner, scope);
    return wordOf(text, null);
  }

  private push(
    node: Node,
    scope: number,
    connector: Connector,
    fields: Partial<Pick<ParsedCommand, 'name' | 'args' | 'redirects' | 'source'>> & { assignments?: Assignment[] },
  ): void {
    this.script.commands.push({
      name: fields.name ?? null,
      args: fields.args ?? [],
      assignments: fields.assignments ?? [],
      redirects: fields.redirects ?? [],
      source: fields.source ?? node.text,
      scope,
      connector,
      background: false,
      wrapped: null,
    });
  }
}

/** The single value inside wrapper levels, or the node itself where one holds several things. */
function unwrap(node: Node): Node {
  let current = node;
  while (WRAPPERS.has(current.type)) {
    const named = current.namedChildren.filter((child): child is Node => child !== null && child.type !== 'command_argument_sep');
    // An array (`a, b`) or an operator expression (`1 + 1`) holds more than one thing.
    if (named.length !== 1 || current.childCount !== named.length + separatorsIn(current)) return current;
    current = named[0]!;
  }
  return current;
}

function separatorsIn(node: Node): number {
  return node.children.filter(child => child?.type === 'command_argument_sep').length;
}

/** The value node of `$x = value` when the right side is one plain value and no command. */
function simpleValueOf(pipeline: Node): Node | null {
  const chain = pipeline.childCount === 1 ? pipeline.child(0) : null;
  if (chain?.type !== 'pipeline_chain' || chain.childCount !== 1) return null;
  const value = chain.child(0);
  if (!value || value.type === 'command') return null;
  const inner = unwrap(value);
  return ['verbatim_string_characters', 'expandable_string_literal', 'decimal_integer_literal', 'real_literal', 'variable']
    .includes(inner.type) ? value : null;
}

function descriptorOf(operator: string): number | null {
  return /^[1-6]/.test(operator) ? Number(operator[0]) : null;
}

function excerpt(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}
