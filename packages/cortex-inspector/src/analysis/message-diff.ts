/**
 * Message-level difference between two calls of a cache stream, compared by
 * content key (pi re-stamps a timestamp, so blob refs alone would show every
 * message as removed and re-added). A removed and an added message in the
 * same named part, with the same role, read as one edit. History and the
 * current turn are never paired: messages there are distinct turns.
 */

import type { CallPart, MessageRow } from '../api/types.js';

export interface CallMessages {
  messages: readonly MessageRow[];
  callParts: readonly CallPart[];
}

export interface MessageEdit {
  before: MessageRow;
  after: MessageRow;
  part: CallPart | undefined;
  /** The edit changed the message's position in the request. */
  moved: boolean;
}

export interface MessageDiff {
  edits: MessageEdit[];
  removed: MessageRow[];
  added: MessageRow[];
}

export function diffMessages(previous: CallMessages, current: CallMessages): MessageDiff {
  const currentKeys = new Set(current.messages.map((m) => m.key));
  const previousKeys = new Set(previous.messages.map((m) => m.key));
  const removedAll = previous.messages.filter((m) => !currentKeys.has(m.key));
  const pool = current.messages.filter((m) => !previousKeys.has(m.key));
  const id = (p: CallPart | undefined) => (p ? `${p.kind}:${p.name ?? ''}` : '?');
  const pairable = (p: CallPart | undefined) => p !== undefined && p.kind !== 'history' && p.kind !== 'tick';
  const edits: MessageEdit[] = [];
  const removed: MessageRow[] = [];
  for (const r of removedAll) {
    const part = previous.callParts[r.partIndex];
    const at = pairable(part) ? pool.findIndex((a) => id(current.callParts[a.partIndex]) === id(part) && a.role === r.role) : -1;
    if (at >= 0) {
      const a = pool.splice(at, 1)[0]!;
      edits.push({ before: r, after: a, part: current.callParts[a.partIndex], moved: a.index !== r.index });
    } else removed.push(r);
  }
  return { edits, removed, added: pool };
}
