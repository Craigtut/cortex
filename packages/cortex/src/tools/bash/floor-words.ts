/**
 * The word reader of the catastrophic floor.
 *
 * Turns one simple command into dequoted words, for a POSIX shell or for
 * PowerShell and cmd, marking each word that holds something it cannot read
 * (a variable, a command substitution, a brace list). It knows nothing about
 * which commands are dangerous; `catastrophic.ts` decides that from the words.
 *
 * The floor keeps this reader, separate from the tree-sitter parser, so that
 * it still works on text the parser cannot parse and on Windows.
 */

/** Sentinel inserted where a command substitution was extracted. */
export const SUBSTITUTION_MARKER = '\u0000';

/** Windows env vars we can expand statically. */
function windowsEnvValue(name: string, home: string): string | null {
  switch (name.toUpperCase()) {
    case 'USERPROFILE':
    case 'HOME':
      return home || null;
    case 'HOMEDRIVE': {
      const m = home.match(/^[A-Za-z]:/);
      return m ? m[0] : 'C:';
    }
    case 'HOMEPATH':
      return home ? (home.replace(/^[A-Za-z]:/, '') || '\\') : null;
    case 'SYSTEMDRIVE':
      return 'C:';
    case 'SYSTEMROOT':
    case 'WINDIR':
      return 'C:\\Windows';
    case 'PROGRAMFILES':
    case 'PROGRAMW6432':
      return 'C:\\Program Files';
    case 'PROGRAMFILES(X86)':
      return 'C:\\Program Files (x86)';
    case 'PROGRAMDATA':
    case 'ALLUSERSPROFILE':
      return 'C:\\ProgramData';
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Word tokenizer
// ---------------------------------------------------------------------------

export interface ShellWord {
  /** Dequoted text with escapes processed and known expansions applied. */
  text: string;
  /** Contains an expansion we cannot statically resolve ($VAR, %VAR%, ~user, ...). */
  unresolved: boolean;
  /** Contained a command substitution ($(...), backticks). */
  substitution: boolean;
  /** Contained an unquoted `{` (possible brace expansion). */
  brace: boolean;
}

interface ParsedCommand {
  words: ShellWord[];
  /** Targets of output redirections (>, >>, N>, &>, >|). */
  writeRedirects: ShellWord[];
}

interface TokenizeOptions {
  /** PowerShell/cmd dialect: backslash is literal, backtick escapes, %VAR% expands. */
  windows: boolean;
  home: string;
}

export function newWord(): ShellWord {
  return { text: '', unresolved: false, substitution: false, brace: false };
}

/**
 * Decode one ANSI-C ($'...') escape sequence beginning at `s[at]` (which is the
 * backslash). Returns the decoded text and the index just past the escape, or
 * null if the escape is not understood (caller must then fail closed). Handles
 * `\a \b \e \E \f \n \r \t \v \\ \' \" \?`, octal `\NNN` (1-3 digits, so `\57`
 * and `\057` both decode), hex `\xHH` (1-2), unicode `\uHHHH`/`\UHHHHHHHH`, and
 * `\cX` control chars. This is what makes `rm -rf $'\x2f'` resolve to `/` so it
 * hits the protected-path check instead of slipping through as literal text.
 */
function decodeAnsiCEscape(s: string, at: number): { text: string; next: number } | null {
  const c = s[at + 1];
  if (c === undefined) return null;
  switch (c) {
    case 'a': return { text: '\x07', next: at + 2 };
    case 'b': return { text: '\b', next: at + 2 };
    case 'e': case 'E': return { text: '\x1b', next: at + 2 };
    case 'f': return { text: '\f', next: at + 2 };
    case 'n': return { text: '\n', next: at + 2 };
    case 'r': return { text: '\r', next: at + 2 };
    case 't': return { text: '\t', next: at + 2 };
    case 'v': return { text: '\v', next: at + 2 };
    case '\\': return { text: '\\', next: at + 2 };
    case "'": return { text: "'", next: at + 2 };
    case '"': return { text: '"', next: at + 2 };
    case '?': return { text: '?', next: at + 2 };
    case 'x': {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(at + 2));
      if (!m) return null;
      return { text: String.fromCharCode(parseInt(m[0], 16)), next: at + 2 + m[0].length };
    }
    case 'u': {
      const m = /^[0-9a-fA-F]{1,4}/.exec(s.slice(at + 2));
      if (!m) return null;
      return { text: String.fromCodePoint(parseInt(m[0], 16)), next: at + 2 + m[0].length };
    }
    case 'U': {
      const m = /^[0-9a-fA-F]{1,8}/.exec(s.slice(at + 2));
      if (!m) return null;
      const cp = parseInt(m[0], 16);
      if (cp > 0x10ffff) return null;
      return { text: String.fromCodePoint(cp), next: at + 2 + m[0].length };
    }
    case 'c': {
      const ctl = s[at + 2];
      if (ctl === undefined) return null;
      return { text: String.fromCharCode(ctl.toUpperCase().charCodeAt(0) ^ 0x40), next: at + 3 };
    }
    default: {
      // Octal \NNN (1-3 digits), including a leading \0.
      const m = /^[0-7]{1,3}/.exec(s.slice(at + 1));
      if (m) return { text: String.fromCharCode(parseInt(m[0], 8) & 0xff), next: at + 1 + m[0].length };
      return null; // unknown escape -> fail closed
    }
  }
}

/**
 * Tokenize a single simple-command into words, processing quotes and escapes
 * and applying the expansions we can resolve statically.
 */
export function tokenizeWords(input: string, opts: TokenizeOptions): ParsedCommand {
  const words: ShellWord[] = [];
  const writeRedirects: ShellWord[] = [];
  let cur: ShellWord | null = null;
  let curQuoted = false;
  let quote: '"' | "'" | null = null;
  let pendingRedirect: 'write' | 'read' | null = null;
  let i = 0;
  const n = input.length;

  const ensure = (): ShellWord => {
    if (!cur) cur = newWord();
    return cur;
  };

  // A pure-digit current word directly before `>` is the fd number (2>...),
  // not an operand.
  const dropPureDigitFd = (): void => {
    if (cur !== null && /^\d+$/.test(cur.text) && !curQuoted) {
      cur = null;
      curQuoted = false;
    }
  };

  const flush = (): void => {
    if (!cur) return;
    const w = cur;
    cur = null;
    const wasQuoted = curQuoted;
    curQuoted = false;
    if (w.text.includes(SUBSTITUTION_MARKER)) {
      w.substitution = true;
      w.text = w.text.replaceAll(SUBSTITUTION_MARKER, '');
    }
    // Tilde expansion. Quoted `~`/`~/...` is treated as home too: an agent
    // quoting the tilde almost always *means* home, and weakening the floor
    // on a quoting technicality is the wrong failure direction.
    if (w.text === '~' || w.text.startsWith('~/') || (opts.windows && w.text.startsWith('~\\'))) {
      if (opts.home === '') w.unresolved = true;
      else w.text = w.text === '~' ? opts.home : opts.home + w.text.slice(1);
    } else if (!wasQuoted && w.text.startsWith('~') && w.text.length > 1) {
      // ~user expansion: statically unresolvable.
      w.unresolved = true;
    }
    if (pendingRedirect === 'write') writeRedirects.push(w);
    else if (pendingRedirect === null) words.push(w);
    // pendingRedirect === 'read': input source, irrelevant to destruction.
    pendingRedirect = null;
  };

  const applyVariable = (rawName: string): void => {
    const w = ensure();
    const simple = /^([A-Za-z_][A-Za-z0-9_]*|env:[A-Za-z_][A-Za-z0-9_()]*)$/.exec(rawName);
    if (!simple) { w.unresolved = true; return; } // ${NAME:-...} and friends
    const name = simple[1]!;
    if (name.toLowerCase().startsWith('env:')) {
      const value = opts.windows ? windowsEnvValue(name.slice(4), opts.home) : null;
      if (value !== null) w.text += value;
      else w.unresolved = true;
      return;
    }
    if (name === 'HOME' || (opts.windows && name.toUpperCase() === 'HOME')) {
      if (opts.home === '') w.unresolved = true;
      else w.text += opts.home;
      return;
    }
    if (name === 'IFS') return; // pre-pass already expanded unbraced $IFS
    w.unresolved = true;
  };

  // Read an ANSI-C `$'...'` string starting at the `$`. Backslash escapes are
  // decoded; any escape we don't understand fails closed (marks the word
  // unresolved) so an encoded catastrophic target can never slip through as
  // inert text.
  const readAnsiCQuote = (): void => {
    const w = ensure();
    curQuoted = true;
    i += 2; // skip `$'`
    while (i < n) {
      const ch = input[i]!;
      if (ch === "'") { i++; return; }
      if (ch === '\\') {
        const decoded = decodeAnsiCEscape(input, i);
        if (decoded === null) {
          w.unresolved = true;
          i += 2; // consume backslash + next char and keep scanning
        } else {
          w.text += decoded.text;
          i = decoded.next;
        }
        continue;
      }
      w.text += ch;
      i++;
    }
    w.unresolved = true; // unterminated $'...': fail closed
  };

  const readVariable = (): void => {
    // Cursor is at '$'. Applies in unquoted and double-quoted contexts.
    const next = input[i + 1];
    // ANSI-C and locale quoting only apply in an unquoted context; inside
    // double quotes `$'` / `$"` are a literal `$` followed by a literal quote.
    if (quote === null && next === "'") { readAnsiCQuote(); return; }
    if (quote === null && next === '"') { i += 1; return; } // $"..." locale == "..."
    if (next === '(') {
      // Should have been extracted by the splitter; treat as substitution.
      ensure().substitution = true;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (input[i] === '(') depth++;
        else if (input[i] === ')') depth--;
        i++;
      }
      return;
    }
    if (next === '{') {
      const close = input.indexOf('}', i + 2);
      const name = close === -1 ? input.slice(i + 2) : input.slice(i + 2, close);
      i = close === -1 ? n : close + 1;
      applyVariable(name);
      return;
    }
    if (opts.windows && input.slice(i + 1, i + 5).toLowerCase() === 'env:') {
      const em = /^[A-Za-z_][A-Za-z0-9_()]*/.exec(input.slice(i + 5));
      if (em) {
        i += 5 + em[0].length;
        applyVariable(`env:${em[0]}`);
        return;
      }
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i + 1));
    if (m) {
      i += 1 + m[0].length;
      applyVariable(m[0]);
      return;
    }
    if (next !== undefined && /[0-9@*#?$!-]/.test(next)) {
      ensure().unresolved = true;
      i += 2;
      return;
    }
    ensure().text += '$';
    i += 1;
  };

  const readPercentVariable = (): boolean => {
    const pm = /^%([A-Za-z_][A-Za-z0-9_() ]*)%/.exec(input.slice(i));
    if (!pm) return false;
    const value = windowsEnvValue(pm[1]!, opts.home);
    const w = ensure();
    if (value !== null) w.text += value;
    else w.unresolved = true;
    i += pm[0].length;
    return true;
  };

  while (i < n) {
    const c = input[i]!;

    if (quote === "'") {
      if (c === "'") { quote = null; i++; continue; }
      ensure().text += c;
      i++;
      continue;
    }

    if (quote === '"') {
      if (c === '"') { quote = null; i++; continue; }
      if (!opts.windows && c === '\\') {
        const nx = input[i + 1];
        if (nx !== undefined && '$`"\\'.includes(nx)) { ensure().text += nx; i += 2; continue; }
        ensure().text += c;
        i++;
        continue;
      }
      if (opts.windows && c === '`') {
        const nx = input[i + 1];
        if (nx !== undefined) { ensure().text += nx; i += 2; }
        else i++;
        continue;
      }
      if (c === '$') { ensure(); readVariable(); continue; }
      if (!opts.windows && c === '`') { ensure().substitution = true; i++; continue; }
      if (opts.windows && c === '%' && readPercentVariable()) continue;
      ensure().text += c;
      i++;
      continue;
    }

    // Unquoted context.
    if (/\s/.test(c)) { flush(); i++; continue; }

    if (c === "'") { quote = "'"; ensure(); curQuoted = true; i++; continue; }
    if (c === '"') { quote = '"'; ensure(); curQuoted = true; i++; continue; }

    if (!opts.windows && c === '\\') {
      const nx = input[i + 1];
      if (nx === '\n') { i += 2; continue; } // line continuation
      if (nx !== undefined) { ensure().text += nx; i += 2; continue; }
      i++;
      continue;
    }
    if (opts.windows && c === '`') {
      const nx = input[i + 1];
      if (nx !== undefined) { ensure().text += nx; i += 2; }
      else i++;
      continue;
    }

    if (c === '$') { ensure(); readVariable(); continue; }
    if (!opts.windows && c === '`') { ensure().substitution = true; i++; continue; }
    if (opts.windows && c === '%' && readPercentVariable()) continue;

    if (c === '{') { ensure().brace = true; ensure().text += c; i++; continue; }

    // Redirections.
    if (c === '>' || c === '<') {
      dropPureDigitFd();
      flush();
      if (c === '>') {
        i++;
        if (input[i] === '>') i++;
        if (input[i] === '|') i++;
        if (input[i] === '&') {
          i++;
          // >&2 / >&- fd duplication: no filename target.
          if (input[i] !== undefined && /[\d-]/.test(input[i]!)) {
            while (i < n && /\d/.test(input[i]!)) i++;
            continue;
          }
        }
        pendingRedirect = 'write';
      } else {
        i++;
        while (input[i] === '<' || input[i] === '-') i++;
        pendingRedirect = 'read';
      }
      continue;
    }

    if (c === '&') {
      if (input[i + 1] === '>') {
        flush();
        i += 2;
        if (input[i] === '>') i++;
        pendingRedirect = 'write';
        continue;
      }
      // Stray '&' fragments (fd duplication remnants): literal.
      ensure().text += c;
      i++;
      continue;
    }

    ensure().text += c;
    i++;
  }

  flush();
  return { words, writeRedirects };
}

// ---------------------------------------------------------------------------
// Brace expansion (single level; ranges and nesting are unresolvable)
// ---------------------------------------------------------------------------

/** Expand one level of {a,b,c}. Ranges ({1..9}) and nesting fail (null = unresolvable). */
export function expandBraces(text: string): string[] | null {
  const m = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(text);
  if (!m) return null;
  const body = m[2]!;
  if (body.includes('..') || !body.includes(',')) return null;
  return body.split(',').map((part) => `${m[1]!}${part}${m[3]!}`);
}
