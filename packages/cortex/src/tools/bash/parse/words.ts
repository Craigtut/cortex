/**
 * Shell words: turning a syntax node into its parts after quote removal, and
 * working out a word's value when it can be known before the command runs.
 */

import type { Node } from 'web-tree-sitter';
import type { Word, WordPart } from './model.js';

/** Called for each `$(…)`, backtick or process substitution found inside a word. */
export type SubstitutionVisitor = (node: Node) => void;

const SUBSTITUTION_TYPES = new Set(['command_substitution', 'process_substitution']);
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `{a,b}` and `{1..3}`: the shell turns one word into several. */
const BRACE_EXPANSION = /\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/;

export function wordFromNode(node: Node, source: string, visit: SubstitutionVisitor): Word {
  const builder = new WordBuilder(source, visit);
  builder.append(node, true);
  return { source: node.text, parts: builder.finish(node) };
}

class WordBuilder {
  private readonly parts: WordPart[] = [];
  /** The unquoted text seen so far, for spotting brace expansion across pieces. */
  private bare = '';

  constructor(
    private readonly source: string,
    private readonly visit: SubstitutionVisitor,
  ) {}

  finish(node: Node): WordPart[] {
    // Brace expansion multiplies the word, so no single value describes it.
    if (BRACE_EXPANSION.test(this.bare)) return [{ kind: 'opaque', source: node.text }];
    return this.parts;
  }

  append(node: Node, atWordStart: boolean): void {
    switch (node.type) {
      case 'word':
        this.bareText(node.text, atWordStart);
        return;
      case 'number':
        this.literal(node.text);
        return;
      case 'raw_string':
        this.literal(node.text.slice(1, -1));
        return;
      case 'string':
        this.doubleQuoted(node);
        return;
      case 'string_content':
        this.literal(unescapeDoubleQuoted(node.text));
        return;
      case 'simple_expansion':
        this.variable(node.text.slice(1), node);
        return;
      case 'expansion': {
        const name = /^\$\{([^}]*)\}$/.exec(node.text)?.[1] ?? '';
        this.variable(name, node);
        return;
      }
      case 'concatenation':
        this.sequence(node, node.startIndex, node.endIndex, atWordStart);
        return;
      default:
        if (SUBSTITUTION_TYPES.has(node.type)) {
          this.visit(node);
          this.parts.push({ kind: 'substitution' });
          return;
        }
        // `$'…'`, `$"…"`, `$((…))`, patterns: the value is not modelled.
        this.opaque(node);
    }
  }

  private variable(name: string, node: Node): void {
    if (VARIABLE_NAME.test(name)) {
      this.parts.push({ kind: 'variable', name });
      return;
    }
    this.opaque(node);
  }

  private opaque(node: Node): void {
    visitSubstitutionsWithin(node, this.visit);
    this.parts.push({ kind: 'opaque', source: node.text });
  }

  private literal(value: string): void {
    if (value === '') return;
    const last = this.parts.at(-1);
    if (last?.kind === 'literal') last.value += value;
    else this.parts.push({ kind: 'literal', value });
  }

  /** Children in order, with any text between them read as unquoted. */
  private sequence(node: Node, start: number, end: number, atWordStart: boolean): void {
    let position = start;
    let first = atWordStart;
    for (const child of node.children) {
      if (!child) continue;
      if (child.startIndex > position) {
        this.bareText(this.source.slice(position, child.startIndex), first);
        first = false;
      }
      this.append(child, first);
      first = false;
      position = child.endIndex;
    }
    if (end > position) this.bareText(this.source.slice(position, end), first);
  }

  private doubleQuoted(node: Node): void {
    let position = node.startIndex + 1;
    for (const child of node.children) {
      if (!child) continue;
      if (child.startIndex > position) {
        this.literal(unescapeDoubleQuoted(this.source.slice(position, child.startIndex)));
      }
      // The quote characters themselves are anonymous children.
      if (child.isNamed) this.append(child, false);
      position = child.endIndex;
    }
  }

  /** Unquoted text: backslash escapes, a leading tilde, and pattern characters. */
  private bareText(text: string, atWordStart: boolean): void {
    this.bare += text;
    let index = 0;
    if (atWordStart && text.startsWith('~')) {
      const slash = text.indexOf('/');
      const end = slash === -1 ? text.length : slash;
      this.parts.push({ kind: 'home', user: text.slice(1, end) });
      index = end;
    }
    while (index < text.length) {
      const char = text[index]!;
      if (char === '\\') {
        const next = text[index + 1];
        // A backslash before a newline joins the lines and adds nothing.
        if (next !== undefined && next !== '\n') this.literal(next);
        index += 2;
        continue;
      }
      if (char === '*' || char === '?' || char === '[') {
        this.parts.push({ kind: 'glob', pattern: char });
      } else {
        this.literal(char);
      }
      index++;
    }
  }
}

/** Inside double quotes a backslash only escapes `$`, backtick, `"`, `\` and newline. */
function unescapeDoubleQuoted(text: string): string {
  return text.replace(/\\([$`"\\\n])/g, (_, char: string) => (char === '\n' ? '' : char));
}

/** Visit substitutions below `node` without descending into one already visited. */
export function visitSubstitutionsWithin(node: Node, visit: SubstitutionVisitor): void {
  for (const child of node.children) {
    if (!child) continue;
    if (SUBSTITUTION_TYPES.has(child.type)) visit(child);
    else visitSubstitutionsWithin(child, visit);
  }
}

export interface WordEnvironment {
  home: string;
  /** Variables whose value is known before the command runs (`HOME`, `PWD`, literal assignments). */
  variables: ReadonlyMap<string, string>;
}

export type WordValue =
  /** `pattern` is true when the value still contains unexpanded glob characters. */
  | { known: true; value: string; pattern: boolean }
  /** `emptied` is the word with every unknown part removed: the worst case for a path. */
  | { known: false; emptied: string };

/** The value the shell would give a word, when that can be known in advance. */
export function resolveWord(word: Word, env: WordEnvironment): WordValue {
  let value = '';
  let known = true;
  let pattern = false;
  for (const part of word.parts) {
    switch (part.kind) {
      case 'literal':
        value += part.value;
        break;
      case 'glob':
        value += part.pattern;
        pattern = true;
        break;
      case 'home': {
        const home = homeFor(part.user, env);
        if (home === null) known = false;
        else value += home;
        break;
      }
      case 'variable': {
        const variable = env.variables.get(part.name);
        if (variable === undefined) known = false;
        else value += variable;
        break;
      }
      default:
        known = false;
    }
  }
  return known ? { known: true, value, pattern } : { known: false, emptied: value };
}

function homeFor(user: string, env: WordEnvironment): string | null {
  if (user === '') return env.home;
  if (user === '+') return env.variables.get('PWD') ?? null;
  if (user === '-') return env.variables.get('OLDPWD') ?? null;
  // Another user's home directory is not known here.
  return null;
}
