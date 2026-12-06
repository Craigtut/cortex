/**
 * A minimal hub for probe tests: accepts the `cortex-inspector` upgrade on
 * /app, runs the hub side of the HMAC handshake with a given key (a wrong key
 * plays a rogue hub), and records every message the app sends.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { createNonce, hubProof, appProof, proofsEqual } from '../../src/inspector/protocol/auth.js';
import type { AnyRecord } from '../../src/inspector/protocol/records.js';
import type { AppToHub, CommandMethod, HelloMessage, HubToApp } from '../../src/inspector/protocol/wire.js';

export interface FakeHub {
  port: number;
  upgrades: number;
  messages: AppToHub[];
  records(): AnyRecord[];
  blobs: Map<string, string>;
  hello(): HelloMessage | undefined;
  authenticated: boolean;
  /** Stop reading from the app socket (to force backpressure). */
  pause(): void;
  resume(): void;
  command(method: CommandMethod, params?: unknown): void;
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  dropConnection(): void;
  close(): Promise<void>;
  /** Which protocol versions the hub accepts in the challenge; refusals get an `auth.error`. Default: all. */
  acceptVersion: (v: number) => boolean;
}

export async function startFakeHub(key: Buffer): Promise<FakeHub> {
  let socket: Socket | null = null;
  let acceptVersion = (_v: number): boolean => true;
  let nextCommand = 1;
  const state = {
    upgrades: 0,
    authenticated: false,
    messages: [] as AppToHub[],
    blobs: new Map<string, string>(),
  };

  const server: Server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, sock: Socket) => {
    state.upgrades++;
    if (req.url !== '/app' || req.headers.upgrade !== 'cortex-inspector') {
      sock.destroy();
      return;
    }
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: cortex-inspector\r\nConnection: Upgrade\r\n\r\n');
    socket = sock;
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let nonceA = '';
    let nonceH = '';
    const send = (msg: HubToApp): void => {
      sock.write(JSON.stringify(msg) + '\n');
    };
    sock.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let i: number;
      while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as AppToHub;
        state.messages.push(msg);
        if (msg.t === 'auth.challenge' && !acceptVersion(msg.v)) {
          send({ t: 'auth.error', message: `protocol ${msg.v} is not supported by this hub` });
          // Hang up shortly after, so anything the app sends past the refusal is still recorded.
          setTimeout(() => sock.destroy(), 50);
          return;
        } else if (msg.t === 'auth.challenge') {
          nonceA = msg.nonceA;
          nonceH = createNonce();
          send({ t: 'auth.response', nonceH, proofH: hubProof(key, nonceA, nonceH) });
        } else if (msg.t === 'auth.confirm') {
          if (proofsEqual(appProof(key, nonceA, nonceH), msg.proofA)) {
            state.authenticated = true;
            send({ t: 'auth.ok', sessionId: 's1' });
          } else {
            send({ t: 'auth.error', message: 'bad proof' });
            sock.destroy();
          }
        } else if (msg.t === 'blobs') {
          for (const item of msg.items) state.blobs.set(item.hash, item.json);
        }
      }
    });
    sock.on('error', () => {});
  });

  const sockets = new Set<Socket>();
  server.on('connection', (sock: Socket) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const hub: FakeHub = {
    port,
    get upgrades() {
      return state.upgrades;
    },
    get messages() {
      return state.messages;
    },
    get blobs() {
      return state.blobs;
    },
    get authenticated() {
      return state.authenticated;
    },
    records: () => state.messages.flatMap((m) => (m.t === 'records' ? m.items : [])),
    hello: () => state.messages.find((m): m is HelloMessage => m.t === 'hello'),
    pause: () => socket?.pause(),
    resume: () => socket?.resume(),
    command: (method, params) => {
      socket?.write(JSON.stringify({ t: 'command', id: `cmd${nextCommand++}`, method, params }) + '\n');
    },
    waitFor: async (predicate, timeoutMs = 3000) => {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for fake hub condition');
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    dropConnection: () => socket?.destroy(),
    get acceptVersion() {
      return acceptVersion;
    },
    set acceptVersion(fn) {
      acceptVersion = fn;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) sock.destroy();
        server.close(() => resolve());
      }),
  };
  return hub;
}
