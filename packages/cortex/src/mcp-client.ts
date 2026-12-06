/**
 * McpClientManager: connects to MCP servers and wraps discovered tools
 * as AgentTool objects for registration with pi-agent-core.
 *
 * Handles two transport types:
 * - Stdio: spawns a subprocess, communicates via stdin/stdout
 * - HTTP: connects to an already-running Streamable HTTP server
 *
 * Tool discovery via tools/list, tool execution via tools/call.
 * Connections are persistent (kept alive between ticks) with health monitoring.
 * Reconnect on subprocess crash (3 attempts before deregistering).
 *
 * References:
 *   - docs/cortex/mcp-integration.md
 *   - docs/cortex/plans/phase-3-plugin-tools.md
 */

import {
  Client,
  ClientCredentialsProvider,
  PrivateKeyJwtProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type {
  AuthProvider,
  CallToolRequestOptions,
  ElicitRequest,
  ElicitResult,
  OAuthClientProvider,
  PriorDiscovery,
  VersionNegotiationMode,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { cortexPackageVersion } from './package-version.js';
import type {
  McpTransportConfig,
  McpConnectionState,
  McpRedactedTransportConfig,
  McpStdioConfig,
  McpHttpConfig,
  McpToolCallProgress,
  McpProtocolMode,
  McpHttpAuth,
  McpBearerAuth,
  McpClientCredentialsAuth,
  McpPrivateKeyJwtAuth,
  McpOAuthAuth,
  McpElicitationHandler,
  McpElicitationRequest,
  McpFormElicitation,
  CortexLogger,
  ToolExecuteContext,
} from './types.js';
import type { CortexTool } from './tool-contract.js';
import type { SandboxProvider } from './sandbox/types.js';
import { NOOP_LOGGER } from './noop-logger.js';
import { buildSafeEnv } from './tools/shared/safe-env.js';

// ---------------------------------------------------------------------------
// Tool contract
// ---------------------------------------------------------------------------

/**
 * Backward-compatible export name for Cortex's canonical tool contract.
 */
export type AgentTool = CortexTool;

// ---------------------------------------------------------------------------
// Internal connection record
// ---------------------------------------------------------------------------

interface McpConnection {
  serverName: string;
  config: McpTransportConfig;
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  tools: AgentTool[];
  connected: boolean;
  reconnectAttempts: number;
  /** Subprocess PID for stdio transports (used for process cleanup). */
  pid: number | null;
  /**
   * The era a probing connection negotiated, replayed on reconnect so it
   * skips the probe (and, on stdio, the probe's extra server process).
   * Dropped after a failed reconnect so the next attempt probes afresh.
   */
  prior?: PriorDiscovery;
  /** The server's usage guidance from the handshake, capped; undefined when none. */
  instructions?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_RECONNECT_ATTEMPTS = 3;

/**
 * Largest single stdio message accepted by default. The SDK's own cap is
 * 10 MB and it closes the connection past it, which a large base64 image
 * result can reach. Overridable per server via `maxMessageBytes`.
 */
export const DEFAULT_MCP_STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** Longest server `instructions` text kept for the system prompt. */
export const MCP_SERVER_INSTRUCTIONS_MAX_CHARS = 4_096;

const INSTRUCTIONS_TRUNCATION_MARKER = '\n[instructions truncated]';

/** The server's instructions, trimmed and capped; undefined when empty. */
function cappedInstructions(client: Client): string | undefined {
  const text = client.getInstructions()?.trim();
  if (!text) return undefined;
  if (text.length <= MCP_SERVER_INSTRUCTIONS_MAX_CHARS) return text;
  return text.slice(0, MCP_SERVER_INSTRUCTIONS_MAX_CHARS - INSTRUCTIONS_TRUNCATION_MARKER.length)
    + INSTRUCTIONS_TRUNCATION_MARKER;
}

/** Default wait for the `server/discover` probe of a probing protocol mode. */
export const DEFAULT_MCP_PROTOCOL_PROBE_TIMEOUT_MS = 5_000;

/** The SDK negotiation mode for a Cortex protocol setting. */
function versionNegotiationMode(protocol: McpProtocolMode): VersionNegotiationMode {
  if (protocol === 'legacy' || protocol === 'auto') return protocol;
  return { pin: protocol };
}

/** The verdict to replay on reconnect, for connections that probed. */
function priorDiscovery(client: Client, config: McpTransportConfig): PriorDiscovery | undefined {
  if ((config.protocol ?? 'legacy') === 'legacy') return undefined;
  if (client.getProtocolEra() === 'modern') {
    const discover = client.getDiscoverResult();
    return discover ? { kind: 'modern', discover } : undefined;
  }
  return client.getProtocolEra() === 'legacy' ? { kind: 'legacy' } : undefined;
}

/**
 * Providers constrain tool names to `^[a-zA-Z0-9_-]{1,128}$` (Anthropic
 * enforces this strictly and rejects the whole request with a 400 before the
 * model runs). MCP servers, however, may name their tools with any characters
 * (dots, colons, slashes, spaces), and server names come from user config, so
 * the namespaced `serverName__toolName` can easily fall outside that pattern.
 * Replace every disallowed character with `_` and cap the length at 128. The
 * original MCP tool name is preserved separately for `tools/call`, so this only
 * rewrites the provider-facing identifier, not what we send back to the server.
 */
const TOOL_NAME_MAX_LENGTH = 128;
function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, TOOL_NAME_MAX_LENGTH);
}

/**
 * Append a deterministic numeric suffix (`_2`, `_3`, ...) to a tool name while
 * keeping it within the provider's {@link TOOL_NAME_MAX_LENGTH} cap. The base
 * name is truncated as needed so the suffix always fits.
 */
function appendToolNameSuffix(name: string, ordinal: number): string {
  const suffix = `_${ordinal}`;
  const maxBase = TOOL_NAME_MAX_LENGTH - suffix.length;
  const base = name.length > maxBase ? name.slice(0, maxBase) : name;
  return `${base}${suffix}`;
}

/**
 * Redact secret-bearing fields from a transport config before it leaves the
 * manager. Stdio `env` and HTTP `headers` carry credentials (API keys, auth
 * tokens); they are dropped entirely and replaced with a boolean presence flag
 * so callers can still tell whether the server was configured with them.
 */
function redactTransportConfig(config: McpTransportConfig): McpRedactedTransportConfig {
  if (config.transport === 'stdio') {
    const { env, ...rest } = config;
    return { ...rest, hasEnv: env !== undefined && Object.keys(env).length > 0 };
  }
  const { headers, auth, ...rest } = config;
  return {
    ...rest,
    hasHeaders: headers !== undefined && Object.keys(headers).length > 0,
    ...(auth ? { authType: auth.type } : {}),
  };
}

/**
 * Whether two auth settings are the same. Callbacks and providers compare by
 * identity (a new provider object is a new credential source); credentials
 * by value.
 */
function authEqual(a: McpHttpAuth | undefined, b: McpHttpAuth | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.type !== b.type) return false;
  switch (a.type) {
    case 'bearer': {
      const other = b as McpBearerAuth;
      return a.token === other.token && a.onUnauthorized === other.onUnauthorized;
    }
    case 'client_credentials': {
      const other = b as McpClientCredentialsAuth;
      return a.clientId === other.clientId && a.clientSecret === other.clientSecret
        && a.expectedIssuer === other.expectedIssuer && a.scope === other.scope;
    }
    case 'private_key_jwt': {
      const other = b as McpPrivateKeyJwtAuth;
      return a.clientId === other.clientId && a.algorithm === other.algorithm
        && a.expectedIssuer === other.expectedIssuer && a.scope === other.scope
        && JSON.stringify(keyMaterial(a.privateKey)) === JSON.stringify(keyMaterial(other.privateKey));
    }
    case 'oauth':
      return a.provider === (b as McpOAuthAuth).provider;
  }
}

function keyMaterial(key: McpPrivateKeyJwtAuth['privateKey']): unknown {
  return key instanceof Uint8Array ? Array.from(key) : key;
}

/** The SDK auth provider for a Cortex auth setting. */
function createAuthProvider(auth: McpHttpAuth): AuthProvider | OAuthClientProvider {
  switch (auth.type) {
    case 'bearer': {
      const provider: AuthProvider = { token: async () => (await auth.token()) ?? undefined };
      const refresh = auth.onUnauthorized;
      if (refresh) provider.onUnauthorized = async () => { await refresh(); };
      return provider;
    }
    case 'client_credentials':
      return new ClientCredentialsProvider({
        clientId: auth.clientId,
        clientSecret: auth.clientSecret,
        expectedIssuer: auth.expectedIssuer,
        ...(auth.scope !== undefined ? { scope: auth.scope } : {}),
      });
    case 'private_key_jwt':
      return new PrivateKeyJwtProvider({
        clientId: auth.clientId,
        privateKey: auth.privateKey,
        algorithm: auth.algorithm,
        expectedIssuer: auth.expectedIssuer,
        ...(auth.scope !== undefined ? { scope: auth.scope } : {}),
      });
    case 'oauth':
      return auth.provider;
  }
}

/**
 * Thrown by `connect()` when an HTTP server requires authorization the
 * configured `auth` could not supply. For the OAuth authorization-code flow
 * the user has been sent to the authorization server: complete it with
 * `McpClientManager.finishAuth(serverName, callbackParams)`.
 */
export class McpAuthorizationRequiredError extends Error {
  override readonly name = 'McpAuthorizationRequiredError';
  constructor(
    readonly serverName: string,
    /** True when an OAuth authorization-code flow is waiting for `finishAuth`. */
    readonly awaitingCallback: boolean,
    cause: unknown,
  ) {
    super(
      awaitingCallback
        ? `MCP server "${serverName}" requires authorization; finish the OAuth flow with finishAuth()`
        : `MCP server "${serverName}" rejected the configured credentials`,
      { cause },
    );
  }
}

/**
 * Deep structural equality for two full MCP transport configs, INCLUDING the
 * secret-bearing fields (`env`, `headers`). Used only inside the manager by
 * {@link McpClientManager.configMatches}, so secrets take part in the
 * comparison but never leave the manager.
 */
function transportConfigsEqual(a: McpTransportConfig, b: McpTransportConfig): boolean {
  if (a.transport !== b.transport) return false;
  if ((a.protocol ?? 'legacy') !== (b.protocol ?? 'legacy')) return false;
  if (a.protocolProbeTimeoutMs !== b.protocolProbeTimeoutMs) return false;
  if ((a.serverInstructions ?? true) !== (b.serverInstructions ?? true)) return false;
  if ((a.liveToolUpdates ?? true) !== (b.liveToolUpdates ?? true)) return false;
  if (a.transport === 'stdio' && b.transport === 'stdio') {
    if (a.command !== b.command) return false;
    if (a.cwd !== b.cwd) return false;
    if (a.toolTimeoutMs !== b.toolTimeoutMs) return false;
    if (a.maxMessageBytes !== b.maxMessageBytes) return false;
    if (!stringArrayEqual(a.args ?? [], b.args ?? [])) return false;
    return stringRecordEqual(a.env ?? {}, b.env ?? {});
  }
  if (a.transport === 'http' && b.transport === 'http') {
    if (a.url !== b.url) return false;
    if (a.toolTimeoutMs !== b.toolTimeoutMs) return false;
    if (!authEqual(a.auth, b.auth)) return false;
    return stringRecordEqual(a.headers ?? {}, b.headers ?? {});
  }
  return false;
}

function stringArrayEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function stringRecordEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/** Append a listener; the returned unsubscribe is idempotent. */
function addListener<T>(listeners: T[], listener: T): () => void {
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index >= 0) listeners.splice(index, 1);
  };
}

// ---------------------------------------------------------------------------
// McpClientManager
// ---------------------------------------------------------------------------

export class McpClientManager {
  private connections = new Map<string, McpConnection>();
  /** OAuth code flows waiting for their callback, by server name. */
  private readonly pendingAuth = new Map<string, { transport: StreamableHTTPClientTransport; config: McpHttpConfig }>();

  // Listener ARRAYS, not single-slot callback fields: one manager (and its
  // stdio subprocesses) can be shared across several loops plus a facade
  // (docs/cortex/duplex/sub-agents.md "MCP and Shared Services"). With a
  // single assignable field, the last loop to wire itself silently
  // disconnects every other observer; with arrays, registration is additive
  // and each registrant unsubscribes its own listener.
  private readonly toolsChangedListeners: Array<() => void> = [];
  private readonly subprocessSpawnedListeners: Array<(pid: number) => void> = [];
  private readonly subprocessExitedListeners: Array<(pid: number) => void> = [];
  private readonly toolCallProgressListeners: Array<(progress: McpToolCallProgress) => void> = [];

  /**
   * Consumer-set environment variable overrides that bypass the security blocklist.
   * Merged ON TOP of the sanitized environment for all stdio subprocesses.
   * Used for macOS dock icon suppression vars (DYLD_INSERT_LIBRARIES, etc.).
   */
  envOverrides?: Record<string, string>;

  /**
   * Optional OS-level sandbox. When present and it implements wrapExec, each
   * stdio MCP server subprocess is wrapped so it runs inside the same OS
   * boundary as shell commands, enforcing denyRead over secrets. Without it a
   * stdio server spawns uncontained and bypasses the sandbox. Set by the
   * manager's owner (AgentLoop, or the facade for a shared manager). HTTP
   * transports are unaffected (no subprocess to contain).
   */
  sandbox?: SandboxProvider;

  /** Logger for MCP diagnostics. Set by the manager's owner. */
  logger: CortexLogger = NOOP_LOGGER;

  /**
   * Single slot, unlike the listeners: an elicitation needs exactly one
   * answer, so the most recent registrant (the consumer, through its loop or
   * facade) owns it.
   */
  private elicitationHandler: McpElicitationHandler | undefined;

  /**
   * Set (or clear) who answers servers' elicitation requests. Whether this
   * client can elicit is declared in the handshake, so set the handler
   * before connecting: servers connected earlier pick it up on their next
   * reconnect. Clearing it declines requests from servers that still
   * believe they can ask.
   */
  setElicitationHandler(handler: McpElicitationHandler | undefined): void {
    this.elicitationHandler = handler;
  }

  /**
   * Register a listener fired whenever the aggregate tool set changes.
   * Loops use this to resync live tools after connect/disconnect/reconnect.
   * Returns an unsubscribe function.
   */
  addToolsChangedListener(listener: () => void): () => void {
    return addListener(this.toolsChangedListeners, listener);
  }

  /**
   * Register a listener for subprocess spawns (PID tracking, so an owner's
   * force-kill deadline and exit safety net cover MCP subprocesses).
   * Returns an unsubscribe function.
   */
  addSubprocessSpawnedListener(listener: (pid: number) => void): () => void {
    return addListener(this.subprocessSpawnedListeners, listener);
  }

  /** Register a listener for subprocess exits. Returns an unsubscribe. */
  addSubprocessExitedListener(listener: (pid: number) => void): () => void {
    return addListener(this.subprocessExitedListeners, listener);
  }

  /**
   * Register a listener fired when an MCP server emits
   * `notifications/progress` during a long-running `tools/call`. The MCP
   * SDK's `resetTimeoutOnProgress` is enabled whenever a per-tool timeout is
   * configured, so a server that keeps emitting progress can stay alive past
   * the wall-clock window. Consumers wire this to whatever UI affordance
   * they have ("still waiting…" banners, log lines). Listener failures are
   * swallowed so a buggy consumer cannot tear down an in-flight tool call.
   * Returns an unsubscribe function.
   */
  addToolCallProgressListener(listener: (progress: McpToolCallProgress) => void): () => void {
    return addListener(this.toolCallProgressListeners, listener);
  }

  private emitToolsChanged(): void {
    for (const listener of [...this.toolsChangedListeners]) {
      try {
        listener();
      } catch (err) {
        this.logger.warn('[MCP] toolsChanged listener threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private emitSubprocessSpawned(pid: number): void {
    for (const listener of [...this.subprocessSpawnedListeners]) {
      try {
        listener(pid);
      } catch (err) {
        this.logger.warn('[MCP] subprocessSpawned listener threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private emitSubprocessExited(pid: number): void {
    for (const listener of [...this.subprocessExitedListeners]) {
      try {
        listener(pid);
      } catch (err) {
        this.logger.warn('[MCP] subprocessExited listener threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Connect to an MCP server and discover its tools.
   *
   * Spawns a subprocess (stdio) or connects to a URL (http), performs
   * the MCP handshake, calls tools/list, and wraps each discovered
   * tool as an AgentTool with namespaced name.
   *
   * @param serverName - Unique name for this server (used for tool namespacing)
   * @param config - Transport configuration
   * @throws Error if connection or tool discovery fails
   */
  async connect(serverName: string, config: McpTransportConfig): Promise<void> {
    // Disconnect existing connection with this name first
    if (this.connections.has(serverName)) {
      await this.disconnect(serverName);
    }
    this.pendingAuth.delete(serverName);

    this.logger.info('[MCP] connecting', { serverName, transport: config.transport });

    const transport = await this.createTransport(config);
    const client = this.createClient(serverName, config);

    try {
      await client.connect(transport);
    } catch (err) {
      // A failed handshake can leave a spawned server running.
      await client.close().catch(() => {});
      if (UnauthorizedError.isInstance(err) && config.transport === 'http') {
        // The OAuth code flow redirected the user; finishAuth needs this
        // transport (it holds the resource metadata and scope from the 401).
        const awaitingCallback = config.auth?.type === 'oauth';
        if (awaitingCallback && transport instanceof StreamableHTTPClientTransport) {
          this.pendingAuth.set(serverName, { transport, config });
        }
        this.logger.warn('[MCP] authorization required', { serverName, awaitingCallback });
        throw new McpAuthorizationRequiredError(serverName, awaitingCallback, err);
      }
      this.logger.error('[MCP] connection failed', { serverName, error: err instanceof Error ? err.message : String(err) });
      throw new Error(`MCP connection failed for "${serverName}": ${err instanceof Error ? err.message : String(err)}`);
    }

    // Track subprocess PID for stdio transports
    let pid: number | null = null;
    if (transport instanceof StdioClientTransport) {
      pid = transport.pid;
      if (pid != null) {
        this.emitSubprocessSpawned(pid);
      }
    }

    // Discover tools
    let tools: AgentTool[];
    try {
      tools = await this.discoverTools(serverName, config, client);
    } catch (err) {
      this.logger.error('[MCP] tool discovery failed', { serverName, error: err instanceof Error ? err.message : String(err) });
      // Close the connection since tool discovery failed
      try {
        await client.close();
      } catch {
        // Best-effort cleanup
      }
      if (pid != null) {
        this.emitSubprocessExited(pid);
      }
      throw new Error(`MCP tool discovery failed for "${serverName}": ${err instanceof Error ? err.message : String(err)}`);
    }

    const connection: McpConnection = {
      serverName,
      config,
      client,
      transport,
      tools,
      connected: true,
      reconnectAttempts: 0,
      pid,
    };
    const prior = priorDiscovery(client, config);
    if (prior) connection.prior = prior;
    const instructions = cappedInstructions(client);
    if (instructions) connection.instructions = instructions;

    // Reconnect on unexpected disconnect. On the client, not the transport:
    // the SDK owns transport.onclose (installed during connect) and uses it to
    // reject in-flight requests, so overwriting it would leave calls to a
    // dead server hanging until their timeout.
    client.onclose = () => {
      this.handleDisconnect(serverName);
    };

    this.connections.set(serverName, connection);
    this.logger.info('[MCP] connected', {
      serverName,
      protocolVersion: client.getNegotiatedProtocolVersion(),
      toolCount: tools.length,
      tools: tools.map(t => t.name),
    });
    this.emitToolsChanged();
  }

  /**
   * Complete an OAuth authorization-code flow that `connect()` started (it
   * threw {@link McpAuthorizationRequiredError} with `awaitingCallback`), then
   * connect. Pass the callback's whole query string or `URLSearchParams`; the
   * SDK validates the `iss` parameter and exchanges the code, and the
   * consumer's provider saves the tokens.
   *
   * The SDK does not check the OAuth `state` parameter: compare it with the
   * value your provider generated before calling this.
   */
  async finishAuth(serverName: string, callbackParams: URLSearchParams | string): Promise<void> {
    const pending = this.pendingAuth.get(serverName);
    if (!pending) throw new Error(`No OAuth flow is waiting for MCP server "${serverName}"`);
    const params = typeof callbackParams === 'string' ? new URLSearchParams(callbackParams) : callbackParams;
    await pending.transport.finishAuth(params);
    this.pendingAuth.delete(serverName);
    // A started transport cannot be restarted: connect on a fresh one, which
    // finds the saved tokens.
    await this.connect(serverName, pending.config);
  }

  /** Whether an OAuth flow for `serverName` is waiting for `finishAuth`. */
  isAwaitingAuth(serverName: string): boolean {
    return this.pendingAuth.has(serverName);
  }

  /**
   * Disconnect from a specific MCP server.
   * Closes the transport and removes all tools from that server.
   *
   * @param serverName - The server name to disconnect
   */
  async disconnect(serverName: string): Promise<void> {
    this.pendingAuth.delete(serverName);
    const conn = this.connections.get(serverName);
    if (!conn) return;

    this.logger.info('[MCP] disconnecting', { serverName });
    conn.connected = false;

    try {
      await conn.client.close();
    } catch (err) {
      this.logger.warn('[MCP] error closing client', { serverName, error: err instanceof Error ? err.message : String(err) });
    }

    if (conn.pid != null) {
      this.emitSubprocessExited(conn.pid);
    }

    this.connections.delete(serverName);
    this.emitToolsChanged();
  }

  /**
   * Close all MCP connections.
   * Kills all stdio subprocesses and closes HTTP connections.
   */
  async closeAll(): Promise<void> {
    this.pendingAuth.clear();
    const names = [...this.connections.keys()];
    const results = await Promise.allSettled(
      names.map(name => this.disconnect(name)),
    );

    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'rejected') {
        this.logger.warn('[MCP] failed to disconnect', { serverName: names[i], error: String((result as PromiseRejectedResult).reason) });
      }
    }
  }

  /**
   * Get all AgentTool objects from all connected MCP servers.
   * Returns tools namespaced as serverName__toolName.
   */
  getTools(): AgentTool[] {
    const allTools: AgentTool[] = [];
    // Tool names are made unique at discovery time (see discoverTools), so the
    // aggregate set should already be collision-free. Guard defensively here
    // anyway: a duplicate name in the provider-facing list can make the
    // provider reject the whole request (Anthropic 400s) or silently shadow a
    // tool. Skip any residual duplicate rather than emit an invalid tool list.
    const seen = new Set<string>();
    for (const conn of this.connections.values()) {
      if (!conn.connected) continue;
      for (const tool of conn.tools) {
        if (seen.has(tool.name)) {
          this.logger.debug('[MCP] dropping duplicate tool name from aggregate set', {
            serverName: conn.serverName,
            toolName: tool.name,
          });
          continue;
        }
        seen.add(tool.name);
        allTools.push(tool);
      }
    }
    return allTools;
  }

  /**
   * Usage guidance from connected servers, in connection order, for the
   * system prompt. Each entry is trimmed and capped at
   * {@link MCP_SERVER_INSTRUCTIONS_MAX_CHARS}. Servers configured with
   * `serverInstructions: false`, and servers that sent none, are omitted.
   */
  getServerInstructions(): Array<{ serverName: string; instructions: string }> {
    const result: Array<{ serverName: string; instructions: string }> = [];
    for (const conn of this.connections.values()) {
      if (!conn.connected || !conn.instructions || conn.config.serverInstructions === false) continue;
      result.push({ serverName: conn.serverName, instructions: conn.instructions });
    }
    return result;
  }

  /**
   * Get tool names from a specific server.
   */
  getServerToolNames(serverName: string): string[] {
    const conn = this.connections.get(serverName);
    if (!conn || !conn.connected) return [];
    return conn.tools.map(t => t.name);
  }

  /**
   * Get the connection state for all servers.
   */
  getConnectionStates(): McpConnectionState[] {
    const states: McpConnectionState[] = [];
    for (const conn of this.connections.values()) {
      const state: McpConnectionState = {
        serverName: conn.serverName,
        // Redact secrets: env (stdio) and headers (http) never leave the manager.
        config: redactTransportConfig(conn.config),
        connected: conn.connected,
        reconnectAttempts: conn.reconnectAttempts,
        toolNames: conn.tools.map(t => t.name),
      };
      if (conn.connected) {
        const era = conn.client.getProtocolEra();
        const version = conn.client.getNegotiatedProtocolVersion();
        if (era) state.protocolEra = era;
        if (version) state.protocolVersion = version;
      }
      states.push(state);
    }
    return states;
  }

  /**
   * Whether the live config for `serverName` structurally matches `desired`.
   *
   * Compares every field of the stored connection config, INCLUDING the
   * secret-bearing `env` (stdio) and `headers` (http). The secrets take part in
   * the comparison but never leave the manager: only a boolean is returned.
   * Consumers (e.g. cortex-code's MCP reconciler and `/mcp-reload`) call this to
   * decide whether a server must be reconnected after its on-disk config
   * changed, without ever reading the stored secrets back out via
   * {@link getConnectionStates} (which is redacted).
   *
   * Returns false when no server is registered under `serverName`; there is
   * nothing to match, so the caller should treat it as a change.
   */
  configMatches(serverName: string, desired: McpTransportConfig): boolean {
    const conn = this.connections.get(serverName);
    if (!conn) return false;
    return transportConfigsEqual(conn.config, desired);
  }

  /**
   * Check if a specific server is connected.
   */
  isConnected(serverName: string): boolean {
    const conn = this.connections.get(serverName);
    return conn?.connected ?? false;
  }

  /**
   * Get the number of active connections.
   */
  get connectionCount(): number {
    let count = 0;
    for (const conn of this.connections.values()) {
      if (conn.connected) count++;
    }
    return count;
  }

  // -----------------------------------------------------------------------
  // Private: Client and transport creation
  // -----------------------------------------------------------------------

  private createClient(serverName: string, config: McpTransportConfig): Client {
    const canElicit = this.elicitationHandler !== undefined;
    const client: Client = new Client(
      { name: `cortex-${serverName}`, version: cortexPackageVersion() },
      {
        capabilities: canElicit ? { elicitation: { form: {}, url: {} } } : {},
        versionNegotiation: {
          mode: versionNegotiationMode(config.protocol ?? 'legacy'),
          probe: { timeoutMs: config.protocolProbeTimeoutMs ?? DEFAULT_MCP_PROTOCOL_PROBE_TIMEOUT_MS },
        },
        // The SDK re-fetches the list (debounced) on tools/list_changed, and on
        // 2026-07-28 opens the subscriptions/listen stream that carries it.
        // Active only when the server advertises tools.listChanged.
        ...(config.liveToolUpdates === false ? {} : {
          listChanged: {
            tools: {
              onChanged: (error, tools) => this.applyToolListChange(serverName, client, error, tools),
            },
          },
        }),
      },
    );
    if (canElicit) {
      // One handler for both delivery paths: a server→client request on the
      // 2025 revisions, an input_required round inside the call on 2026-07-28.
      client.setRequestHandler('elicitation/create', (request, ctx) =>
        this.answerElicitation(serverName, request.params, ctx.mcpReq.signal));
    }
    return client;
  }

  /** Hand an elicitation to the consumer; decline when nobody can answer. */
  private async answerElicitation(
    serverName: string,
    params: ElicitRequest['params'],
    signal: AbortSignal,
  ): Promise<ElicitResult> {
    const handler = this.elicitationHandler;
    const mode = params.mode === 'url' ? 'url' : 'form';
    if (!handler) {
      this.logger.info('[MCP] elicitation declined: no handler', { serverName, mode });
      return { action: 'decline' };
    }
    const request: McpElicitationRequest = params.mode === 'url'
      ? { mode: 'url', serverName, message: params.message, url: params.url, elicitationId: params.elicitationId, signal }
      : {
        mode: 'form',
        serverName,
        message: params.message,
        requestedSchema: params.requestedSchema as McpFormElicitation['requestedSchema'],
        signal,
      };
    this.logger.info('[MCP] elicitation requested', { serverName, mode });
    try {
      const result = await handler(request);
      this.logger.info('[MCP] elicitation answered', { serverName, mode, action: result.action });
      if (result.action !== 'accept') return { action: result.action };
      // URL mode carries no content: the data stays in the browser.
      return mode === 'form' && result.content ? { action: 'accept', content: result.content } : { action: 'accept' };
    } catch (err) {
      // A failing handler must not hand the server an unhandled protocol error.
      this.logger.warn('[MCP] elicitation handler failed; cancelling', {
        serverName,
        error: err instanceof Error ? err.message : String(err),
      });
      return { action: 'cancel' };
    }
  }

  private async createTransport(config: McpTransportConfig): Promise<StdioClientTransport | StreamableHTTPClientTransport> {
    if (config.transport === 'stdio') {
      return this.createStdioTransport(config);
    }
    return this.createHttpTransport(config);
  }

  private async createStdioTransport(config: McpStdioConfig): Promise<StdioClientTransport> {
    // Sanitize environment variables for the subprocess.
    // Strip dangerous vars (LD_PRELOAD, NODE_OPTIONS, etc.) to prevent
    // injection via environment. Uses the same blocklist as the Bash tool.
    // envOverrides are merged ON TOP, bypassing the blocklist for
    // consumer-specified variables (e.g., macOS dock icon suppression).
    const baseEnv = config.env ?? process.env;
    const safeEnv = buildSafeEnv(baseEnv, undefined, this.envOverrides);

    let command = config.command;
    let args = config.args ?? [];
    let env = safeEnv;

    // Contain the MCP server subprocess in the same OS sandbox as shell commands
    // when a wrapExec-capable provider is configured. Without this the server
    // spawns uncontained and bypasses the sandbox's denyRead over secrets.
    // Pass-through when the provider is not enforcing (wrapExec returns the spec
    // unchanged), so behavior is identical with no provider or on Windows.
    if (this.sandbox?.wrapExec) {
      const cwd = config.cwd ?? process.cwd();
      const wrapped = await this.sandbox.wrapExec({ file: command, args, cwd, env });
      command = wrapped.file;
      args = wrapped.args;
      env = wrapped.env;
    }

    // Build params object, only including defined optional fields to satisfy
    // exactOptionalPropertyTypes
    const params: {
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      stderr: 'pipe';
      maxBufferSize: number;
    } = {
      command,
      args,
      env,
      stderr: 'pipe',
      maxBufferSize: config.maxMessageBytes ?? DEFAULT_MCP_STDIO_MAX_MESSAGE_BYTES,
    };
    if (config.cwd !== undefined) params.cwd = config.cwd;

    return new StdioClientTransport(params);
  }

  private createHttpTransport(config: McpHttpConfig): StreamableHTTPClientTransport {
    const url = new URL(config.url);
    return new StreamableHTTPClientTransport(url, {
      ...(config.headers && Object.keys(config.headers).length > 0
        ? { requestInit: { headers: config.headers } }
        : {}),
      ...(config.auth ? { authProvider: createAuthProvider(config.auth) } : {}),
    });
  }

  // -----------------------------------------------------------------------
  // Private: Tool discovery and wrapping
  // -----------------------------------------------------------------------

  /**
   * Discover tools from a connected MCP server and wrap them as AgentTools.
   */
  private async discoverTools(
    serverName: string,
    config: McpTransportConfig,
    client: Client,
  ): Promise<AgentTool[]> {
    const response = await client.listTools();
    return this.wrapServerTools(serverName, config, client, response.tools);
  }

  /**
   * Apply a server's re-fetched tool list (`notifications/tools/list_changed`).
   * Ignores lists from a client that is no longer the server's live one (a
   * reconnect replaced it), and keeps the current tools when the refresh
   * failed, as a dropped list would strand the model mid-task.
   */
  private applyToolListChange(
    serverName: string,
    client: Client,
    error: Error | null,
    listed: Array<{ name: string; description?: string | undefined; inputSchema?: unknown }> | null,
  ): void {
    const connection = this.connections.get(serverName);
    if (!connection || connection.client !== client || !connection.connected) return;
    if (error || !listed) {
      this.logger.warn('[MCP] tool list refresh failed; keeping the current tools', {
        serverName,
        error: error?.message,
      });
      return;
    }
    const before = new Set(connection.tools.map((tool) => tool.name));
    const tools = this.wrapServerTools(serverName, connection.config, client, listed);
    const after = new Set(tools.map((tool) => tool.name));
    const added = [...after].filter((name) => !before.has(name));
    const removed = [...before].filter((name) => !after.has(name));
    const redefined = tools.some((tool) => {
      const old = connection.tools.find((candidate) => candidate.name === tool.name);
      return old !== undefined && (old.description !== tool.description
        || JSON.stringify(old.parameters) !== JSON.stringify(tool.parameters));
    });
    if (added.length === 0 && removed.length === 0 && !redefined) return;
    connection.tools = tools;
    this.logger.info('[MCP] tool list changed', { serverName, added, removed, redefined });
    this.emitToolsChanged();
  }

  /** Wrap a server's MCP tool definitions, applying namespacing and collision rules. */
  private wrapServerTools(
    serverName: string,
    config: McpTransportConfig,
    client: Client,
    listed: Array<{ name: string; description?: string | undefined; inputSchema?: unknown }>,
  ): AgentTool[] {
    const response = { tools: listed };
    const tools: AgentTool[] = [];

    // Seed the used-name set with names already claimed by OTHER connected
    // servers so a new server cannot shadow an existing tool. The connecting
    // server itself is excluded (on reconnect its old tools are still in the
    // map and would otherwise collide with themselves).
    const usedNames = this.collectUsedToolNames(serverName);

    for (const mcpTool of response.tools) {
      const tool = this.wrapMcpTool(
        serverName,
        config,
        {
          name: mcpTool.name,
          description: mcpTool.description,
          inputSchema: mcpTool.inputSchema as Record<string, unknown> | undefined,
        },
        client,
      );

      // Sanitization and the 128-char cap can collapse distinct MCP tool names
      // to the same provider-facing name (within this server or against another
      // server). Assign a unique name so both tools remain callable.
      const uniqueName = this.dedupeToolName(usedNames, tool.name, serverName, mcpTool.name);
      tools.push(uniqueName === tool.name ? tool : { ...tool, name: uniqueName });
    }

    return tools;
  }

  /**
   * Collect the provider-facing names of every tool on all connected servers
   * except `excludeServer`. Used to seed collision detection at discovery time.
   */
  private collectUsedToolNames(excludeServer: string): Set<string> {
    const used = new Set<string>();
    for (const [name, conn] of this.connections) {
      if (name === excludeServer) continue;
      for (const tool of conn.tools) {
        used.add(tool.name);
      }
    }
    return used;
  }

  /**
   * Return a unique provider-facing tool name, appending a deterministic
   * numeric suffix on collision and recording the result in `used`. Logs a
   * warning (once, at discovery) whenever a rename is required.
   */
  private dedupeToolName(
    used: Set<string>,
    name: string,
    serverName: string,
    mcpToolName: string,
  ): string {
    if (!used.has(name)) {
      used.add(name);
      return name;
    }

    let ordinal = 2;
    let candidate = appendToolNameSuffix(name, ordinal);
    while (used.has(candidate)) {
      ordinal++;
      candidate = appendToolNameSuffix(name, ordinal);
    }
    used.add(candidate);

    this.logger.warn('[MCP] tool name collision after sanitization; renamed to avoid shadowing', {
      serverName,
      mcpTool: mcpToolName,
      collidingName: name,
      assignedName: candidate,
    });
    return candidate;
  }

  /**
   * Wrap a single MCP tool definition as an AgentTool.
   *
   * Key details:
   * - Name is prefixed with serverName__ for namespacing
   * - execute() calls tools/call on the MCP connection using the original name
   * - Errors are caught and returned as error results (not thrown)
   */
  private wrapMcpTool(
    serverName: string,
    serverConfig: McpTransportConfig,
    mcpTool: { name: string; description?: string | undefined; inputSchema?: Record<string, unknown> | undefined },
    client: Client,
  ): AgentTool {
    const namespacedName = sanitizeToolName(`${serverName}__${mcpTool.name}`);

    // Capture the per-server timeout (if any). `resetTimeoutOnProgress` is
    // enabled whenever a timeout is configured so a server that emits regular
    // progress can outlive its wall-clock window. The execute closure below is
    // an arrow function, so reads of the progress listener array stay in sync
    // with whatever consumers register after this wrapper is created.
    const toolTimeoutMs = serverConfig.toolTimeoutMs;

    return {
      name: namespacedName,
      description: mcpTool.description ?? '',
      parameters: mcpTool.inputSchema ?? { type: 'object', properties: {} },
      // Marks this tool as MCP-sourced so AgentLoop's deferred-tool
      // partitioning can identify it without rechecking by name prefix.
      isMcp: true,
      execute: async (args: unknown, context?: ToolExecuteContext): Promise<unknown> => {
        try {
          const hasTimeout = typeof toolTimeoutMs === 'number' && toolTimeoutMs > 0;
          const hasProgressCallback = this.toolCallProgressListeners.length > 0;
          // Aborting the turn cancels the call (the SDK sends
          // notifications/cancelled) instead of leaving the server working.
          const signal = context?.signal;
          let result;
          if (hasTimeout || hasProgressCallback || signal) {
            const callOptions: CallToolRequestOptions = {};
            if (signal) callOptions.signal = signal;
            if (hasTimeout) {
              callOptions.timeout = toolTimeoutMs;
              callOptions.resetTimeoutOnProgress = true;
            }
            if (hasProgressCallback) {
              callOptions.onprogress = (progress) => {
                const payload: McpToolCallProgress = {
                  serverName,
                  toolName: mcpTool.name,
                  progress: progress.progress,
                };
                if (progress.total !== undefined) payload.total = progress.total;
                if (progress.message !== undefined) payload.message = progress.message;
                for (const listener of [...this.toolCallProgressListeners]) {
                  try {
                    listener(payload);
                  } catch (err) {
                    this.logger.warn?.(
                      `onToolCallProgress listener threw for ${namespacedName}`,
                      { error: err instanceof Error ? err.message : String(err) },
                    );
                  }
                }
              };
            }
            result = await client.callTool(
              {
                name: mcpTool.name,  // Original name (no prefix)
                arguments: (args ?? {}) as Record<string, unknown>,
              },
              callOptions,
            );
          } else {
            result = await client.callTool({
              name: mcpTool.name,  // Original name (no prefix)
              arguments: (args ?? {}) as Record<string, unknown>,
            });
          }

          // Return text content from MCP result
          if (result.isError) {
            const errorText = Array.isArray(result.content)
              ? result.content
                  .filter((c): c is { type: 'text'; text: string } =>
                    typeof c === 'object' && c !== null && 'type' in c && c.type === 'text')
                  .map(c => c.text)
                  .join('\n')
              : String(result.content);
            throw new Error(errorText || 'MCP tool call failed');
          }

          const normalizedContent: Array<
            | { type: 'text'; text: string }
            | { type: 'image'; data: string; mimeType: string }
          > = [];

          if (Array.isArray(result.content)) {
            for (const item of result.content) {
              if (!item || typeof item !== 'object') {
                normalizedContent.push({ type: 'text', text: String(item) });
                continue;
              }

              const block = item as Record<string, unknown>;
              const type = block['type'];

              if (type === 'text' && typeof block['text'] === 'string') {
                normalizedContent.push({ type: 'text', text: block['text'] });
                continue;
              }

              if (type === 'image' &&
                  typeof block['data'] === 'string' &&
                  typeof block['mimeType'] === 'string') {
                normalizedContent.push({
                  type: 'image',
                  data: block['data'],
                  mimeType: block['mimeType'],
                });
                continue;
              }

              normalizedContent.push({
                type: 'text',
                text: JSON.stringify(block, null, 2),
              });
            }
          }

          const structuredContent = result.structuredContent;
          if (normalizedContent.length === 0) {
            if (structuredContent !== undefined) {
              normalizedContent.push({
                type: 'text',
                text: JSON.stringify(structuredContent, null, 2),
              });
            } else {
              normalizedContent.push({
                type: 'text',
                text: String(result.content ?? ''),
              });
            }
          }

          return {
            content: normalizedContent,
            details: {
              structuredContent: structuredContent ?? null,
              rawContent: result.content ?? null,
            },
          };
        } catch (err) {
          // Re-throw as a standard error for pi-agent-core to handle
          if (err instanceof Error) throw err;
          throw new Error(`MCP tool call "${mcpTool.name}" failed: ${String(err)}`);
        }
      },
    };
  }

  // -----------------------------------------------------------------------
  // Private: Reconnect handling
  // -----------------------------------------------------------------------

  /**
   * Handle unexpected disconnection from an MCP server.
   * Attempts reconnection up to MAX_RECONNECT_ATTEMPTS times.
   */
  private handleDisconnect(serverName: string): void {
    const conn = this.connections.get(serverName);
    if (!conn) return;

    // Already disconnected intentionally
    if (!conn.connected) return;

    conn.connected = false;
    conn.reconnectAttempts++;

    if (conn.pid != null) {
      this.emitSubprocessExited(conn.pid);
      conn.pid = null;
    }

    this.logger.warn('[MCP] unexpected disconnect', { serverName, attempt: conn.reconnectAttempts, maxAttempts: MAX_RECONNECT_ATTEMPTS });

    if (conn.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.logger.error('[MCP] reconnect exhausted, deregistering', { serverName, maxAttempts: MAX_RECONNECT_ATTEMPTS });
      this.connections.delete(serverName);
      this.emitToolsChanged();
      return;
    }

    // Attempt reconnect asynchronously
    this.attemptReconnect(serverName, conn.config).catch((err) => {
      this.logger.error('[MCP] reconnect attempt failed', { serverName, error: err instanceof Error ? err.message : String(err) });
    });
  }

  /**
   * Attempt to reconnect to an MCP server.
   */
  private async attemptReconnect(serverName: string, config: McpTransportConfig): Promise<void> {
    // Brief delay before reconnect
    await new Promise(resolve => setTimeout(resolve, 1000));

    const existing = this.connections.get(serverName);
    if (!existing) return; // Was deregistered during delay

    let client: Client | null = null;
    let pid: number | null = null;

    try {
      // Attempt fresh connection
      const transport = await this.createTransport(config);
      client = this.createClient(serverName, config);

      // Replay the era verdict so a probing connection skips the probe.
      await client.connect(transport, existing.prior ? { prior: existing.prior } : undefined);

      // Track subprocess PID
      if (transport instanceof StdioClientTransport) {
        pid = transport.pid;
        if (pid != null) {
          this.emitSubprocessSpawned(pid);
        }
      }

      // Rediscover tools using the config passed to attemptReconnect so the
      // toolTimeoutMs and other per-server settings carry across reconnects.
      const tools = await this.discoverTools(serverName, config, client);

      // On the client, not the transport (see connect()).
      client.onclose = () => {
        this.handleDisconnect(serverName);
      };

      // Update connection record
      existing.client = client;
      existing.transport = transport;
      existing.tools = tools;
      existing.connected = true;
      existing.pid = pid;
      // A restarted server may send different guidance.
      const instructions = cappedInstructions(client);
      if (instructions) existing.instructions = instructions;
      else delete existing.instructions;
      // Keep reconnectAttempts as-is (reset only on fresh connect)

      this.logger.info('[MCP] reconnected', { serverName, toolCount: tools.length });
      this.emitToolsChanged();
    } catch (err) {
      // Clean up resources from partial connection
      if (client) {
        try { await client.close(); } catch { /* best-effort */ }
      }
      if (pid != null) {
        this.emitSubprocessExited(pid);
      }

      this.logger.warn('[MCP] reconnect failed', { serverName, error: err instanceof Error ? err.message : String(err) });
      // The server may have changed eras; the next attempt probes afresh.
      delete existing.prior;
      existing.reconnectAttempts++;
      if (existing.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        this.logger.error('[MCP] max reconnect attempts exceeded, deregistering', { serverName });
        this.connections.delete(serverName);
        this.emitToolsChanged();
      } else {
        // Schedule another attempt since transport.onclose may not fire
        this.attemptReconnect(serverName, config).catch((retryErr) => {
          this.logger.error('[MCP] subsequent reconnect failed', { serverName, error: retryErr instanceof Error ? retryErr.message : String(retryErr) });
        });
      }
    }
  }
}
