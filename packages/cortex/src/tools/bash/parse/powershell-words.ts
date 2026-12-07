/**
 * PowerShell words: turning the text of one argument into its parts.
 *
 * Only a small literal subset is read: plain text, single-quoted strings,
 * double-quoted strings and bare words whose only expansions are simple
 * variable references (`$name`, `$env:NAME`, `${name}`), a backtick before an
 * ordinary character, and a leading `~`. Everything else (an escape that names
 * a control character, a subexpression, a member access, an unusual variable
 * form) is reported as unread by returning null, and the caller records the
 * word as opaque and the script as not fully understood.
 */

import type { Word, WordPart } from './model.js';

/** Scope qualifiers that name the same variable: `$script:x` is `$x` for this purpose. */
const SCOPE_QUALIFIER = /^(?:global|local|private|script|using|variable):/i;
/** Characters that end a variable name written without braces. */
const VARIABLE_REFERENCE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z0-9_?]+)/;
/** After a backtick these stand for a control character or start a longer escape; any other character is itself. */
const NAMED_ESCAPE = /[0abefnrtvu]/;
/** Characters a bare word cannot hold; one of these means the grammar split or joined tokens wrongly. */
const NOT_BARE = /['"(){};|&<>,\s]/;
const PATTERN_CHARACTERS = new Set(['*', '?', '[']);
/**
 * Typographic quotes. PowerShell reads them as quote characters, the grammar
 * as text, so a word holding one is divided differently by the two.
 */
const TYPOGRAPHIC_QUOTE = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/;
/** En dash, em dash and horizontal bar: PowerShell accepts each as the dash of a parameter. */
const DASH_VARIANT = /^[\u2013\u2014\u2015](?=[A-Za-z_?])/;

/** A parameter written with a typographic dash, as PowerShell reads it. */
export function withPlainDash(text: string): string {
  return text.replace(DASH_VARIANT, '-');
}

/** Characters PowerShell takes as the space between words, besides the space itself. */
const OTHER_SPACING = /[\t\v\f\u00a0\u0085\u1680\u2000-\u200a\u202f\u205f\u3000]/;

/**
 * The source with every tab and Unicode space outside a quoted string
 * replaced by a plain space. PowerShell separates words on any of them; the
 * grammar only on some. The text keeps its length, so positions in it are
 * positions in the original.
 */
export function withPlainSpacing(source: string): string {
  if (!OTHER_SPACING.test(source)) return source;
  let out = '';
  let quote: string | null = null;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === '`' && quote !== "'") {
      // An escaped character is kept as written.
      out += source.slice(index, index + 2);
      index++;
    } else if (char === "'" || char === '"') {
      if (quote === null) quote = char;
      else if (quote === char) quote = null;
      out += char;
    } else {
      out += quote === null && OTHER_SPACING.test(char) ? ' ' : char;
    }
  }
  return out;
}

/**
 * The part for a variable reference, given the text after `$` (or inside
 * `${…}`). Names are lower case, since PowerShell does not tell `$Home` from
 * `$HOME`. Environment variables keep their `env:` prefix; other drives
 * (`function:`, `alias:`) are not variables with a value to read.
 */
export function variablePart(reference: string): WordPart | null {
  const name = reference.replace(SCOPE_QUALIFIER, '').toLowerCase();
  if (/^env:/i.test(name)) {
    const variable = name.slice(4);
    return /^[^:{}`$\s][^:{}`$]*$/.test(variable) ? { kind: 'variable', name: `env:${variable}` } : null;
  }
  return name === '' || /[:{}`$]/.test(name) ? null : { kind: 'variable', name };
}

class Parts {
  readonly parts: WordPart[] = [];

  literal(value: string): void {
    if (value === '') return;
    const last = this.parts.at(-1);
    if (last?.kind === 'literal') last.value += value;
    else this.parts.push({ kind: 'literal', value });
  }

  /** Plain text; pattern characters become pattern parts when `patterns` is set. */
  text(value: string, patterns: boolean): void {
    for (const char of value) {
      if (patterns && PATTERN_CHARACTERS.has(char)) this.parts.push({ kind: 'glob', pattern: char });
      else this.literal(char);
    }
  }
}

/**
 * Text that PowerShell expands the way it expands the inside of a
 * double-quoted string. `doubled` is the quote character that is written
 * twice to mean itself, when the text came from inside quotes.
 */
function expandInto(out: Parts, text: string, patterns: boolean, doubled: '"' | null): boolean {
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    if (char === '`') {
      // An escaped character is that character, taken literally (never as a pattern).
      const escaped = text[index + 1];
      if (escaped === undefined || NAMED_ESCAPE.test(escaped) || /\s/.test(escaped)) return false;
      out.literal(escaped);
      index += 2;
      continue;
    }
    if (doubled !== null && char === doubled) {
      if (text[index + 1] !== doubled) return false;
      out.literal(doubled);
      index += 2;
      continue;
    }
    if (char !== '$') {
      out.text(char, patterns);
      index++;
      continue;
    }
    const rest = text.slice(index);
    if (rest.startsWith('${')) {
      const close = rest.indexOf('}');
      const part = close === -1 ? null : variablePart(rest.slice(2, close));
      if (!part) return false;
      out.parts.push(part);
      index += close + 1;
      continue;
    }
    const reference = VARIABLE_REFERENCE.exec(rest);
    if (!reference) {
      // `$(`, `$$` and `$^` are expansions; a `$` before anything else is itself.
      if (/^\$[($^]/.test(rest)) return false;
      out.literal('$');
      index++;
      continue;
    }
    // `$name:` with nothing after the colon is not a reference PowerShell accepts.
    if (reference[1] === undefined && rest[reference[0].length] === ':') return false;
    const part = variablePart(reference[0].slice(1));
    if (!part) return false;
    out.parts.push(part);
    index += reference[0].length;
  }
  return true;
}

/** A leading `~` or `~\…` is the home directory; cmdlets resolve it whether or not it was quoted. */
function withHome(parts: WordPart[]): WordPart[] {
  const first = parts[0];
  if (first?.kind !== 'literal' || !first.value.startsWith('~')) return parts;
  if (first.value === '~') return parts.length === 1 ? [{ kind: 'home', user: '' }] : parts;
  if (first.value[1] !== '\\' && first.value[1] !== '/') return parts;
  return [{ kind: 'home', user: '' }, { kind: 'literal', value: first.value.slice(1) }, ...parts.slice(1)];
}

export interface ReadOptions {
  /** Read `*`, `?` and `[` as pattern characters. Off for command names, which are never matched against files. */
  patterns?: boolean;
}

/** An unquoted token: `C:\src\*.ts`, `$env:TEMP\x`, `~\Documents`. Null when it holds anything else. */
export function bareParts(text: string, options: ReadOptions = {}): WordPart[] | null {
  // The braces of `${name}` are part of the reference, not of the word.
  const outsideReferences = text.replace(/\$\{[^{}]*\}/g, '');
  if (text === '' || NOT_BARE.test(outsideReferences) || TYPOGRAPHIC_QUOTE.test(text) || text.startsWith('@')) return null;
  const out = new Parts();
  return expandInto(out, text, options.patterns !== false, null) ? withHome(out.parts) : null;
}

/** A quoted string, quotes included: `'it''s'` or `"$env:TEMP\x"`. Null when it is not one, or holds an escape or a subexpression. */
export function quotedParts(text: string, options: ReadOptions = {}): WordPart[] | null {
  const patterns = options.patterns !== false;
  const quote = text[0];
  if (text.length < 2 || text.at(-1) !== quote || TYPOGRAPHIC_QUOTE.test(text)) return null;
  const inner = text.slice(1, -1);
  const out = new Parts();
  if (quote === "'") {
    // Every quote inside must be doubled.
    if (inner.replace(/''/g, '').includes("'")) return null;
    out.text(inner.replace(/''/g, "'"), patterns);
    return withHome(out.parts);
  }
  if (quote !== '"') return null;
  return expandInto(out, inner, patterns, '"') ? withHome(out.parts) : null;
}

/**
 * A token made of bare runs and quoted strings written together
 * (`--author="A B"`, `a'b c'd`). PowerShell passes them on as one argument.
 */
export function compoundParts(text: string, options: ReadOptions = {}): WordPart[] | null {
  const out = new Parts();
  const patterns = options.patterns !== false;
  const segment = /'(?:[^']|'')*'|"(?:[^"`]|""|`[\s\S])*"|[^'"]+/y;
  for (let index = 0; index < text.length;) {
    segment.lastIndex = index;
    const piece = segment.exec(text)?.[0];
    if (piece === undefined) return null;
    const parts = piece[0] === "'" || piece[0] === '"'
      ? quotedParts(piece, { patterns })
      : bareParts(piece, { patterns });
    if (!parts) return null;
    // Only the start of the whole token can be the home directory.
    for (const part of parts) {
      if (part.kind === 'literal') out.literal(part.value);
      else if (part.kind === 'home') out.literal('~');
      else out.parts.push(part);
    }
    index += piece.length;
  }
  return out.parts.length === 0 ? null : withHome(out.parts);
}

/** A word with the parts that were read, or one opaque part when they could not be. */
export function wordOf(source: string, parts: WordPart[] | null): Word {
  return { source, parts: parts ?? [{ kind: 'opaque', source }] };
}

export function literalWord(value: string): Word {
  return { source: value, parts: value === '' ? [] : [{ kind: 'literal', value }] };
}

/** Several words read as the items of one array argument. */
export function listWord(source: string, items: readonly Word[]): Word {
  const parts: WordPart[] = [];
  items.forEach((item, index) => {
    if (index > 0) parts.push({ kind: 'separator' });
    parts.push(...item.parts);
  });
  return { source, parts };
}

/**
 * A best-effort reading of text the grammar could not parse, for a command
 * that is already recorded as not understood: whitespace separates words, a
 * comma joins the items of a list, and a word that is not plainly readable is
 * opaque. It can add a target for the checks to look at; it is never the
 * reason a command is taken as understood.
 */
export function looseWords(text: string): Word[] {
  const token = /(?:'(?:[^']|'')*'|"(?:[^"`]|""|`[\s\S])*"|[^\s'",]+)+/y;
  const words: Word[] = [];
  let items: Word[] = [];
  let joined = false;
  const flush = () => {
    if (items.length === 1) words.push(items[0]!);
    else if (items.length > 1) words.push(listWord(items.map(item => item.source).join(', '), items));
    items = [];
  };
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === ',') {
      joined = true;
      index++;
      continue;
    }
    token.lastIndex = index;
    // A stray quote: the rest cannot be divided into words.
    const piece = token.exec(text)?.[0] ?? text.slice(index);
    if (!joined) flush();
    items.push(wordOf(piece, compoundParts(piece)));
    joined = false;
    index += piece.length;
  }
  flush();
  return words;
}

/**
 * The same best-effort reading for text that may hold several commands:
 * one list of words per command, divided where a `;`, `|`, `&` or line
 * break stands outside quotes. `continues` says the text does not start with
 * such a divider, so its first words belong to whatever came before it.
 */
export function looseCommands(text: string): { continues: boolean; commands: Word[][] } {
  const segments: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === "'" || char === '"') quote = quote === null ? char : quote === char ? null : quote;
    else if (quote === null && /[;|&\n]/.test(char)) {
      segments.push(text.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(text.slice(start));
  const [first = '', ...rest] = segments;
  const commands = rest.map(looseWords).filter(words => words.length > 0);
  const leading = looseWords(first);
  return { continues: leading.length > 0, commands: leading.length > 0 ? [leading, ...commands] : commands };
}
