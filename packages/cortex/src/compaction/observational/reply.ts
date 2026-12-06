/**
 * Reading the observer's and reflector's replies, and the error a reply that
 * cannot be used raises.
 *
 * The observer accepts plain notes and legacy blocks. The reflector replaces
 * the complete memory log, so its output must carry a closed block.
 */

export type MemoryReplyProblem = 'empty' | 'unparseable' | 'truncated' | 'repetitive' | 'not-smaller';

/** A memory model reply that cannot be used. The call counts as failed. */
export class MemoryReplyError extends Error {
  readonly problem: MemoryReplyProblem;

  constructor(problem: MemoryReplyProblem, message: string) {
    super(message);
    this.name = 'MemoryReplyError';
    this.problem = problem;
  }
}

/**
 * The content of the `<observations>` block of a reply.
 *
 * @param raw - the reply text
 * @param role - 'observer' or 'reflector', for the error message
 * @throws MemoryReplyError when the reply is empty, has no block, or the
 *   block is not closed
 */
export function readObservationsBlock(raw: string, role: 'observer' | 'reflector'): string {
  if (raw.trim().length === 0) {
    throw new MemoryReplyError('empty', `The ${role} returned an empty reply`);
  }
  const open = /<observations>/i.exec(raw);
  if (!open) {
    throw new MemoryReplyError('unparseable', `The ${role} reply has no <observations> block`);
  }
  const start = open.index + open[0].length;
  const close = /<\/observations>/i.exec(raw.slice(start));
  if (!close) {
    throw new MemoryReplyError('truncated', `The ${role} reply ends inside its <observations> block`);
  }
  return raw.slice(start, start + close.index).trim();
}

/** A complete list can be read without wrappers. A legacy hint starts a new section. */
export function readObserverNotes(raw: string): string {
  const text = raw.trim();
  if (!text) throw new MemoryReplyError('empty', 'The observer returned an empty reply');
  if (text === 'NO_NEW_OBSERVATIONS') return '';

  const hints = /^(?:[ \t]*)<(current-task|suggested-response)>/im.exec(text);
  const notes = text.slice(0, hints?.index ?? text.length).trim();
  if (/^\s*<observations>/im.test(notes)) {
    if (/<\/observations>/i.test(notes)) return readObservationsBlock(notes, 'observer');
    // A complete following section establishes the boundary of a missing close tag.
    if (!hints || !text.slice(hints.index).toLowerCase().includes(`</${hints[1]!.toLowerCase()}>`)) {
      throw new MemoryReplyError('truncated', 'The observer reply ends inside its <observations> block');
    }
  }
  const body = notes.replace(/^<observations>\s*/i, '').trim();
  if (/^(?:(?:[-*•]|\d+[.)])\s+|[🔴🟡🟢✅]\s+)\S/mu.test(body)) return body;
  throw new MemoryReplyError('unparseable', 'The observer returned no recognizable notes');
}

/**
 * An interrupted stream or a provider HTTP error carrying its retry
 * instructions. `partial` is the assistant message as far as it streamed, so
 * the usage it was billed for still reaches session accounting.
 */
export class ObserverTransportError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number, readonly partial?: unknown) {
    super(message);
    this.name = 'ObserverTransportError';
  }
}
