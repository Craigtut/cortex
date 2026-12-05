/**
 * The probe's connection to the hub. Dials 127.0.0.1 while the key file
 * exists, authenticates the hub before sending anything (see
 * docs/inspector/security.md), announces the process, then waits for
 * commands. While attached it is a {@link RecordSink}: records stream out
 * through a bounded queue, dropped (with a gap marker) when the hub falls
 * behind rather than growing.
 *
 * Transport: an HTTP Upgrade to `cortex-inspector` on the hub's `/app` path,
 * then newline-delimited JSON on the raw socket. The socket is unref'd, so an
 * idle connection never keeps the host process alive, and browsers cannot
 * open it.
 */

import { request } from 'node:http';
import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { appProof, createNonce, hubProof, proofsEqual } from './protocol/auth.js';
import { INSPECTOR_APP_PATH, INSPECTOR_PROTOCOL_VERSION } from './protocol/version.js';
import type { AnyRecord, RecordDataMap } from './protocol/records.js';
import type { AppToHub, CommandMethod, CommandParams, HelloMessage, HubToApp } from './protocol/wire.js';
import type { RecordSink, SinkEntry } from './recorder.js';

/** The upgrade token apps request on the hub's app path. */
export const INSPECTOR_UPGRADE_PROTOCOL = 'cortex-inspector';

export type ConnectionState = 'stopped' | 'idle' | 'connecting' | 'authenticating' | 'connected';

export interface ConnectionDeps {
  /** The shared key, read fresh each dial; null skips the dial. */
  readKey(): Buffer | null;
  /** The hub port, read fresh each dial. */
  readPort(): number;
  hello(): HelloMessage;
  onCommand(method: CommandMethod, params: CommandParams[CommandMethod] | undefined): void | Promise<void>;
  /** The connection dropped (the probe leaves the attached state). */
  onDisconnect(): void;
  /** Builds a gap record with a fresh seq. */
  makeGap(data: RecordDataMap['stream.gap']): AnyRecord;
  log?(message: string, data?: Record<string, unknown>): void;
  host?: string;
  dialIntervalMs?: number;
  maxBackoffMs?: number;
  authTimeoutMs?: number;
  queueCapBytes?: number;
  flushIntervalMs?: number;
  flushBytes?: number;
}

const DEFAULTS = {
  dialIntervalMs: 3_000,
  maxBackoffMs: 15_000,
  authTimeoutMs: 5_000,
  queueCapBytes: 8 * 1024 * 1024,
  flushIntervalMs: 50,
  flushBytes: 256 * 1024,
};

/** Largest single message accepted from the hub (commands are small). */
const MAX_INBOUND_LINE = 1024 * 1024;

export class HubConnection implements RecordSink {
  private stateValue: ConnectionState = 'stopped';
  private socket: Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private failures = 0;
  private inbound = '';

  // Streaming state, reset per connection.
  private sent = new Set<string>();
  private queue: string[] = [];
  private queuedBytes = 0;
  private dropping = false;
  private gap: { dropped: number; fromSeq: number; toSeq: number } | null = null;

  private readonly opts: typeof DEFAULTS;

  constructor(private readonly deps: ConnectionDeps) {
    this.opts = {
      dialIntervalMs: deps.dialIntervalMs ?? DEFAULTS.dialIntervalMs,
      maxBackoffMs: deps.maxBackoffMs ?? DEFAULTS.maxBackoffMs,
      authTimeoutMs: deps.authTimeoutMs ?? DEFAULTS.authTimeoutMs,
      queueCapBytes: deps.queueCapBytes ?? DEFAULTS.queueCapBytes,
      flushIntervalMs: deps.flushIntervalMs ?? DEFAULTS.flushIntervalMs,
      flushBytes: deps.flushBytes ?? DEFAULTS.flushBytes,
    };
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  /** Begin dialing. Idempotent. */
  start(): void {
    if (this.stateValue !== 'stopped') return;
    this.stateValue = 'idle';
    this.schedule(0);
  }

  /** Stop dialing and close any connection. */
  stop(): void {
    this.stateValue = 'stopped';
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.teardown();
  }

  /** Send queued records now (used before disable and on shutdown). */
  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const socket = this.socket;
    if (!socket || this.stateValue !== 'connected' || this.queue.length === 0) return;
    const chunk = this.queue.join('');
    this.queue = [];
    this.queuedBytes = 0;
    socket.write(chunk);
  }

  /** {@link RecordSink}: queue an entry, or drop it whole when over the cap. */
  write(entry: SinkEntry): void {
    if (this.stateValue !== 'connected' || !this.socket) return;
    const buffered = this.socket.writableLength + this.queuedBytes;
    if (this.dropping && buffered < this.opts.queueCapBytes / 2) this.dropping = false;
    if (this.dropping || buffered >= this.opts.queueCapBytes) {
      this.dropping = true;
      this.noteDrop(entry.record.seq);
      return;
    }

    if (this.gap) {
      const gap = this.gap;
      this.gap = null;
      this.enqueueRecord(this.deps.makeGap({ ...gap, reason: 'backpressure' }));
    }

    const fresh = entry.blobs.filter((b) => !this.sent.has(b.hash));
    if (fresh.length > 0) {
      const items = fresh.map((b) => ({ hash: b.hash, json: b.json() }));
      for (const b of fresh) this.sent.add(b.hash);
      this.enqueue({ t: 'blobs', items });
    }
    this.enqueueRecord(entry.record);
  }

  /** Mark blobs the hub already holds, so they are not resent. */
  markHeld(hashes: readonly string[]): void {
    for (const hash of hashes) this.sent.add(hash);
  }

  /** Send a command result (ok or failed). */
  reply(id: string, ok: boolean, error?: string): void {
    this.send({ t: 'command.result', id, ok, ...(error ? { error } : {}) });
  }

  /** Send the hello again (topology changed while connected). */
  sendHello(): void {
    if (this.stateValue === 'connected') this.send(this.deps.hello());
  }

  // -------------------------------------------------------------------------
  // Dialing and handshake
  // -------------------------------------------------------------------------

  private schedule(delay: number): void {
    if (this.stateValue === 'stopped') return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.dial(), delay);
    this.timer.unref();
  }

  private backoff(): void {
    this.failures++;
    const delay = Math.min(this.opts.dialIntervalMs * 2 ** Math.max(0, this.failures - 1), this.opts.maxBackoffMs);
    this.schedule(delay);
  }

  private dial(): void {
    this.timer = null;
    if (this.stateValue !== 'idle') return;
    const key = this.deps.readKey();
    if (!key) {
      this.schedule(this.opts.dialIntervalMs);
      return;
    }

    this.stateValue = 'connecting';
    const req = request({
      host: this.deps.host ?? '127.0.0.1',
      port: this.deps.readPort(),
      path: INSPECTOR_APP_PATH,
      headers: { Connection: 'Upgrade', Upgrade: INSPECTOR_UPGRADE_PROTOCOL },
      agent: false,
    });
    req.on('upgrade', (res, socket, head) => {
      if (res.statusCode !== 101) {
        socket.destroy();
        this.fail();
        return;
      }
      this.onSocket(socket, head, key);
    });
    req.on('response', (res) => {
      // Something answered without upgrading: not a hub.
      res.resume();
      this.fail();
    });
    req.on('error', () => this.fail());
    req.on('socket', (socket) => socket.unref());
    req.end();
  }

  private onSocket(socket: Socket, head: Buffer, key: Buffer): void {
    if (this.stateValue !== 'connecting') {
      socket.destroy();
      return;
    }
    this.socket = socket;
    this.stateValue = 'authenticating';
    socket.unref();
    socket.setNoDelay(true);
    // Decoded here rather than with setEncoding, so a multi-byte character
    // split across chunks survives.
    const decoder = new StringDecoder('utf8');

    const nonceA = createNonce();
    let nonceH: string | null = null;
    const authTimer = setTimeout(() => this.fail(), this.opts.authTimeoutMs);
    authTimer.unref();

    const onMessage = (msg: HubToApp): void => {
      if (this.stateValue === 'authenticating') {
        if (msg.t === 'auth.response' && nonceH === null) {
          if (typeof msg.nonceH !== 'string' || !proofsEqual(hubProof(key, nonceA, msg.nonceH), msg.proofH)) {
            this.deps.log?.('inspector hub failed authentication; not connecting');
            clearTimeout(authTimer);
            this.fail();
            return;
          }
          nonceH = msg.nonceH;
          this.send({ t: 'auth.confirm', proofA: appProof(key, nonceA, nonceH) });
          return;
        }
        if (msg.t === 'auth.ok' && nonceH !== null) {
          clearTimeout(authTimer);
          this.stateValue = 'connected';
          this.failures = 0;
          this.deps.log?.('inspector hub connected', { sessionId: msg.sessionId });
          this.send(this.deps.hello());
          return;
        }
        if (msg.t === 'auth.error') this.deps.log?.('inspector hub refused the connection', { message: msg.message });
        clearTimeout(authTimer);
        this.fail();
        return;
      }
      if (msg.t === 'command') void this.runCommand(msg.id, msg.method, msg.params);
    };

    const onData = (chunk: Buffer): void => {
      this.inbound += decoder.write(chunk);
      if (this.inbound.length > MAX_INBOUND_LINE && !this.inbound.includes('\n')) {
        this.fail();
        return;
      }
      let newline: number;
      while ((newline = this.inbound.indexOf('\n')) !== -1) {
        const line = this.inbound.slice(0, newline);
        this.inbound = this.inbound.slice(newline + 1);
        if (!line) continue;
        let msg: HubToApp;
        try {
          msg = JSON.parse(line) as HubToApp;
        } catch {
          this.fail();
          return;
        }
        onMessage(msg);
        if (this.socket !== socket) return;
      }
    };
    socket.on('data', onData);
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (this.socket === socket) this.closed();
    });
    socket.on('error', () => {
      // 'close' follows.
    });

    if (head.length > 0) onData(head);
    this.send({ t: 'auth.challenge', v: INSPECTOR_PROTOCOL_VERSION, nonceA });
  }

  private async runCommand(
    id: string,
    method: CommandMethod,
    params: CommandParams[CommandMethod] | undefined,
  ): Promise<void> {
    try {
      if (method === 'blobs.have') {
        const hashes = (params as CommandParams['blobs.have'] | undefined)?.hashes ?? [];
        this.markHeld(hashes);
      } else {
        await this.deps.onCommand(method, params);
      }
      this.reply(id, true);
    } catch (err) {
      this.reply(id, false, err instanceof Error ? err.message : String(err));
    }
  }

  private fail(): void {
    const wasConnected = this.stateValue === 'connected';
    this.teardown();
    if (wasConnected) this.deps.onDisconnect();
    if (this.stateValue === 'stopped') return;
    this.stateValue = 'idle';
    this.backoff();
  }

  private closed(): void {
    const wasConnected = this.stateValue === 'connected';
    this.teardown();
    if (wasConnected) this.deps.onDisconnect();
    if (this.stateValue === 'stopped') return;
    this.stateValue = 'idle';
    // A hub that was up and went away: retry promptly; refusals back off.
    if (wasConnected) {
      this.failures = 0;
      this.schedule(this.opts.dialIntervalMs);
    } else {
      this.backoff();
    }
  }

  private teardown(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) socket.destroy();
    this.inbound = '';
    this.sent = new Set();
    this.queue = [];
    this.queuedBytes = 0;
    this.dropping = false;
    this.gap = null;
  }

  // -------------------------------------------------------------------------
  // Outbound
  // -------------------------------------------------------------------------

  private send(msg: AppToHub): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    socket.write(JSON.stringify(msg) + '\n');
  }

  private enqueueRecord(record: AnyRecord): void {
    this.enqueue({ t: 'records', items: [record] });
  }

  private enqueue(msg: AppToHub): void {
    const line = JSON.stringify(msg) + '\n';
    this.queue.push(line);
    this.queuedBytes += line.length;
    if (this.queuedBytes >= this.opts.flushBytes) {
      this.flush();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), this.opts.flushIntervalMs);
      this.flushTimer.unref();
    }
  }

  private noteDrop(seq: number): void {
    if (this.gap) {
      this.gap.dropped++;
      this.gap.toSeq = seq;
    } else {
      this.gap = { dropped: 1, fromSeq: seq, toSeq: seq };
    }
  }
}
