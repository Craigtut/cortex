/**
 * Assembles the arguments of one PowerShell command from the pieces the
 * grammar hands over one at a time: a parameter and the `:value` bound to it
 * become one word, items joined by `,` become one list word, and a redirect
 * operator takes the word after it as its target.
 */

import type { Redirect, Word } from './model.js';
import { listWord } from './powershell-words.js';

export interface PendingRedirect {
  operator: string;
  descriptor: number | null;
}

export class ArgumentList {
  readonly args: Word[] = [];
  readonly redirects: Redirect[] = [];
  /** A separator that joined nothing, or a redirect left without a target. */
  malformed = false;

  /** The argument being built: a parameter that may get a `:value`, or a list that may get another item. */
  private current: { items: Word[]; parameter: boolean; end: number } | null = null;
  private glue: ':' | ',' | null = null;
  private pending: PendingRedirect | null = null;

  /** A `:` at source position `at`. It binds a value only when written right after a parameter. */
  colon(at: number): boolean {
    if (!this.current?.parameter || this.current.end !== at) return false;
    this.glue = ':';
    return true;
  }

  comma(): void {
    this.glue = ',';
  }

  /** A redirect operator whose target is the next word. */
  awaitTarget(redirect: PendingRedirect): void {
    this.flush();
    this.pending = redirect;
  }

  redirect(redirect: Redirect): void {
    this.flush();
    this.redirects.push(redirect);
  }

  /** `end` is where the word ends in the source; `parameter` says it is a bare `-Name`. */
  add(word: Word, parameter: boolean, end: number): void {
    const glue = this.glue;
    this.glue = null;
    if (this.pending) {
      this.redirects.push({ ...this.pending, effect: 'write', target: word, heredoc: null });
      this.pending = null;
      return;
    }
    if (glue === ':' && this.current?.parameter) {
      // `-Name:value` is one argument: the parameter and the value it is bound to.
      const name = this.current.items[0]!;
      const first = word.parts[0];
      const joined: Word = {
        source: `${name.source}:${word.source}`,
        parts: first?.kind === 'literal'
          ? [{ kind: 'literal', value: `${name.source}:${first.value}` }, ...word.parts.slice(1)]
          : [{ kind: 'literal', value: `${name.source}:` }, ...word.parts],
      };
      this.current = { items: [joined], parameter: false, end };
      return;
    }
    if (glue === ',' && this.current) {
      this.current.items.push(word);
      this.current.end = end;
      return;
    }
    if (glue !== null) this.malformed = true;
    this.flush();
    this.current = { items: [word], parameter, end };
  }

  finish(): { args: Word[]; redirects: Redirect[] } {
    if (this.glue !== null || this.pending) this.malformed = true;
    this.flush();
    return { args: this.args, redirects: this.redirects };
  }

  private flush(): void {
    if (!this.current) return;
    const { items } = this.current;
    this.args.push(items.length === 1 ? items[0]! : listWord(items.map(item => item.source).join(', '), items));
    this.current = null;
  }
}
