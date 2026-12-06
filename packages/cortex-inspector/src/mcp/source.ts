/**
 * Where the MCP server's answers come from. The running hub when there is
 * one (live sessions, the UI selection, the same analysis the web app shows),
 * reached with the key-derived bearer; otherwise the store on disk, opened
 * read-only and folded in this process. Every tool is written against
 * `InspectorSource`, so both paths answer identically.
 */

import { existsSync } from 'node:fs';
import { readInspectorKey, type InspectorPaths } from '@animus-labs/cortex/inspector';
import type { Alert, CallDetail, CallListItem, Decision, DuplexLogEntry, Exchange, LogLine, MemoryEventItem, MemoryView, RefusedConnection, SearchHit, Selection, SessionListItem, SessionSummary, StateSnapshot, ToolCallItem } from '../api/types.js';
import { searchSession } from '../analysis/search.js';
import { Sessions } from '../model/sessions.js';
import { mcpToken } from '../server/mcp-token.js';
import { Store } from '../store/store.js';

export interface CallFilter {
  loopPath?: string;
  purpose?: string;
}

export interface InspectorSource {
  readonly kind: 'hub' | 'store';
  sessions(): Promise<SessionListItem[]>;
  /** Apps refused for an inspector protocol mismatch; only a running hub knows. */
  refused(): Promise<RefusedConnection[]>;
  summary(sessionId: string): Promise<SessionSummary | null>;
  exchanges(sessionId: string): Promise<Exchange[] | null>;
  calls(sessionId: string, filter: CallFilter): Promise<CallListItem[] | null>;
  call(sessionId: string, callId: string): Promise<CallDetail | null>;
  tool(sessionId: string, toolCallId: string): Promise<ToolCallItem | null>;
  memory(sessionId: string, loopPath: string): Promise<MemoryView | null>;
  memoryEvents(sessionId: string, loopPath?: string): Promise<MemoryEventItem[] | null>;
  alerts(sessionId: string): Promise<Alert[] | null>;
  logs(sessionId: string): Promise<LogLine[] | null>;
  decisions(sessionId: string): Promise<Decision[] | null>;
  state(sessionId: string): Promise<StateSnapshot[] | null>;
  duplexLog(sessionId: string): Promise<DuplexLogEntry[] | null>;
  search(sessionId: string, query: string, limit: number): Promise<SearchHit[] | null>;
  blob(hash: string): Promise<unknown>;
  /** What the person has open in the web UI. Null without a hub. */
  selection(): Promise<Selection | null>;
}

export class HubUnauthorizedError extends Error {
  constructor(port: number) {
    super(`The inspector hub on port ${port} refused the MCP token. Restart it (\`npm run inspector\` or \`cortex-inspector\`): a hub started before MCP support, or before the key at ~/.cortex/inspector/key last changed, cannot verify the token.`);
  }
}

/** The running hub's HTTP API, read-only. */
export class HubSource implements InspectorSource {
  readonly kind = 'hub' as const;

  constructor(
    private readonly port: number,
    private readonly key: Buffer,
  ) {}

  /** Null when nothing answers; throws when a hub answers but refuses the token. */
  static async probe(port: number, key: Buffer): Promise<HubSource | null> {
    const source = new HubSource(port, key);
    try {
      await source.get('/api/selection', 800);
      return source;
    } catch (err) {
      if (err instanceof HubUnauthorizedError) throw err;
      return null;
    }
  }

  private async get<T>(path: string, timeoutMs = 15_000): Promise<T | null> {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      headers: { authorization: `Bearer ${mcpToken(this.key)}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) throw new HubUnauthorizedError(this.port);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`hub ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }

  private s(sessionId: string): string {
    return `/api/sessions/${encodeURIComponent(sessionId)}`;
  }

  async sessions() {
    return (await this.get<SessionListItem[]>('/api/sessions')) ?? [];
  }
  async refused() {
    // An older hub has no such route; treat that as nothing refused.
    return (await this.get<RefusedConnection[]>('/api/refused').catch(() => null)) ?? [];
  }
  summary(id: string) {
    return this.get<SessionSummary>(this.s(id));
  }
  exchanges(id: string) {
    return this.get<Exchange[]>(`${this.s(id)}/exchanges`);
  }
  calls(id: string, filter: CallFilter) {
    const q = new URLSearchParams();
    if (filter.loopPath) q.set('loop', filter.loopPath);
    if (filter.purpose) q.set('purpose', filter.purpose);
    return this.get<CallListItem[]>(`${this.s(id)}/calls${q.size ? `?${q}` : ''}`);
  }
  call(id: string, callId: string) {
    return this.get<CallDetail>(`${this.s(id)}/calls/${encodeURIComponent(callId)}`);
  }
  tool(id: string, toolCallId: string) {
    return this.get<ToolCallItem>(`${this.s(id)}/tools/${encodeURIComponent(toolCallId)}`);
  }
  memory(id: string, loopPath: string) {
    return this.get<MemoryView>(`${this.s(id)}/memory/${encodeURIComponent(loopPath)}`);
  }
  memoryEvents(id: string, loopPath?: string) {
    return this.get<MemoryEventItem[]>(`${this.s(id)}/memory-events${loopPath ? `?loop=${encodeURIComponent(loopPath)}` : ''}`);
  }
  alerts(id: string) {
    return this.get<Alert[]>(`${this.s(id)}/alerts`);
  }
  logs(id: string) {
    return this.get<LogLine[]>(`${this.s(id)}/logs`);
  }
  decisions(id: string) {
    return this.get<Decision[]>(`${this.s(id)}/decisions`);
  }
  state(id: string) {
    return this.get<StateSnapshot[]>(`${this.s(id)}/state`);
  }
  duplexLog(id: string) {
    return this.get<DuplexLogEntry[]>(`${this.s(id)}/duplex-log`);
  }
  search(id: string, query: string, limit: number) {
    return this.get<SearchHit[]>(`${this.s(id)}/search?${new URLSearchParams({ q: query, limit: String(limit) })}`, 60_000);
  }
  async blob(hash: string) {
    return (await this.get<unknown>(`/api/blobs/${encodeURIComponent(hash)}`)) ?? undefined;
  }
  selection() {
    return this.get<Selection>('/api/selection');
  }
}

/** The store on disk, read-only, folded in this process. No live state, no selection. */
export class StoreSource implements InspectorSource {
  readonly kind = 'store' as const;
  private readonly sessionsModel: Sessions;

  constructor(private readonly store: Store) {
    this.sessionsModel = new Sessions(store);
  }

  static open(path: string): StoreSource | null {
    if (!existsSync(path)) return null;
    return new StoreSource(new Store(path, { readOnly: true }));
  }

  private loaded(id: string) {
    return this.sessionsModel.get(id);
  }

  async sessions() {
    return this.sessionsModel.list();
  }
  async refused() {
    return [];
  }
  async summary(id: string) {
    return this.sessionsModel.summary(id);
  }
  async exchanges(id: string) {
    return this.loaded(id)?.queries.exchanges() ?? null;
  }
  async calls(id: string, filter: CallFilter) {
    return this.loaded(id)?.queries.calls(filter) ?? null;
  }
  async call(id: string, callId: string) {
    return this.loaded(id)?.queries.call(callId) ?? null;
  }
  async tool(id: string, toolCallId: string) {
    return this.loaded(id)?.queries.tool(toolCallId) ?? null;
  }
  async memory(id: string, loopPath: string) {
    return this.loaded(id)?.queries.memory(loopPath) ?? null;
  }
  async memoryEvents(id: string, loopPath?: string) {
    return this.loaded(id)?.queries.memoryEvents(loopPath) ?? null;
  }
  async alerts(id: string) {
    return this.loaded(id)?.queries.alerts() ?? null;
  }
  async logs(id: string) {
    return this.loaded(id)?.model.logs.slice(-5000) ?? null;
  }
  async decisions(id: string) {
    return this.loaded(id)?.queries.decisions() ?? null;
  }
  async state(id: string) {
    return this.loaded(id)?.queries.state() ?? null;
  }
  async duplexLog(id: string) {
    return this.loaded(id)?.queries.duplexLog() ?? null;
  }
  async search(id: string, query: string, limit: number) {
    const loaded = this.loaded(id);
    return loaded ? searchSession(loaded.model, this.store, query, limit) : null;
  }
  async blob(hash: string) {
    const json = this.store.blob(hash);
    return json === undefined ? undefined : (JSON.parse(json) as unknown);
  }
  async selection() {
    return null;
  }

  close(): void {
    this.store.close();
  }
}

/**
 * Picks the hub when one answers and the store otherwise, re-checking every
 * few seconds so a hub started after the agent is found without a restart.
 */
export class ResolvingSource {
  private current: { source: InspectorSource; at: number } | null = null;
  private store: StoreSource | null = null;

  constructor(
    private readonly paths: InspectorPaths,
    private readonly port: () => number,
    private readonly recheckMs = 5_000,
  ) {}

  async get(): Promise<InspectorSource> {
    if (this.current && Date.now() - this.current.at < this.recheckMs) return this.current.source;
    const key = readInspectorKey(this.paths);
    const hub = key ? await HubSource.probe(this.port(), key) : null;
    let source: InspectorSource | null = hub;
    if (!source) {
      this.store ??= StoreSource.open(this.paths.store);
      source = this.store;
    }
    if (!source) throw new Error(`No inspector hub is running and there is no store at ${this.paths.store}. Start one with \`cortex-inspector\`.`);
    this.current = { source, at: Date.now() };
    return source;
  }

  close(): void {
    this.store?.close();
  }
}
