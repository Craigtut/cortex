/**
 * One connected Cortex process: the hub side of the mutual HMAC handshake
 * (docs/inspector/security.md), then `hello`, blobs and records into the
 * store, and commands back to the app (enable, disable, snapshot).
 *
 * Before authentication a socket gets a short deadline and a small message
 * cap, so an unauthenticated peer can neither hold the socket nor make the
 * hub buffer much.
 */

import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import {
  INSPECTOR_PROTOCOL_VERSION,
  appProof,
  createNonce,
  hubProof,
  proofsEqual,
  type AnyRecord,
  type AppToHub,
  type CommandMethod,
  type HelloMessage,
  type HubToApp,
} from '@animus-labs/cortex/inspector';
import type { Store } from '../store/store.js';
import { Sessions } from '../model/sessions.js';
import type { ParkedApp } from './refusals.js';

export const AUTH_DEADLINE_MS = 5_000;
export const PRE_AUTH_MAX_BYTES = 4 * 1024;
/** The protocol versions this hub accepts: the current one and the one before. */
export const SUPPORTED_VERSIONS = new Set([INSPECTOR_PROTOCOL_VERSION, INSPECTOR_PROTOCOL_VERSION - 1].filter((v) => v >= 1));

/**
 * `parked`: an app on an unsupported protocol that passed the key check. The
 * hub holds it open and ignores it, so it neither streams nor redials.
 */
type Phase = 'challenge' | 'confirm' | 'hello' | 'ready' | 'parked' | 'closed';

export interface AppConnectionOptions {
  key: () => Buffer;
  store: Store;
  sessions: Sessions;
  /** Attach automatically after hello (the hub's auto-attach setting). */
  autoAttach: () => boolean;
  onClose(connection: AppConnection): void;
  onReady(connection: AppConnection): void;
  /** An app on an unsupported protocol failed or abandoned the handshake. */
  onVersionRefused?(version: unknown): void;
  /** An app on an unsupported protocol authenticated and is being held open. */
  onParked?(connection: AppConnection, app: ParkedApp): void;
}

export class AppConnection {
  sessionId: string | null = null;
  hello: HelloMessage | null = null;
  attached = false;
  private phase: Phase = 'challenge';
  /** Set when the challenge carried an unsupported version; cleared once reported. */
  private mismatch: { version: unknown } | null = null;
  private sessionEnded = false;
  private nonceA = '';
  private nonceH = '';
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly deadline: NodeJS.Timeout;
  private nextCommand = 1;
  private readonly pending = new Map<string, (result: { ok: boolean; error?: string }) => void>();

  constructor(private readonly socket: Socket, private readonly options: AppConnectionOptions) {
    this.deadline = setTimeout(() => this.close('authentication deadline passed'), AUTH_DEADLINE_MS);
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.onSocketClose());
    // The hub's HTTP server allows half-open sockets, so an app closing its end
    // only emits 'end'; without this the hub would hold a dead connection.
    socket.on('end', () => this.close());
    socket.on('error', () => this.close());
  }

  get ready(): boolean {
    return this.phase === 'ready';
  }

  /** Send a command and resolve with the app's result. */
  command(method: CommandMethod, params?: unknown): Promise<{ ok: boolean; error?: string }> {
    if (this.phase !== 'ready') return Promise.resolve({ ok: false, error: 'not connected' });
    const id = `h${this.nextCommand++}`;
    const result = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      this.pending.set(id, resolve);
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, error: 'command timed out' });
      }, 10_000).unref();
    });
    this.send({ t: 'command', id, method, ...(params !== undefined ? { params: params as never } : {}) });
    return result;
  }

  async attach(): Promise<boolean> {
    const result = await this.command('enable');
    if (result.ok) this.setAttached(true);
    return result.ok;
  }

  async detach(): Promise<boolean> {
    const result = await this.command('disable');
    if (result.ok) this.setAttached(false);
    return result.ok;
  }

  close(reason?: string): void {
    if (this.phase === 'closed') return;
    if (reason && this.phase !== 'ready' && this.phase !== 'parked') this.send({ t: 'auth.error', message: reason });
    // Synchronously, so a hub shutting down ends the session before it closes the store.
    this.endSession();
    this.phase = 'closed';
    clearTimeout(this.deadline);
    this.socket.destroy();
  }

  // -------------------------------------------------------------------------

  private onData(chunk: Buffer): void {
    // A parked app is never attached, so it has nothing to say; drop whatever arrives.
    if (this.phase === 'parked' || this.phase === 'closed') return;
    this.buffer += this.decoder.write(chunk);
    if (this.phase !== 'ready' && this.buffer.length > PRE_AUTH_MAX_BYTES) {
      this.close('message too large before authentication');
      return;
    }
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: AppToHub;
      try {
        message = JSON.parse(line) as AppToHub;
      } catch {
        this.close('malformed message');
        return;
      }
      this.onMessage(message);
      // onMessage can close or park the connection; the cast undoes TS's stale narrowing.
      const after = this.phase as Phase;
      if (after === 'closed' || after === 'parked') return;
    }
  }

  private onMessage(message: AppToHub): void {
    switch (this.phase) {
      case 'challenge': {
        if (message.t !== 'auth.challenge') return this.close('expected auth.challenge');
        if (!SUPPORTED_VERSIONS.has(message.v)) {
          // Finish the key check anyway so the app can say who it is (hello),
          // unless the challenge itself is in a shape this hub can't follow.
          this.mismatch = { version: message.v };
          if (typeof message.nonceA !== 'string' || message.nonceA.length > 128) return this.close(`protocol ${message.v} is not supported by this hub (supports ${[...SUPPORTED_VERSIONS].join(', ')}); update ${message.v > INSPECTOR_PROTOCOL_VERSION ? 'cortex-inspector' : "the app's Cortex"}`);
        }
        this.nonceA = message.nonceA;
        this.nonceH = createNonce();
        this.send({ t: 'auth.response', nonceH: this.nonceH, proofH: hubProof(this.options.key(), this.nonceA, this.nonceH) });
        this.phase = 'confirm';
        return;
      }
      case 'confirm': {
        if (message.t !== 'auth.confirm' || !proofsEqual(appProof(this.options.key(), this.nonceA, this.nonceH), message.proofA)) {
          return this.close('authentication failed');
        }
        clearTimeout(this.deadline);
        this.phase = 'hello';
        this.send({ t: 'auth.ok', sessionId: 'pending' });
        return;
      }
      case 'hello': {
        if (message.t !== 'hello') return this.close('expected hello');
        if (this.mismatch) return this.park(message);
        this.hello = message;
        this.sessionId = Sessions.idFor(message);
        this.options.sessions.open(this.sessionId, message, 'live');
        this.phase = 'ready';
        this.options.onReady(this);
        if (this.options.autoAttach()) void this.attach();
        return;
      }
      case 'ready':
        return this.onReadyMessage(message);
      default:
        return;
    }
  }

  private onReadyMessage(message: AppToHub): void {
    switch (message.t) {
      case 'blobs':
        this.options.store.insertBlobs(message.items);
        return;
      case 'records':
        this.observeProbeState(message.items);
        this.options.sessions.ingest(this.sessionId!, message.items);
        return;
      case 'command.result': {
        const resolve = this.pending.get(message.id);
        if (resolve) {
          this.pending.delete(message.id);
          resolve({ ok: message.ok, ...(message.error !== undefined ? { error: message.error } : {}) });
        }
        return;
      }
      default:
        return;
    }
  }

  private observeProbeState(records: readonly AnyRecord[]): void {
    for (const record of records) {
      if (record.kind === 'probe.state') this.setAttached(record.data.state !== 'detached');
    }
  }

  private setAttached(attached: boolean): void {
    if (this.attached === attached) return;
    this.attached = attached;
    if (this.sessionId) this.options.sessions.setAttached(this.sessionId, attached);
  }

  private send(message: HubToApp): void {
    if (this.socket.writable) this.socket.write(JSON.stringify(message) + '\n');
  }

  /** Hold an authenticated app on an unsupported protocol: no session, no attach, no traffic. */
  private park(hello: unknown): void {
    const h = (typeof hello === 'object' && hello !== null ? hello : {}) as Record<string, unknown>;
    const appName = typeof h['appName'] === 'string' ? h['appName'].slice(0, 200) : null;
    const pid = typeof h['pid'] === 'number' && Number.isInteger(h['pid']) ? h['pid'] : null;
    const version = this.mismatch!.version;
    this.mismatch = null;
    this.phase = 'parked';
    this.buffer = '';
    this.options.onParked?.(this, { version, appName, pid });
  }

  /** A mismatched app that never reached hello: all the hub can report is its version. */
  private reportAbandonedMismatch(): void {
    if (!this.mismatch) return;
    const { version } = this.mismatch;
    this.mismatch = null;
    this.options.onVersionRefused?.(version);
  }

  private onSocketClose(): void {
    this.reportAbandonedMismatch();
    this.phase = 'closed';
    clearTimeout(this.deadline);
    for (const resolve of this.pending.values()) resolve({ ok: false, error: 'disconnected' });
    this.pending.clear();
    this.endSession();
    this.options.onClose(this);
  }

  /** Mark the app's session disconnected, once, whichever side closed first. */
  private endSession(): void {
    if (!this.sessionId || this.sessionEnded) return;
    this.sessionEnded = true;
    this.options.sessions.disconnect(this.sessionId);
  }
}
