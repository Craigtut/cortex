/**
 * Reads cmd.exe command text (`cmd /c "…"`, the body of a `for … do`) into
 * the structured view in `model.ts`.
 *
 * cmd has no grammar here, and needs little: commands joined by `&`, `&&`,
 * `||` and `|`, words split on spaces with double quotes removed, `%NAME%`
 * references, and `>` redirects. A caret escape, a parenthesised block and
 * the other `%` forms are recorded as not understood. `if` and `for` are kept
 * as commands with their text, for the caller to read the command they run.
 */

import type { Connector, ParsedCommand, ParsedScript, Redirect, UncertaintyReason, Word, WordPart } from './model.js';

/** Internal commands cmd accepts with a switch or a path written against the name: `rd/s/q`, `cd\`, `cd..`. */
const GLUED_NAME = /^(rd|rmdir|del|erase|cd|chdir|md|mkdir|copy|move|ren|rename|dir|type)(?=[\\/.])/i;

interface Segment {
  text: string;
  connector: Connector;
}

/**
 * Append the commands in `source` to `script`, in a new nested-script scope,
 * and return that scope.
 */
export function readCmdSyntax(source: string, script: ParsedScript, parent: number | null): number {
  script.scopes.push({ kind: 'nested-script', parent, redirects: [], loop: null, source });
  const scope = script.scopes.length - 1;
  const uncertain = (reason: UncertaintyReason, detail: string) => {
    if (!script.uncertain.some(u => u.reason === reason && u.detail === detail)) script.uncertain.push({ reason, detail });
  };
  for (const segment of segments(source, uncertain)) {
    const command = readCommand(segment, scope, uncertain);
    if (command) script.commands.push(command);
  }
  return scope;
}

/** Split on `&`, `&&`, `||` and `|` outside quotes and parentheses. */
function segments(source: string, uncertain: (reason: UncertaintyReason, detail: string) => void): Segment[] {
  const found: Segment[] = [];
  let connector: Connector = null;
  let start = 0;
  let quoted = false;
  let depth = 0;
  const close = (end: number, next: Connector, width: number) => {
    found.push({ text: source.slice(start, end), connector });
    connector = next;
    start = end + width;
  };
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '^') {
      uncertain('unmodelled', 'a caret escape in cmd text');
      index++;
    } else if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (char === '\n') close(index, ';', 1);
    else if (char === '&' || char === '|') {
      // `2>&1` is a redirect, not a separator.
      if (char === '&' && source[index - 1] === '>') continue;
      const doubled = source[index + 1] === char;
      close(index, char === '&' ? (doubled ? '&&' : ';') : (doubled ? '||' : '|'), doubled ? 2 : 1);
      if (doubled) index++;
    }
  }
  found.push({ text: source.slice(start), connector });
  if (quoted) uncertain('syntax-error', 'an unclosed quote in cmd text');
  return found.filter(segment => segment.text.trim() !== '');
}

function readCommand(
  segment: Segment,
  scope: number,
  uncertain: (reason: UncertaintyReason, detail: string) => void,
): ParsedCommand | null {
  // `@` only hides the command from the echo.
  let text = segment.text.trim().replace(/^@+/, '');
  const verb = /^[A-Za-z]+/.exec(text)?.[0]?.toLowerCase() ?? '';
  const flow = verb === 'if' || verb === 'for';
  // `if` and `for` have a grammar of their own, with parentheses in it. Elsewhere a block is not read.
  if (!flow && /[()]/.test(text.replace(/"[^"]*"/g, ''))) uncertain('unmodelled', 'a parenthesised block in cmd text');
  text = text.replace(GLUED_NAME, '$1 ');

  const words: Word[] = [];
  const redirects: Redirect[] = [];
  let pending: { operator: string; descriptor: number | null; effect: Redirect['effect'] } | null = null;
  const token = /(\d?)(>>?|<)(&\d)?|(?:"[^"]*"?|[^\s"<>])+/g;
  for (const match of text.matchAll(token)) {
    if (match[2] !== undefined) {
      const descriptor = match[1] ? Number(match[1]) : null;
      if (match[3]) redirects.push({ operator: `${match[2]}&`, descriptor, effect: 'duplicate', target: null, heredoc: null });
      else pending = { operator: match[2], descriptor, effect: match[2] === '<' ? 'read' : 'write' };
      continue;
    }
    const word = readWord(match[0], flow);
    if (pending) {
      redirects.push({ ...pending, target: word, heredoc: null });
      pending = null;
    } else if (!flow && /^(?:\/[A-Za-z]){2,}$/.test(match[0])) {
      // `/s/q` is two switches.
      for (const flag of match[0].match(/\/[A-Za-z]/g) ?? []) words.push(readWord(flag, flow));
    } else words.push(word);
  }
  if (words.some(word => word.parts.some(part => part.kind === 'opaque')) && !flow) {
    uncertain('unmodelled', 'a cmd variable form that is not read');
  }
  const [name, ...args] = words;
  if (!name && redirects.length === 0) return null;
  return {
    name: name ?? null,
    args,
    assignments: [],
    redirects,
    source: segment.text.trim(),
    scope,
    connector: segment.connector,
    background: false,
    wrapped: null,
  };
}

/**
 * One cmd word: quotes removed, `%NAME%` read as the environment variable.
 * The words of `if` and `for` stay as written: the command they run is read
 * again from that text.
 */
function readWord(text: string, flow: boolean): Word {
  const unquoted = text.replace(/"/g, '');
  if (flow) return { source: text, parts: unquoted === '' ? [] : [{ kind: 'literal', value: unquoted }] };
  const parts: WordPart[] = [];
  const literal = (value: string) => {
    const last = parts.at(-1);
    if (last?.kind === 'literal') last.value += value;
    else parts.push({ kind: 'literal', value });
  };
  for (let index = 0; index < unquoted.length;) {
    const char = unquoted[index]!;
    if (char === '*' || char === '?') {
      parts.push({ kind: 'glob', pattern: char });
      index++;
      continue;
    }
    const reference = char === '%' ? /^%([A-Za-z_][A-Za-z0-9_()]*)%/.exec(unquoted.slice(index)) : null;
    if (reference) {
      // The name PowerShell gives the same variable, in the lower case its front end uses.
      parts.push({ kind: 'variable', name: `env:${reference[1]!.toLowerCase()}` });
      index += reference[0].length;
      continue;
    }
    // `%i`, `%~dp0`, `%1`: set when the command runs.
    if (char === '%' && /^%[A-Za-z0-9~*]/.test(unquoted.slice(index))) {
      return { source: text, parts: [{ kind: 'opaque', source: text }] };
    }
    literal(char);
    index++;
  }
  return { source: text, parts };
}
