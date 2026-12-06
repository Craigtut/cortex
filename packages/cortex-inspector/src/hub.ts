/**
 * The hub: composes the store, the sessions, the app connections, the HTTP
 * server, the live feed and the UI selection. `startHub` is what the CLI and
 * the end-to-end tests run.
 */

import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  INSPECTOR_DEFAULT_PORT,
  ensureInspectorDir,
  inspectorKeyExists,
  inspectorPaths,
  insecureKeyReason,
  readInspectorKey,
  writeInspectorConfig,
  writeInspectorKey,
  type InspectorPaths,
} from '@animus-labs/cortex/inspector';
import type { Selection } from './api/types.js';
import { AppConnection, SUPPORTED_VERSIONS } from './apps/app-connection.js';
import { RefusedConnections } from './apps/refusals.js';
import { LiveFeed } from './live/live-feed.js';
import { Sessions } from './model/sessions.js';
import { createApi } from './server/api.js';
import { BrowserAuth } from './server/browser-auth.js';
import { createHubServer } from './server/http-server.js';
import { LINK_PROOF_HEADER, LinkProofVerifier } from './server/link-proof.js';
import { mcpBearerValid } from './server/mcp-token.js';
import { Store } from './store/store.js';
import { applyRetention, pruneRecordings, type PruneResult, type RetentionPolicy } from './store/retention.js';

const PRUNE_INTERVAL_MS = 6 * 3_600_000;
const KEY_CHECK_MS = 2_000;

export interface HubOptions {
  /** Retention for the store and recordings (default 14 days, 2 GB). */
  retention?: RetentionPolicy;
  /** Inspector home (key, config, store). Default `~/.cortex/inspector`. */
  home?: string;
  /** Port on 127.0.0.1; 0 picks a free one. Default from config, else 9737. */
  port?: number;
  /** Directory of the built web app. */
  webDir?: string | null;
  /** Attach every app as soon as it connects. */
  autoAttach?: boolean;
  /** Store path override (tests use ':memory:'). */
  storePath?: string;
}

export interface Hub {
  port: number;
  url: string;
  paths: InspectorPaths;
  store: Store;
  sessions: Sessions;
  auth: BrowserAuth;
  connections(): AppConnection[];
  /** A one-time UI link. */
  uiUrl(): string;
  close(): Promise<void>;
}

export async function startHub(options: HubOptions = {}): Promise<Hub> {
  const paths = inspectorPaths(options.home);
  ensureInspectorDir(paths);
  if (!inspectorKeyExists(paths)) writeInspectorKey(paths);
  const insecure = insecureKeyReason(paths);
  if (insecure) throw new Error(insecure);
  const initialKey = readInspectorKey(paths);
  if (!initialKey) throw new Error(`Could not read the inspector key at ${paths.key}`);
  let key: Buffer = initialKey;

  const store = new Store(options.storePath ?? paths.store);
  const sessions = new Sessions(store);
  const live = new LiveFeed();
  const refused = new RefusedConnections([...SUPPORTED_VERSIONS], Math.max(...SUPPORTED_VERSIONS));
  sessions.onChange((change) => live.notify(change));
  const connections = new Set<AppConnection>();
  let port = 0;
  const auth = new BrowserAuth(() => port);
  let selection: Selection = { sessionId: null, view: null, entity: null, loopPath: null, range: null, updatedAt: Date.now() };

  const connectionFor = (sessionId: string) => [...connections].find((c) => c.sessionId === sessionId && c.ready);
  const api = createApi({
    store,
    sessions,
    auth,
    refused: () => refused.list(),
    attach: async (sessionId, attached) => {
      const connection = connectionFor(sessionId);
      if (!connection) return { ok: false, error: 'session is not connected' };
      const ok = attached ? await connection.attach() : await connection.detach();
      return ok ? { ok } : { ok, error: `the app did not ${attached ? 'attach' : 'detach'}` };
    },
    refreshState: async (sessionId) => {
      const connection = connectionFor(sessionId);
      if (!connection) return { ok: false, error: 'session is not connected' };
      const result = await connection.command('snapshot');
      return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'the app did not send a snapshot' };
    },
    selection: {
      get: () => selection,
      set: (next) => (selection = { ...selection, ...next, updatedAt: Date.now() }),
    },
  });

  const prune = (): PruneResult => {
    const result = applyRetention(store, { protect: sessions.connectedIds(), ...(options.retention ? { policy: options.retention } : {}) });
    sessions.forget(result.deletedSessions);
    pruneRecordings(paths.recordings, options.retention ? { policy: options.retention } : {});
    return result;
  };
  if (options.storePath !== ':memory:') prune();
  const pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
  pruneTimer.unref();

  // A rotated key (`cortex-inspector rotate-key`) drops every app; each
  // reauthenticates with the new key on its next dial (security.md).
  const keyTimer = setInterval(() => {
    const current = readInspectorKey(paths);
    if (!current || current.equals(key)) return;
    key = current;
    for (const connection of connections) connection.close();
  }, KEY_CHECK_MS);
  keyTimer.unref();

  const proofs = new LinkProofVerifier(() => (key = readInspectorKey(paths) ?? key));
  const uiUrl = () => `http://127.0.0.1:${port}/#token=${auth.mintToken()}`;

  const server: Server = createHubServer({
    auth,
    api,
    mintLinkForCli: (req) => (proofs.verify(req.headers[LINK_PROOF_HEADER]) ? uiUrl() : null),
    pruneForCli: (req) => (proofs.verify(req.headers[LINK_PROOF_HEADER]) ? prune() : null),
    mcpAllowed: (req) => req.headers.authorization !== undefined && mcpBearerValid(req, (key = readInspectorKey(paths) ?? key)),
    webDir: options.webDir ?? null,
    onApp: (socket: Socket) => {
      const connection = new AppConnection(socket, {
        key: () => (key = readInspectorKey(paths) ?? key),
        store,
        sessions,
        autoAttach: () => options.autoAttach ?? false,
        onReady: () => {},
        onClose: (c) => {
          connections.delete(c);
          if (refused.unpark(c)) live.notify({ sessionId: null });
        },
        onVersionRefused: (version) => {
          if (refused.record(version)) live.notify({ sessionId: null });
        },
        onParked: (c, app) => {
          refused.park(c, app);
          live.notify({ sessionId: null });
        },
      });
      connections.add(connection);
    },
    onLive: (req, socket, head) => live.upgrade(req, socket, head),
  });

  const wanted = options.port ?? INSPECTOR_DEFAULT_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(wanted, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  // Apps read the port from here; written every start so a stale port never lingers.
  writeInspectorConfig(paths, { port });

  const url = `http://127.0.0.1:${port}`;
  return {
    port,
    url,
    paths,
    store,
    sessions,
    auth,
    connections: () => [...connections],
    uiUrl,
    close: async () => {
      clearInterval(pruneTimer);
      clearInterval(keyTimer);
      for (const connection of connections) connection.close();
      live.close();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      store.close();
    },
  };
}
