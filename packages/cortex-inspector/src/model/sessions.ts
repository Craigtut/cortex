/**
 * The hub's sessions: one model per session, loaded from the store on first
 * use and kept current by ingest. Owns which sessions are connected right now
 * and notifies listeners (the live feed) when a session changes.
 */

import type { AnyRecord, HelloMessage } from '@animus-labs/cortex/inspector';
import type { SessionListItem, SessionSummary } from '../api/types.js';
import type { SessionSource, Store } from '../store/store.js';
import { SessionModel } from './session-model.js';
import { SessionQueries } from './queries.js';

export interface LoadedSession {
  model: SessionModel;
  queries: SessionQueries;
}

export type SessionChange = { sessionId: string; version: number; kinds: string[] } | { sessionId: null };

export class Sessions {
  private readonly loaded = new Map<string, LoadedSession>();
  private readonly connected = new Map<string, { attached: boolean }>();
  private readonly listeners = new Set<(change: SessionChange) => void>();

  constructor(private readonly store: Store) {}

  onChange(listener: (change: SessionChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Session id for a process: stable across reconnects of the same process. */
  static idFor(hello: Pick<HelloMessage, 'startedAt' | 'pid'>): string {
    return `${hello.startedAt}-${hello.pid}`;
  }

  open(id: string, hello: HelloMessage, source: SessionSource): void {
    this.store.openSession(id, hello, source);
    if (source === 'live') this.connected.set(id, { attached: false });
    this.emitConnectionChange(id);
  }

  setAttached(id: string, attached: boolean): void {
    const entry = this.connected.get(id);
    if (entry) entry.attached = attached;
    this.emit({ sessionId: null });
  }

  disconnect(id: string): void {
    this.connected.delete(id);
    this.store.endSession(id);
    this.emitConnectionChange(id);
  }

  private emitConnectionChange(id: string): void {
    this.emit({ sessionId: null });
    this.emit({ sessionId: id, version: this.loaded.get(id)?.model.version ?? 0, kinds: [] });
  }

  /** Drop pruned sessions from memory and tell listeners the list changed. */
  forget(ids: readonly string[]): void {
    for (const id of ids) {
      this.loaded.delete(id);
      this.connected.delete(id);
    }
    if (ids.length) this.emit({ sessionId: null });
  }

  /** Ids of sessions with a live connection, which retention never prunes. */
  connectedIds(): Set<string> {
    return new Set(this.connected.keys());
  }

  isConnected(id: string): boolean {
    return this.connected.has(id);
  }

  /** Persist and fold records, then notify. */
  ingest(id: string, records: readonly AnyRecord[]): void {
    if (records.length === 0) return;
    this.store.insertRecords(id, records);
    const session = this.loaded.get(id);
    if (session) session.model.ingest(records);
    const kinds = [...new Set(records.map((r) => r.kind))];
    this.emit({ sessionId: id, version: session?.model.version ?? records[records.length - 1]!.seq, kinds });
  }

  get(id: string): LoadedSession | null {
    let session = this.loaded.get(id);
    if (session) return session;
    if (!this.store.session(id)) return null;
    const model = new SessionModel(this.store);
    const batch: AnyRecord[] = [];
    for (const record of this.store.records(id)) {
      batch.push(record);
      if (batch.length >= 2000) model.ingest(batch.splice(0));
    }
    model.ingest(batch);
    session = { model, queries: new SessionQueries(model, () => this.isConnected(id)) };
    this.loaded.set(id, session);
    return session;
  }

  list(): SessionListItem[] {
    return this.store.sessions().map((row) => {
      const live = this.connected.get(row.id);
      const session = this.get(row.id)!;
      return session.queries.listItem(row, { connected: live !== undefined, attached: live?.attached ?? false });
    });
  }

  summary(id: string): SessionSummary | null {
    const row = this.store.session(id);
    const session = this.get(id);
    if (!row || !session) return null;
    const live = this.connected.get(id);
    const item = session.queries.listItem(row, { connected: live !== undefined, attached: live?.attached ?? false });
    return session.queries.summary(item);
  }

  private emit(change: SessionChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // A broken listener must not stop ingest.
      }
    }
  }
}
