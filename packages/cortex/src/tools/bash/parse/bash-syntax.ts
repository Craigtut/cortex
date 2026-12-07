/**
 * Reads a tree-sitter-bash syntax tree into the structured view in `model.ts`.
 *
 * The walk is deliberately forgiving: a node it does not recognise is recorded
 * as an uncertainty and still searched for commands, so a grammar gap can make
 * a script "not understood" but can never hide a command from the checks.
 */

import type { Node } from 'web-tree-sitter';
import type {
  Assignment,
  Connector,
  ParsedCommand,
  ParsedScript,
  Redirect,
  Scope,
  ScopeKind,
  UncertaintyReason,
  Word,
} from './model.js';
import { visitSubstitutionsWithin, wordFromNode } from './words.js';

/** Children under these fields are words that belong to their parent, not statements. */
const WORD_FIELDS = new Set(['value', 'variable', 'name']);
const REDIRECT_TYPES = new Set(['file_redirect', 'heredoc_redirect', 'herestring_redirect']);
const SUBSTITUTION_TYPES = new Set(['command_substitution', 'process_substitution']);
/** Arithmetic and test expressions: they run no command of their own. */
const EXPRESSION_TYPES = new Set([
  'number', 'word', 'string', 'raw_string', 'variable_name', 'simple_expansion', 'expansion',
  'concatenation', 'test_operator', 'regex', 'extglob_pattern', 'arithmetic_expansion',
]);

/** A statement the grammar attached to a heredoc because it shares the heredoc's line. */
interface Trailing {
  node: Node;
  connector: Connector;
}

interface ReadRedirects {
  redirects: Redirect[];
  trailing: Trailing[];
  /** True when the statement is the first stage of a pipeline continued after a heredoc. */
  piped: boolean;
}

/**
 * Append everything under `root` to `script`, in a new scope of `kind`.
 * Nested scripts call this again with the scope they were found in as parent.
 */
export function readBashSyntax(
  root: Node,
  source: string,
  script: ParsedScript,
  kind: ScopeKind,
  parent: number | null,
): void {
  const reader = new SyntaxReader(source, script);
  const scope = reader.newScope(kind, parent);
  if (kind === 'nested-script') script.scopes[scope]!.source = source;
  reader.statements(root, scope, null);
  if (root.hasError && !script.uncertain.some(u => u.reason === 'syntax-error')) {
    reader.uncertain('syntax-error', 'the command is not complete shell syntax');
  }
}

class SyntaxReader {
  /** Redirects waiting for the statement they belong to, by syntax node id. */
  private readonly deferred = new Map<number, Redirect[]>();

  constructor(
    private readonly source: string,
    private readonly script: ParsedScript,
  ) {}

  newScope(kind: ScopeKind, parent: number | null, loop: Scope['loop'] = null): number {
    this.script.scopes.push({ kind, parent, redirects: [], loop, source: null });
    return this.script.scopes.length - 1;
  }

  uncertain(reason: UncertaintyReason, detail: string): void {
    if (this.script.uncertain.some(u => u.reason === reason && u.detail === detail)) return;
    this.script.uncertain.push({ reason, detail });
  }

  /** Run through a node's children as a sequence of statements joined by operators. */
  statements(node: Node, scope: number, initial: Connector): void {
    let connector = initial;
    let statementStart = this.script.commands.length;
    for (let index = 0; index < node.childCount; index++) {
      const child = node.child(index);
      if (!child) continue;
      if (child.isMissing) this.uncertain('syntax-error', `missing ${child.type}`);
      if (!child.isNamed) {
        if (child.type === '&') this.markBackground(statementStart);
        connector = connectorAfter(child.type) ?? connector;
        continue;
      }
      if (WORD_FIELDS.has(node.fieldNameForChild(index) ?? '')) {
        this.substitutionsWithin(child, scope);
        continue;
      }
      statementStart = this.script.commands.length;
      this.statement(child, scope, connector);
      connector = ';';
    }
  }

  private markBackground(from: number): void {
    for (const command of this.script.commands.slice(from)) command.background = true;
  }

  private statement(node: Node, scope: number, connector: Connector): void {
    const deferred = this.deferred.get(node.id);
    if (deferred) {
      this.deferred.delete(node.id);
      this.withRedirects(node, deferred, scope, connector);
      return;
    }
    switch (node.type) {
      case 'comment':
        return;
      case 'command':
        this.command(node, scope, connector);
        return;
      case 'redirected_statement':
        this.redirected(node, scope, connector);
        return;
      case 'pipeline':
        this.pipeline(node, scope, connector);
        return;
      case 'subshell':
        this.statements(node, this.newScope('subshell', scope), connector);
        return;
      case 'compound_statement':
        // `(( … ))` shares a node type with `{ … }`. It can assign variables, so
        // it is recorded as a command of its own, as `[[` is.
        if (node.child(0)?.type === '((') {
          this.substitutionsWithin(node, scope);
          this.push(node, scope, connector, { name: literalWord('((') });
          return;
        }
        this.statements(node, scope, connector);
        return;
      case 'list':
      case 'negated_command':
      case 'do_group':
        this.statements(node, scope, connector);
        return;
      case 'for_statement': {
        const variable = node.childForFieldName('variable')?.text ?? '';
        const values = node.childrenForFieldName('value').map(value => this.word(value, scope));
        this.statements(node, this.newScope('loop', scope, { variable, values }), connector);
        return;
      }
      case 'c_style_for_statement': {
        // The header is arithmetic: `for ((PATH=0; …))` assigns like `((PATH=0))`.
        const loop = this.newScope('loop', scope);
        this.push(node, loop, connector, { name: literalWord('((') });
        this.statements(node, loop, connector);
        return;
      }
      case 'while_statement':
        this.statements(node, this.newScope('loop', scope), connector);
        return;
      case 'if_statement':
        this.conditional(node, scope, connector);
        return;
      case 'elif_clause':
      case 'else_clause':
      case 'case_item':
        this.statements(node, this.newScope('conditional', scope), connector);
        return;
      case 'case_statement':
        this.statements(node, scope, connector);
        return;
      case 'function_definition': {
        const body = node.childForFieldName('body');
        if (body) this.statement(body, this.newScope('function', scope), null);
        return;
      }
      case 'test_command':
        this.substitutionsWithin(node, scope);
        this.push(node, scope, connector, { name: literalWord(node.child(0)?.type ?? '[') });
        return;
      case 'declaration_command':
      case 'unset_command':
        this.declaration(node, scope, connector);
        return;
      case 'variable_assignment':
        this.push(node, scope, connector, { assignments: [this.assignment(node, scope)] });
        return;
      case 'variable_assignments':
        this.push(node, scope, connector, {
          assignments: node.namedChildren
            .filter((child): child is Node => child?.type === 'variable_assignment')
            .map(child => this.assignment(child, scope)),
        });
        return;
      case 'ERROR':
        this.uncertain('syntax-error', excerpt(node.text));
        this.statements(node, scope, connector);
        return;
      default:
        if (SUBSTITUTION_TYPES.has(node.type)) {
          this.statements(node, this.newScope('substitution', scope), null);
          return;
        }
        if (EXPRESSION_TYPES.has(node.type) || node.type.endsWith('_expression')) {
          this.substitutionsWithin(node, scope);
          return;
        }
        this.uncertain('unmodelled', node.type);
        this.statements(node, scope, connector);
    }
  }

  /** `if`: the first condition always runs; every branch after `then` may not. */
  private conditional(node: Node, scope: number, initial: Connector): void {
    let current = scope;
    let connector = initial;
    for (const child of node.children) {
      if (!child) continue;
      if (!child.isNamed) {
        if (child.type === 'then') current = this.newScope('conditional', scope);
        connector = connectorAfter(child.type) ?? connector;
        continue;
      }
      // `elif` and `else` are branches beside the `then` branch, not inside it.
      const branch = child.type === 'elif_clause' || child.type === 'else_clause';
      this.statement(child, branch ? scope : current, connector);
      connector = ';';
    }
  }

  private pipeline(node: Node, scope: number, initial: Connector): void {
    let connector = initial;
    for (const stage of node.namedChildren) {
      if (!stage) continue;
      this.statement(stage, this.newScope('pipeline-stage', scope), connector);
      connector = '|';
    }
  }

  private redirected(node: Node, scope: number, connector: Connector, outer: Redirect[] = []): void {
    const body = node.childForFieldName('body');
    const read = this.redirects(node.children.filter((c): c is Node => !!c && REDIRECT_TYPES.has(c.type)), scope);
    const redirects = [...read.redirects, ...outer];
    const bodyScope = read.piped ? this.newScope('pipeline-stage', scope) : scope;

    // A bare redirect (`> file`) still creates or truncates its target.
    if (!body) this.push(node, bodyScope, connector, { redirects });
    else this.withRedirects(body, redirects, bodyScope, connector);

    for (const trailing of read.trailing) {
      if (trailing.node.type === 'pipeline') this.pipeline(trailing.node, scope, '|');
      else this.statement(trailing.node, scope, trailing.connector);
    }
  }

  /** Attach redirects to the statement they apply to. */
  private withRedirects(body: Node, redirects: Redirect[], scope: number, connector: Connector): void {
    if (body.type === 'command') {
      this.command(body, scope, connector, redirects);
    } else if (body.type === 'redirected_statement') {
      this.redirected(body, scope, connector, redirects);
    } else if (body.type === 'list' || body.type === 'pipeline') {
      // The grammar hangs the redirect on the whole of `a && b > f`; the shell
      // gives it to `b`, after `a` has run. Hand it to the last statement.
      let last = body;
      while (last.type === 'list' || last.type === 'pipeline') {
        const next = last.namedChildren.filter((child): child is Node => !!child).at(-1);
        if (!next) break;
        last = next;
      }
      this.deferred.set(last.id, redirects);
      this.statement(body, scope, connector);
    } else {
      const group = this.newScope('group', scope);
      this.script.scopes[group]!.redirects.push(...redirects);
      this.statement(body, group, connector);
    }
  }

  private command(node: Node, scope: number, connector: Connector, outer: Redirect[] = []): void {
    let name: Word | null = null;
    const args: Word[] = [];
    const assignments: Assignment[] = [];
    const redirectNodes: Node[] = [];
    const groups: Node[] = [];

    for (let index = 0; index < node.childCount; index++) {
      const child = node.child(index);
      if (!child?.isNamed) continue;
      const field = node.fieldNameForChild(index);
      if (child.type === 'variable_assignment') assignments.push(this.assignment(child, scope));
      else if (field === 'name') name = this.word(child.firstNamedChild ?? child, scope);
      else if (field === 'argument') args.push(this.word(child, scope));
      else if (REDIRECT_TYPES.has(child.type)) redirectNodes.push(child);
      else if (child.type === 'ERROR') this.uncertain('syntax-error', excerpt(child.text));
      else if (child.type === 'subshell') groups.push(child); // `time ( … )`
      else this.uncertain('unmodelled', child.type);
    }

    const read = this.redirects(redirectNodes, scope);
    this.push(node, scope, connector, { name, args, assignments, redirects: [...read.redirects, ...outer] });
    for (const group of groups) this.statement(group, scope, ';');
    for (const trailing of read.trailing) this.statement(trailing.node, scope, trailing.connector);
  }

  private declaration(node: Node, scope: number, connector: Connector): void {
    const args: Word[] = [];
    const assignments: Assignment[] = [];
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (child.type === 'variable_assignment') assignments.push(this.assignment(child, scope));
      else args.push(this.word(child, scope));
    }
    this.push(node, scope, connector, { name: literalWord(node.child(0)?.type ?? ''), args, assignments });
  }

  private assignment(node: Node, scope: number): Assignment {
    const value = node.childForFieldName('value');
    return {
      name: node.childForFieldName('name')?.text ?? '',
      // An array value is several words; no single value describes it.
      value: value && value.type !== 'array' ? this.word(value, scope) : null,
    };
  }

  private redirects(nodes: Node[], scope: number): ReadRedirects {
    const read: ReadRedirects = { redirects: [], trailing: [], piped: false };
    for (const node of nodes) {
      if (node.type === 'file_redirect') read.redirects.push(this.fileRedirect(node, scope));
      else if (node.type === 'herestring_redirect') read.redirects.push(this.herestring(node, scope));
      else this.heredoc(node, scope, read);
    }
    return read;
  }

  private fileRedirect(node: Node, scope: number): Redirect {
    const operator = node.children.find(child => child && !child.isNamed)?.type ?? '';
    const descriptorText = node.childForFieldName('descriptor')?.text;
    const destination = node.childForFieldName('destination');
    const target = destination ? this.word(destination, scope) : null;
    if (node.children.some(child => child?.type === 'ERROR')) {
      this.uncertain('syntax-error', excerpt(node.text));
    }
    return {
      operator,
      descriptor: descriptorText === undefined ? null : Number(descriptorText),
      effect: redirectEffect(operator, destination),
      target,
      heredoc: null,
    };
  }

  private herestring(node: Node, scope: number): Redirect {
    const text = node.firstNamedChild;
    return {
      operator: '<<<',
      descriptor: null,
      effect: 'herestring',
      target: text ? this.word(text, scope) : null,
      heredoc: null,
    };
  }

  private heredoc(node: Node, scope: number, read: ReadRedirects): void {
    const operator = node.child(0)?.type ?? '<<';
    let start = '';
    let body = '';
    let range: [number, number] = [node.endIndex, node.endIndex];
    let connector: Connector = ';';
    for (const child of node.children) {
      if (!child) continue;
      if (!child.isNamed) {
        connector = connectorAfter(child.type) ?? connector;
        continue;
      }
      switch (child.type) {
        case 'heredoc_start':
          start = child.text;
          break;
        case 'heredoc_body':
          body = child.text;
          range = [child.startIndex, child.endIndex];
          // An unquoted heredoc runs the substitutions written in its body.
          this.substitutionsWithin(child, scope);
          break;
        case 'heredoc_end':
          break;
        case 'file_redirect':
          read.redirects.push(this.fileRedirect(child, scope));
          break;
        case 'herestring_redirect':
          read.redirects.push(this.herestring(child, scope));
          break;
        case 'pipeline':
          read.piped = true;
          read.trailing.push({ node: child, connector: '|' });
          break;
        case 'ERROR':
          this.uncertain('syntax-error', excerpt(child.text));
          break;
        default:
          read.trailing.push({ node: child, connector });
      }
    }
    read.redirects.push({
      operator,
      descriptor: null,
      effect: 'heredoc',
      target: null,
      heredoc: {
        expands: !/['"\\]/.test(start),
        body: operator === '<<-' ? body.replace(/^\t+/gm, '') : body,
        range,
      },
    });
  }

  private word(node: Node, scope: number): Word {
    return wordFromNode(node, this.source, substitution => {
      this.statements(substitution, this.newScope('substitution', scope), null);
    });
  }

  private substitutionsWithin(node: Node, scope: number): void {
    visitSubstitutionsWithin(node, substitution => {
      this.statements(substitution, this.newScope('substitution', scope), null);
    });
  }

  private push(
    node: Node,
    scope: number,
    connector: Connector,
    fields: Partial<Pick<ParsedCommand, 'name' | 'args' | 'assignments' | 'redirects'>>,
  ): void {
    this.script.commands.push({
      name: fields.name ?? null,
      args: fields.args ?? [],
      assignments: fields.assignments ?? [],
      redirects: fields.redirects ?? [],
      source: node.text,
      scope,
      connector,
      background: false,
      wrapped: null,
    });
  }
}

function connectorAfter(token: string): Connector | undefined {
  switch (token) {
    case '&&':
    case '||':
      return token;
    case '|':
    case '|&':
      return '|';
    case ';':
    case ';;':
    case '&':
    case '\n':
      return ';';
    default:
      return undefined;
  }
}

function redirectEffect(operator: string, destination: Node | null): Redirect['effect'] {
  if (operator.endsWith('&-')) return 'close';
  if (operator === '>&' || operator === '<&') {
    if (destination?.text === '-') return 'close';
    if (destination?.type === 'number') return 'duplicate';
    return operator === '>&' ? 'write' : 'read';
  }
  return operator.includes('>') ? 'write' : 'read';
}

function literalWord(value: string): Word {
  return { source: value, parts: [{ kind: 'literal', value }] };
}

function excerpt(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}
