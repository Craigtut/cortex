/**
 * The UI's /live feed: a WebSocket that pushes change notices so the web app
 * invalidates the right queries. Notices are coalesced per session over a
 * short window, so a busy session costs the browser a few messages a second,
 * not one per record.
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { LiveNotice } from '../api/types.js';
import type { SessionChange } from '../model/sessions.js';

const COALESCE_MS = 150;

export class LiveFeed {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<WebSocket>();
  private readonly pending = new Map<string, { version: number; kinds: Set<string> }>();
  private sessionsDirty = false;
  private timer: NodeJS.Timeout | null = null;

  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      ws.on('error', () => this.clients.delete(ws));
    });
  }

  notify(change: SessionChange): void {
    if (change.sessionId === null) this.sessionsDirty = true;
    else {
      const entry = this.pending.get(change.sessionId) ?? { version: 0, kinds: new Set<string>() };
      entry.version = Math.max(entry.version, change.version);
      for (const kind of change.kinds) entry.kinds.add(kind);
      this.pending.set(change.sessionId, entry);
    }
    this.timer ??= setTimeout(() => this.flush(), COALESCE_MS);
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const client of this.clients) client.terminate();
    this.wss.close();
  }

  private flush(): void {
    this.timer = null;
    const notices: LiveNotice[] = [];
    if (this.sessionsDirty) notices.push({ t: 'sessions' });
    for (const [sessionId, entry] of this.pending) notices.push({ t: 'session', sessionId, version: entry.version, kinds: [...entry.kinds] });
    this.sessionsDirty = false;
    this.pending.clear();
    for (const notice of notices) {
      const json = JSON.stringify(notice);
      for (const client of this.clients) if (client.readyState === client.OPEN) client.send(json);
    }
  }
}
