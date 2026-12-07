/**
 * The structured view of a shell command that every safety check reads.
 *
 * It describes syntax only: which commands a script would run, with what
 * words, redirects and nesting. It makes no claim about what a command does.
 * A front end per shell dialect produces it: `parse-bash.ts` for POSIX shells,
 * `parse-powershell.ts` for PowerShell and the cmd text it hands on.
 */

/** One piece of a shell word, after quote removal. */
export type WordPart =
  /** Text whose value is known. */
  | { kind: 'literal'; value: string }
  /** An unquoted leading tilde. `user` is '' for `~`, else the text after it (`other`, `+`, `-`). */
  | { kind: 'home'; user: string }
  /** `$NAME` or `${NAME}` with no operator. */
  | { kind: 'variable'; name: string }
  /** An unquoted pattern character (`*`, `?`, `[`). `pattern` is the source text. */
  | { kind: 'glob'; pattern: string }
  /** `$(…)`, backticks, `<(…)`, `>(…)`. The commands inside are in the script's command list. */
  | { kind: 'substitution' }
  /** Any other expansion whose value is not modelled: `${X:-y}`, `$((…))`, `{a,b}`, `$'…'`. */
  | { kind: 'opaque'; source: string }
  /**
   * PowerShell only: the `,` between the items of an array argument
   * (`Remove-Item a, b`). The word stands for several values, one per item;
   * `listItems` splits it.
   */
  | { kind: 'separator' };

export interface Word {
  /** The word as written. */
  source: string;
  parts: WordPart[];
}

export interface Heredoc {
  /** False when the delimiter is quoted, so the body is taken as written. */
  expands: boolean;
  body: string;
  /** Where the body sits in the text it was parsed from: [start, end). */
  range: [number, number];
}

export type RedirectEffect =
  /** Creates, truncates or appends to `target`. */
  | 'write'
  | 'read'
  /** Points one descriptor at another (`2>&1`). */
  | 'duplicate'
  | 'close'
  | 'heredoc'
  | 'herestring';

export interface Redirect {
  operator: string;
  descriptor: number | null;
  effect: RedirectEffect;
  /** The file for `read` and `write`, the text for `herestring`, else null. */
  target: Word | null;
  heredoc: Heredoc | null;
}

export interface Assignment {
  name: string;
  /** Null for `NAME=` and for values that are not a single word (arrays). */
  value: Word | null;
}

/** How a command is joined to the one before it. */
export type Connector = ';' | '&&' | '||' | '|' | null;

export interface ParsedCommand {
  /** Null for a statement that only assigns variables or redirects. */
  name: Word | null;
  args: Word[];
  assignments: Assignment[];
  redirects: Redirect[];
  source: string;
  /** Index into `ParsedScript.scopes`. */
  scope: number;
  connector: Connector;
  /** True when the statement ends in `&`. */
  background: boolean;
  /**
   * The command a wrapper such as `sudo` or `env` hands control to, or null
   * when this is not a wrapper. `open` means more arguments arrive at run time
   * (`xargs`).
   */
  wrapped: { name: Word; args: Word[]; via: string[]; open: boolean } | null;
}

export type ScopeKind =
  | 'script'
  /** `( … )`. Changes to the working directory and variables stay inside. */
  | 'subshell'
  /** `$(…)`, backticks, process substitution. Isolated like a subshell. */
  | 'substitution'
  /** One stage of a pipeline. Isolated like a subshell. */
  | 'pipeline-stage'
  /** A branch that may not run: `then`, `elif`, `else`, a `case` item. */
  | 'conditional'
  | 'loop'
  /** A function body. Runs only if the function is called. */
  | 'function'
  /** `{ … }` or any compound statement carrying its own redirects. */
  | 'group'
  /** Text handed to another shell: `bash -c '…'`, a heredoc on a shell's stdin, `eval`. */
  | 'nested-script';

export interface Scope {
  kind: ScopeKind;
  parent: number | null;
  /** Redirects applied to the whole group (`done < in.txt`, `{ …; } > out`). */
  redirects: Redirect[];
  /** For a `for` loop: the variable and the words it takes in turn. */
  loop: { variable: string; values: Word[] } | null;
  /** For a nested script: its text, as handed to the other shell. */
  source: string | null;
}

export type UncertaintyReason =
  /** The grammar reported an error or a missing token. */
  | 'syntax-error'
  /** A construct this model does not represent. */
  | 'unmodelled'
  /** Longer than the analysis limit. */
  | 'too-long'
  /** The parse was cut off by its time limit. */
  | 'parse-limit'
  /** A wrapper's options could not be read, so the command it runs is unknown. */
  | 'wrapper-options'
  /** Text is run as a script and its value cannot be read here. */
  | 'dynamic-script';

export interface Uncertainty {
  reason: UncertaintyReason;
  detail: string;
}

export interface ParsedScript {
  /** Every command the script could run, nested ones included, in source order. */
  commands: ParsedCommand[];
  scopes: Scope[];
  /** Empty when the whole script is understood. */
  uncertain: Uncertainty[];
}

/** The items of a PowerShell array argument as words of their own; any other word is its own only item. */
export function listItems(word: Word): Word[] {
  if (!word.parts.some(part => part.kind === 'separator')) return [word];
  const items: Word[] = [{ source: word.source, parts: [] }];
  for (const part of word.parts) {
    if (part.kind === 'separator') items.push({ source: word.source, parts: [] });
    else items.at(-1)!.parts.push(part);
  }
  return items;
}

/**
 * The word's text when nothing in it is expanded before the command sees it:
 * literal text, with pattern characters as written. Else null.
 */
export function plainValue(word: Word | null): string | null {
  if (!word) return null;
  let value = '';
  for (const part of word.parts) {
    if (part.kind === 'literal') value += part.value;
    else if (part.kind === 'glob') value += part.pattern;
    else return null;
  }
  return value;
}

/** The word's value when every part is literal, else null. */
export function literalValue(word: Word | null): string | null {
  if (!word) return null;
  let value = '';
  for (const part of word.parts) {
    if (part.kind !== 'literal') return null;
    value += part.value;
  }
  return value;
}
