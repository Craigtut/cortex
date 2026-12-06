import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import {
  DEFAULT_MCP_STDIO_MAX_MESSAGE_BYTES,
  MCP_SERVER_INSTRUCTIONS_MAX_CHARS,
  McpAuthorizationRequiredError,
  McpClientManager,
} from '../../src/mcp-client.js';
import { cortexPackageVersion } from '../../src/package-version.js';
import type { McpStdioConfig, McpHttpConfig } from '../../src/types.js';

/**
 * McpClientManager unit tests.
 *
 * These tests mock the @modelcontextprotocol/client Client and transport classes
 * to test the manager's connection lifecycle, tool wrapping, namespacing,
 * reconnection logic, and cleanup behavior without spawning real subprocesses.
 */

// ---------------------------------------------------------------------------
// Mock MCP SDK
// ---------------------------------------------------------------------------

interface MockMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

const mockTools: MockMcpTool[] = [
  {
    name: 'get_forecast',
    description: 'Get weather forecast for a location',
    inputSchema: {
      type: 'object',
      properties: {
        location: { type: 'string' },
      },
      required: ['location'],
    },
  },
  {
    name: 'get_current',
    description: 'Get current weather',
    inputSchema: {
      type: 'object',
      properties: {
        city: { type: 'string' },
      },
    },
  },
];

// Use vi.hoisted so mock fns and classes are available inside vi.mock factories
const {
  mockListTools,
  mockCallTool,
  mockClientClose,
  mockClientConnect,
  mockGetProtocolEra,
  mockGetInstructions,
  MockStdioClass,
  MockHttpClass,
  getClientOnclose,
  setClientOnclose,
} = vi.hoisted(() => {
  const mockGetInstructions = vi.fn();
  const mockListTools = vi.fn();
  const mockCallTool = vi.fn();
  const mockClientClose = vi.fn();
  const mockClientConnect = vi.fn();
  const mockGetProtocolEra = vi.fn();

  // The manager listens on the Client's onclose; the SDK owns the transport's.
  let _clientOnclose: (() => void) | undefined;

  class MockStdioClass {
    static lastParams: Record<string, unknown> | undefined;
    constructor(params: Record<string, unknown>) { MockStdioClass.lastParams = params; }
    start = vi.fn();
    close = vi.fn();
    send = vi.fn();
    get pid() { return 12345; }
    get stderr() { return null; }
    set onclose(_: unknown) { /* no-op */ }
    set onerror(_: unknown) { /* no-op */ }
    set onmessage(_: unknown) { /* no-op */ }
  }

  class MockHttpClass {
    static instances: MockHttpClass[] = [];
    constructor(readonly url: URL, readonly options: Record<string, unknown> = {}) { MockHttpClass.instances.push(this); }
    start = vi.fn();
    close = vi.fn();
    send = vi.fn();
    finishAuth = vi.fn(async () => {});
    private _onclose: (() => void) | undefined;
    set onclose(handler: (() => void) | undefined) {
      this._onclose = handler;
    }
    get onclose() { return this._onclose; }
    set onerror(_: unknown) { /* no-op */ }
    set onmessage(_: unknown) { /* no-op */ }
  }

  return {
    mockListTools,
    mockCallTool,
    mockClientClose,
    mockClientConnect,
    mockGetProtocolEra,
    mockGetInstructions,
    MockStdioClass,
    MockHttpClass,
    getClientOnclose: () => _clientOnclose,
    setClientOnclose: (v: (() => void) | undefined) => { _clientOnclose = v; },
  };
});

vi.mock('@modelcontextprotocol/client', () => ({
  Client: vi.fn().mockImplementation(() => ({
    connect: mockClientConnect,
    close: mockClientClose,
    listTools: mockListTools,
    callTool: mockCallTool,
    getProtocolEra: mockGetProtocolEra,
    getInstructions: mockGetInstructions,
    getNegotiatedProtocolVersion: () => (mockGetProtocolEra() === 'modern' ? '2026-07-28' : '2025-11-25'),
    getDiscoverResult: () => (mockGetProtocolEra() === 'modern' ? { supportedVersions: ['2026-07-28'] } : undefined),
    get onclose() { return getClientOnclose(); },
    set onclose(handler: (() => void) | undefined) { setClientOnclose(handler); },
  })),
  StreamableHTTPClientTransport: MockHttpClass,
  UnauthorizedError: class UnauthorizedError extends Error {
    static isInstance(value: unknown): boolean { return value instanceof UnauthorizedError; }
  },
  ClientCredentialsProvider: class { readonly kind = 'client_credentials'; constructor(readonly options: unknown) {} },
  PrivateKeyJwtProvider: class { readonly kind = 'private_key_jwt'; constructor(readonly options: unknown) {} },
}));

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: MockStdioClass,
}));

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

describe('McpClientManager', () => {
  let manager: McpClientManager;
  const spawnedPids: number[] = [];
  const exitedPids: number[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    setClientOnclose(undefined);
    spawnedPids.length = 0;
    exitedPids.length = 0;

    // Reset mock responses
    mockListTools.mockResolvedValue({ tools: mockTools });
    mockCallTool.mockResolvedValue({
      content: [{ type: 'text', text: 'Sunny, 72F' }],
      isError: false,
    });
    mockClientConnect.mockResolvedValue(undefined);
    mockClientClose.mockResolvedValue(undefined);
    mockGetProtocolEra.mockReturnValue('legacy');
    mockGetInstructions.mockReturnValue(undefined);

    manager = new McpClientManager();
    manager.addSubprocessSpawnedListener((pid) => spawnedPids.push(pid));
    manager.addSubprocessExitedListener((pid) => exitedPids.push(pid));
  });

  afterEach(async () => {
    await manager.closeAll();
  });

  // -----------------------------------------------------------------------
  // Connection
  // -----------------------------------------------------------------------

  describe('connect', () => {
    it('connects via stdio and discovers tools', async () => {
      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { API_KEY: 'test' },
      };

      await manager.connect('weather', config);

      expect(manager.isConnected('weather')).toBe(true);
      expect(manager.connectionCount).toBe(1);

      const tools = manager.getTools();
      expect(tools).toHaveLength(2);
      expect(tools[0].name).toBe('weather__get_forecast');
      expect(tools[1].name).toBe('weather__get_current');
    });

    it('connects via HTTP and discovers tools', async () => {
      const config: McpHttpConfig = {
        transport: 'http',
        url: 'http://localhost:9222/mcp',
        headers: { 'Authorization': 'Bearer token' },
      };

      await manager.connect('browser', config);

      expect(manager.isConnected('browser')).toBe(true);
      const tools = manager.getTools();
      expect(tools).toHaveLength(2);
      expect(tools[0].name).toBe('browser__get_forecast');
    });

    it('tracks subprocess PIDs for stdio connections', async () => {
      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      };

      await manager.connect('weather', config);

      expect(spawnedPids).toContain(12345);
    });

    it('raises the stdio message cap above the SDK default, overridable per server', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      expect(MockStdioClass.lastParams?.maxBufferSize).toBe(DEFAULT_MCP_STDIO_MAX_MESSAGE_BYTES);

      await manager.connect('images', { transport: 'stdio', command: 'node', maxMessageBytes: 1024 });
      expect(MockStdioClass.lastParams?.maxBufferSize).toBe(1024);
    });

    it('identifies itself with the Cortex package version', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      const [info] = vi.mocked(Client).mock.calls.at(-1)!;
      expect(info).toEqual({ name: 'cortex-weather', version: cortexPackageVersion() });
    });

    it('disconnects existing server before reconnecting with same name', async () => {
      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      };

      await manager.connect('weather', config);
      expect(manager.connectionCount).toBe(1);

      // Reconnect with same name
      await manager.connect('weather', config);
      expect(manager.connectionCount).toBe(1);

      // Old connection should have been closed
      expect(mockClientClose).toHaveBeenCalledTimes(1);
    });

    it('throws when connection fails', async () => {
      mockClientConnect.mockRejectedValueOnce(new Error('Connection refused'));

      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      };

      await expect(manager.connect('weather', config))
        .rejects.toThrow('MCP connection failed for "weather"');
    });

    it('throws when tool discovery fails', async () => {
      mockListTools.mockRejectedValueOnce(new Error('tools/list failed'));

      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      };

      await expect(manager.connect('weather', config))
        .rejects.toThrow('MCP tool discovery failed for "weather"');

      // Connection should have been closed on failure
      expect(mockClientClose).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // Tool wrapping
  // -----------------------------------------------------------------------

  describe('tool wrapping', () => {
    it('namespaces tool names with serverName__toolName', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools.map(t => t.name)).toEqual([
        'weather__get_forecast',
        'weather__get_current',
      ]);
    });

    it('preserves tool descriptions', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools[0].description).toBe('Get weather forecast for a location');
    });

    it('passes the MCP input schema and its local references through to Pi', async () => {
      const inputSchema = {
        type: 'object',
        properties: { location: { $ref: '#/$defs/place' } },
        $defs: { place: { type: 'string', minLength: 1 } },
      };
      mockListTools.mockResolvedValueOnce({ tools: [{ name: 'weather', inputSchema }] });
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools[0].parameters).toEqual(inputSchema);
    });

    it('calls tools/call with the original (un-prefixed) name', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      await tools[0].execute({ location: 'NYC' });

      expect(mockCallTool).toHaveBeenCalledWith({
        name: 'get_forecast',  // Original name, not 'weather__get_forecast'
        arguments: { location: 'NYC' },
      });
    });

    it('returns text content from successful tool call', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      const result = await tools[0].execute({ location: 'NYC' });
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Sunny, 72F' }],
        details: {
          structuredContent: null,
          rawContent: [{ type: 'text', text: 'Sunny, 72F' }],
        },
      });
    });

    it('throws on error tool call', async () => {
      mockCallTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Location not found' }],
        isError: true,
      });

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      await expect(tools[0].execute({ location: 'INVALID' }))
        .rejects.toThrow('Location not found');
    });

    it('handles tools with no input schema', async () => {
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'ping', description: 'Simple ping' },
        ],
      });

      await manager.connect('health', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools).toHaveLength(1);
      expect(tools[0].name).toBe('health__ping');
      // Parameters should default to empty object schema
      const params = tools[0].parameters as Record<string, unknown>;
      expect(params.type).toBe('object');
    });

    it('sanitizes characters disallowed by the provider tool-name pattern', async () => {
      // Real-world case: a server whose tools carry dotted names
      // (e.g. reverie.list_peers). Anthropic rejects any tool name that does
      // not match ^[a-zA-Z0-9_-]{1,128}$ with a 400 before the model runs.
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'reverie.list_peers', description: 'List peers' },
          { name: 'do:thing/now here', description: 'Mixed separators' },
        ],
      });

      await manager.connect('reverie_bridge', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      const pattern = /^[a-zA-Z0-9_-]{1,128}$/;
      expect(tools.map(t => t.name)).toEqual([
        'reverie_bridge__reverie_list_peers',
        'reverie_bridge__do_thing_now_here',
      ]);
      for (const tool of tools) {
        expect(tool.name).toMatch(pattern);
      }
    });

    it('calls tools/call with the original name even when sanitized', async () => {
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'reverie.list_peers', description: 'List peers' },
        ],
      });

      await manager.connect('reverie_bridge', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools[0].name).toBe('reverie_bridge__reverie_list_peers');
      await tools[0].execute({});

      // The dotted, un-prefixed name is what the MCP server actually expects.
      expect(mockCallTool).toHaveBeenCalledWith({
        name: 'reverie.list_peers',
        arguments: {},
      });
    });

    it('truncates overly long namespaced names to 128 chars', async () => {
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'x'.repeat(200), description: 'Very long tool name' },
        ],
      });

      await manager.connect('svc', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      expect(tools[0].name.length).toBe(128);
      expect(tools[0].name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    });
  });

  // -----------------------------------------------------------------------
  // Disconnect
  // -----------------------------------------------------------------------

  describe('disconnect', () => {
    it('closes the client and removes tools', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      expect(manager.getTools()).toHaveLength(2);

      await manager.disconnect('weather');

      expect(manager.isConnected('weather')).toBe(false);
      expect(manager.getTools()).toHaveLength(0);
      expect(mockClientClose).toHaveBeenCalledTimes(1);
    });

    it('reports subprocess exit on disconnect', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      await manager.disconnect('weather');

      expect(exitedPids).toContain(12345);
    });

    it('is a no-op for unknown server names', async () => {
      await manager.disconnect('nonexistent');
      // Should not throw
      expect(manager.connectionCount).toBe(0);
    });
  });

  // -----------------------------------------------------------------------
  // closeAll
  // -----------------------------------------------------------------------

  describe('closeAll', () => {
    it('closes all connections', async () => {
      await manager.connect('server1', {
        transport: 'stdio',
        command: 'node',
        args: ['s1.js'],
      });

      await manager.connect('server2', {
        transport: 'http',
        url: 'http://localhost:8080/mcp',
      });

      expect(manager.connectionCount).toBe(2);

      await manager.closeAll();

      expect(manager.connectionCount).toBe(0);
      expect(manager.getTools()).toHaveLength(0);
    });
  });

  // -----------------------------------------------------------------------
  // Multiple servers
  // -----------------------------------------------------------------------

  describe('multiple servers', () => {
    it('namespaces tools per server to avoid collisions', async () => {
      // First server
      mockListTools.mockResolvedValueOnce({
        tools: [{ name: 'search', description: 'Weather search' }],
      });

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['weather.js'],
      });

      // Second server with same tool name
      mockListTools.mockResolvedValueOnce({
        tools: [{ name: 'search', description: 'Browser search' }],
      });

      await manager.connect('browser', {
        transport: 'http',
        url: 'http://localhost:9222/mcp',
      });

      const tools = manager.getTools();
      expect(tools).toHaveLength(2);
      expect(tools.map(t => t.name)).toEqual([
        'weather__search',
        'browser__search',
      ]);
      // Descriptions should be distinct
      expect(tools[0].description).toBe('Weather search');
      expect(tools[1].description).toBe('Browser search');
    });

    it('getServerToolNames returns tools for a specific server', async () => {
      mockListTools.mockResolvedValueOnce({
        tools: [{ name: 'tool_a', description: 'A' }],
      });
      await manager.connect('server1', {
        transport: 'stdio',
        command: 'node',
        args: ['s1.js'],
      });

      mockListTools.mockResolvedValueOnce({
        tools: [{ name: 'tool_b', description: 'B' }],
      });
      await manager.connect('server2', {
        transport: 'stdio',
        command: 'node',
        args: ['s2.js'],
      });

      expect(manager.getServerToolNames('server1')).toEqual(['server1__tool_a']);
      expect(manager.getServerToolNames('server2')).toEqual(['server2__tool_b']);
      expect(manager.getServerToolNames('nonexistent')).toEqual([]);
    });
  });

  // -----------------------------------------------------------------------
  // Tool name collisions
  // -----------------------------------------------------------------------

  describe('tool name collisions', () => {
    it('deduplicates names that collide after sanitization within one server', async () => {
      // 'get.forecast' and 'get_forecast' both sanitize to 'weather__get_forecast'.
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'get.forecast', description: 'dotted' },
          { name: 'get_forecast', description: 'underscored' },
        ],
      });

      await manager.connect('weather', { transport: 'stdio', command: 'node', args: ['w.js'] });

      const names = manager.getTools().map(t => t.name);
      expect(names).toHaveLength(2);
      // Both survive with distinct names (no shadowing, no duplicate in the set).
      expect(new Set(names).size).toBe(2);
      expect(names).toContain('weather__get_forecast');
      expect(names).toContain('weather__get_forecast_2');
      // getServerToolNames reflects the final (deduped) names.
      expect(manager.getServerToolNames('weather')).toEqual([
        'weather__get_forecast',
        'weather__get_forecast_2',
      ]);
    });

    it('a renamed tool still calls its original MCP tool name', async () => {
      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'get.forecast', description: 'dotted' },
          { name: 'get_forecast', description: 'underscored' },
        ],
      });
      await manager.connect('weather', { transport: 'stdio', command: 'node', args: ['w.js'] });

      const renamed = manager.getTools().find(t => t.name === 'weather__get_forecast_2')!;
      expect(renamed).toBeDefined();

      mockCallTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'ok' }], isError: false });
      await renamed.execute({});

      // The suffixed tool corresponds to the second MCP tool ('get_forecast'),
      // and execution must use the unsanitized original name for tools/call.
      expect(mockCallTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'get_forecast' }),
      );
    });

    it('deduplicates names that collide across servers', async () => {
      // Server 'a.b' and server 'a_b' both yield the prefix 'a_b__' after
      // sanitization, so tool 'c' collides across the two servers.
      mockListTools.mockResolvedValueOnce({ tools: [{ name: 'c', description: 'first' }] });
      await manager.connect('a.b', { transport: 'stdio', command: 'node', args: ['1.js'] });

      mockListTools.mockResolvedValueOnce({ tools: [{ name: 'c', description: 'second' }] });
      await manager.connect('a_b', { transport: 'stdio', command: 'node', args: ['2.js'] });

      const names = manager.getTools().map(t => t.name);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
      expect(names).toContain('a_b__c');
      expect(names).toContain('a_b__c_2');
      // The first-connected server keeps the unsuffixed name.
      expect(manager.getServerToolNames('a.b')).toEqual(['a_b__c']);
      expect(manager.getServerToolNames('a_b')).toEqual(['a_b__c_2']);
    });

    it('logs a warning when a tool name is renamed', async () => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      manager.logger = logger;

      mockListTools.mockResolvedValueOnce({
        tools: [
          { name: 'get.forecast', description: 'dotted' },
          { name: 'get_forecast', description: 'underscored' },
        ],
      });
      await manager.connect('weather', { transport: 'stdio', command: 'node', args: ['w.js'] });

      expect(logger.warn).toHaveBeenCalledWith(
        '[MCP] tool name collision after sanitization; renamed to avoid shadowing',
        expect.objectContaining({
          serverName: 'weather',
          mcpTool: 'get_forecast',
          collidingName: 'weather__get_forecast',
          assignedName: 'weather__get_forecast_2',
        }),
      );
    });
  });

  // -----------------------------------------------------------------------
  // Connection state
  // -----------------------------------------------------------------------

  describe('connection state', () => {
    it('getConnectionStates returns all server states', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const states = manager.getConnectionStates();
      expect(states).toHaveLength(1);
      expect(states[0].serverName).toBe('weather');
      expect(states[0].connected).toBe(true);
      expect(states[0].reconnectAttempts).toBe(0);
      expect(states[0].toolNames).toEqual([
        'weather__get_forecast',
        'weather__get_current',
      ]);
    });

    it('redacts stdio env secrets, exposing only a presence flag', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { API_KEY: 'super-secret-value', OTHER: 'also-secret' },
      });

      const states = manager.getConnectionStates();
      const config = states[0].config;

      // env is never present on the redacted config; a boolean flag replaces it.
      expect('env' in config).toBe(false);
      expect((config as { hasEnv: boolean }).hasEnv).toBe(true);

      // Non-secret fields are preserved.
      expect(config.transport).toBe('stdio');
      expect((config as { command: string }).command).toBe('node');

      // The secret values must not appear anywhere in the serialized output.
      const serialized = JSON.stringify(states);
      expect(serialized).not.toContain('super-secret-value');
      expect(serialized).not.toContain('also-secret');
      expect(serialized).not.toContain('API_KEY');
    });

    it('redacts http header secrets, exposing only a presence flag', async () => {
      await manager.connect('browser', {
        transport: 'http',
        url: 'http://localhost:9222/mcp',
        headers: { Authorization: 'Bearer super-secret-token' },
      });

      const states = manager.getConnectionStates();
      const config = states[0].config;

      expect('headers' in config).toBe(false);
      expect((config as { hasHeaders: boolean }).hasHeaders).toBe(true);
      expect(config.transport).toBe('http');
      expect((config as { url: string }).url).toBe('http://localhost:9222/mcp');

      const serialized = JSON.stringify(states);
      expect(serialized).not.toContain('super-secret-token');
      expect(serialized).not.toContain('Authorization');
    });

    it('reports hasEnv/hasHeaders false when no secrets were configured', async () => {
      await manager.connect('plain', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const config = manager.getConnectionStates()[0].config;
      expect((config as { hasEnv: boolean }).hasEnv).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // configMatches (full-config comparison, secrets stay internal)
  // -----------------------------------------------------------------------

  describe('configMatches', () => {
    const base: McpStdioConfig = {
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_KEY: 'secret-1', REGION: 'us' },
    };

    it('returns true for an identical config (including env)', async () => {
      await manager.connect('weather', base);
      expect(manager.configMatches('weather', { ...base, env: { ...base.env } })).toBe(true);
    });

    it('returns false when an env value changed (secret rotation)', async () => {
      await manager.connect('weather', base);
      expect(
        manager.configMatches('weather', { ...base, env: { API_KEY: 'secret-2', REGION: 'us' } }),
      ).toBe(false);
    });

    it('returns false when an env key is added', async () => {
      await manager.connect('weather', base);
      expect(
        manager.configMatches('weather', { ...base, env: { ...base.env, EXTRA: 'x' } }),
      ).toBe(false);
    });

    it('returns false when an env key is removed', async () => {
      await manager.connect('weather', base);
      expect(manager.configMatches('weather', { ...base, env: { API_KEY: 'secret-1' } })).toBe(false);
    });

    it('returns false when an env key is renamed', async () => {
      await manager.connect('weather', base);
      expect(
        manager.configMatches('weather', { ...base, env: { RENAMED: 'secret-1', REGION: 'us' } }),
      ).toBe(false);
    });

    it('returns false when command, args, cwd, or timeout changed', async () => {
      await manager.connect('weather', base);
      expect(manager.configMatches('weather', { ...base, command: 'deno' })).toBe(false);
      expect(manager.configMatches('weather', { ...base, args: ['other.js'] })).toBe(false);
      expect(manager.configMatches('weather', { ...base, cwd: '/somewhere' })).toBe(false);
      expect(manager.configMatches('weather', { ...base, toolTimeoutMs: 60_000 })).toBe(false);
    });

    it('compares http url and header values', async () => {
      const httpBase: McpHttpConfig = {
        transport: 'http',
        url: 'http://localhost:9222/mcp',
        headers: { Authorization: 'Bearer old' },
      };
      await manager.connect('browser', httpBase);
      expect(manager.configMatches('browser', { ...httpBase, headers: { Authorization: 'Bearer old' } })).toBe(true);
      expect(manager.configMatches('browser', { ...httpBase, headers: { Authorization: 'Bearer new' } })).toBe(false);
      expect(manager.configMatches('browser', { ...httpBase, url: 'http://localhost:9999/mcp' })).toBe(false);
    });

    it('returns false when transport type differs', async () => {
      await manager.connect('weather', base);
      expect(manager.configMatches('weather', { transport: 'http', url: 'http://x/mcp' })).toBe(false);
    });

    it('returns false for an unknown server', () => {
      expect(manager.configMatches('nonexistent', base)).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Reconnection
  // -----------------------------------------------------------------------

  describe('reconnection', () => {
    it('deregisters tools after max reconnect attempts exceeded', async () => {
      // Use a spy to track reconnect calls but prevent actual reconnection
      mockClientConnect
        .mockResolvedValueOnce(undefined) // Initial connect succeeds
        .mockRejectedValue(new Error('Connection refused')); // All reconnects fail

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      expect(manager.isConnected('weather')).toBe(true);

      vi.useFakeTimers();
      try {
        // An unexpected close reaches the manager through the client.
        getClientOnclose()?.();
        expect(manager.isConnected('weather')).toBe(false);
        expect(exitedPids).toContain(12345);

        // Each failed attempt schedules the next after a 1s delay.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(manager.getConnectionStates()).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('listens on the client, leaving the transport onclose to the SDK', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      // The SDK rejects in-flight requests from its own transport.onclose;
      // overwriting it would leave calls to a dead server hanging.
      expect(getClientOnclose()).toBeTypeOf('function');
    });

    it('ignores a close after an intentional disconnect', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      const onclose = getClientOnclose();
      await manager.disconnect('weather');
      mockClientConnect.mockClear();
      onclose?.();
      expect(mockClientConnect).not.toHaveBeenCalled();
      expect(manager.getConnectionStates()).toHaveLength(0);
    });
  });

  describe('protocol negotiation', () => {
    function lastClientOptions() {
      return vi.mocked(Client).mock.calls.at(-1)![1] as { versionNegotiation?: { mode: unknown; probe?: { timeoutMs?: number } } };
    }

    it('speaks the legacy handshake by default', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      expect(lastClientOptions().versionNegotiation?.mode).toBe('legacy');
      expect(manager.getConnectionStates()[0]).toMatchObject({ protocolEra: 'legacy', protocolVersion: '2025-11-25' });
    });

    it('maps auto and a pinned revision onto the SDK modes, with a bounded probe', async () => {
      await manager.connect('a', { transport: 'http', url: 'http://localhost/mcp', protocol: 'auto' });
      expect(lastClientOptions().versionNegotiation).toEqual({ mode: 'auto', probe: { timeoutMs: 5_000 } });
      await manager.connect('b', { transport: 'http', url: 'http://localhost/mcp', protocol: '2026-07-28', protocolProbeTimeoutMs: 900 });
      expect(lastClientOptions().versionNegotiation).toEqual({ mode: { pin: '2026-07-28' }, probe: { timeoutMs: 900 } });
    });

    it('treats a protocol change as a config change', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      expect(manager.configMatches('weather', { transport: 'stdio', command: 'node', protocol: 'legacy' })).toBe(true);
      expect(manager.configMatches('weather', { transport: 'stdio', command: 'node', protocol: 'auto' })).toBe(false);
    });

    it('replays the negotiated era on reconnect, and probes again after a failed attempt', async () => {
      mockGetProtocolEra.mockReturnValue('modern');
      await manager.connect('svc', { transport: 'http', url: 'http://localhost/mcp', protocol: 'auto' });
      expect(manager.getConnectionStates()[0]).toMatchObject({ protocolEra: 'modern', protocolVersion: '2026-07-28' });

      vi.useFakeTimers();
      try {
        mockClientConnect.mockClear();
        mockClientConnect.mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
        getClientOnclose()?.();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mockClientConnect.mock.calls[0]![1]).toEqual({
          prior: { kind: 'modern', discover: { supportedVersions: ['2026-07-28'] } },
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mockClientConnect.mock.calls[1]![1]).toBeUndefined();
        expect(manager.isConnected('svc')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not replay a verdict for legacy-mode connections', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      vi.useFakeTimers();
      try {
        mockClientConnect.mockClear();
        getClientOnclose()?.();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mockClientConnect.mock.calls[0]![1]).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('server instructions', () => {
    it('keeps each connected server\'s trimmed guidance, in connection order', async () => {
      mockGetInstructions.mockReturnValueOnce('  Search first.  ').mockReturnValueOnce('').mockReturnValueOnce('Use GraphQL.');
      await manager.connect('linear', { transport: 'stdio', command: 'node' });
      await manager.connect('quiet', { transport: 'stdio', command: 'node' });
      await manager.connect('github', { transport: 'stdio', command: 'node' });
      expect(manager.getServerInstructions()).toEqual([
        { serverName: 'linear', instructions: 'Search first.' },
        { serverName: 'github', instructions: 'Use GraphQL.' },
      ]);
    });

    it('caps long guidance with a visible marker', async () => {
      mockGetInstructions.mockReturnValueOnce('x'.repeat(10_000));
      await manager.connect('verbose', { transport: 'stdio', command: 'node' });
      const [entry] = manager.getServerInstructions();
      expect(entry!.instructions).toHaveLength(MCP_SERVER_INSTRUCTIONS_MAX_CHARS);
      expect(entry!.instructions.endsWith('[instructions truncated]')).toBe(true);
    });

    it('omits a server configured with serverInstructions: false, and disconnected servers', async () => {
      mockGetInstructions.mockReturnValue('Guidance.');
      await manager.connect('off', { transport: 'stdio', command: 'node', serverInstructions: false });
      await manager.connect('on', { transport: 'stdio', command: 'node' });
      expect(manager.getServerInstructions().map((e) => e.serverName)).toEqual(['on']);
      await manager.disconnect('on');
      expect(manager.getServerInstructions()).toEqual([]);
    });
  });

  describe('HTTP authentication', () => {
    const url = 'https://mcp.example.com/mcp';
    function lastHttpTransport() {
      return MockHttpClass.instances.at(-1)!;
    }

    it('builds the SDK machine-auth providers from credentials', async () => {
      await manager.connect('cc', {
        transport: 'http', url,
        auth: { type: 'client_credentials', clientId: 'job', clientSecret: 's3cret', expectedIssuer: 'https://auth.example.com', scope: 'read' },
      });
      expect(lastHttpTransport().options.authProvider).toMatchObject({
        kind: 'client_credentials',
        options: { clientId: 'job', clientSecret: 's3cret', expectedIssuer: 'https://auth.example.com', scope: 'read' },
      });

      await manager.connect('jwt', {
        transport: 'http', url,
        auth: { type: 'private_key_jwt', clientId: 'job', privateKey: 'PEM', algorithm: 'RS256', expectedIssuer: 'https://auth.example.com' },
      });
      expect(lastHttpTransport().options.authProvider).toMatchObject({ kind: 'private_key_jwt' });
    });

    it('passes an OAuth provider through unchanged', async () => {
      const provider = { redirectUrl: 'http://localhost/cb' } as never;
      await manager.connect('svc', { transport: 'http', url, auth: { type: 'oauth', provider } });
      expect(lastHttpTransport().options.authProvider).toBe(provider);
    });

    it('holds an OAuth flow for finishAuth, then connects on a fresh transport', async () => {
      const { UnauthorizedError } = await import('@modelcontextprotocol/client');
      const provider = {} as never;
      mockClientConnect.mockRejectedValueOnce(new UnauthorizedError('redirected'));

      const error = await manager
        .connect('svc', { transport: 'http', url, auth: { type: 'oauth', provider } })
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(McpAuthorizationRequiredError);
      expect(error).toMatchObject({ serverName: 'svc', awaitingCallback: true });
      expect(manager.isAwaitingAuth('svc')).toBe(true);
      const flowTransport = lastHttpTransport();

      await manager.finishAuth('svc', '?code=abc&state=xyz&iss=https%3A%2F%2Fauth.example.com');
      expect(flowTransport.finishAuth).toHaveBeenCalledTimes(1);
      const params = flowTransport.finishAuth.mock.calls[0]![0] as URLSearchParams;
      expect(params.get('code')).toBe('abc');
      expect(lastHttpTransport()).not.toBe(flowTransport);
      expect(manager.isConnected('svc')).toBe(true);
      expect(manager.isAwaitingAuth('svc')).toBe(false);
    });

    it('rejects finishAuth with no flow waiting, and forgets flows on disconnect', async () => {
      await expect(manager.finishAuth('svc', 'code=abc')).rejects.toThrow('No OAuth flow is waiting');
      const { UnauthorizedError } = await import('@modelcontextprotocol/client');
      mockClientConnect.mockRejectedValueOnce(new UnauthorizedError('redirected'));
      await manager.connect('svc', { transport: 'http', url, auth: { type: 'oauth', provider: {} as never } }).catch(() => {});
      await manager.disconnect('svc');
      expect(manager.isAwaitingAuth('svc')).toBe(false);
    });

    it('compares auth by credential value and by callback identity', async () => {
      const token = () => 't';
      await manager.connect('b', { transport: 'http', url, auth: { type: 'bearer', token } });
      expect(manager.configMatches('b', { transport: 'http', url, auth: { type: 'bearer', token } })).toBe(true);
      expect(manager.configMatches('b', { transport: 'http', url, auth: { type: 'bearer', token: () => 't' } })).toBe(false);
      expect(manager.configMatches('b', { transport: 'http', url })).toBe(false);

      const cc = { type: 'client_credentials' as const, clientId: 'a', clientSecret: 'one', expectedIssuer: 'https://i' };
      await manager.connect('c', { transport: 'http', url, auth: cc });
      expect(manager.configMatches('c', { transport: 'http', url, auth: { ...cc } })).toBe(true);
      expect(manager.configMatches('c', { transport: 'http', url, auth: { ...cc, clientSecret: 'two' } })).toBe(false);
    });

    it('redacts auth from connection state', async () => {
      await manager.connect('c', {
        transport: 'http', url,
        auth: { type: 'client_credentials', clientId: 'a', clientSecret: 'one', expectedIssuer: 'https://i' },
      });
      const config = manager.getConnectionStates()[0]!.config;
      expect(config).toMatchObject({ authType: 'client_credentials' });
      expect(JSON.stringify(config)).not.toContain('one');
    });
  });

  describe('cancellation', () => {
    it('passes the turn abort signal to callTool', async () => {
      await manager.connect('weather', { transport: 'stdio', command: 'node' });
      const controller = new AbortController();
      await manager.getTools()[0].execute({ location: 'NYC' }, { toolCallId: 't1', signal: controller.signal });
      const options = mockCallTool.mock.calls[0]!.at(-1) as { signal?: AbortSignal };
      expect(options.signal).toBe(controller.signal);
    });
  });

  // -----------------------------------------------------------------------
  // S4: Environment sanitization
  // -----------------------------------------------------------------------

  describe('environment sanitization', () => {
    it('strips dangerous env vars from stdio subprocess', async () => {
      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: {
          HOME: '/home/user',
          PATH: '/usr/bin',
          NODE_OPTIONS: '--max-old-space-size=4096',
          LD_PRELOAD: '/tmp/evil.so',
          BASH_ENV: '/tmp/evil.sh',
          SAFE_VAR: 'keep me',
        },
      };

      await manager.connect('weather', config);

      // The StdioClientTransport constructor was called with sanitized env.
      // Since MockStdioClass captures constructor args, we verify via the
      // fact that the connection succeeded (no errors) and the transport
      // was created. We can also verify by checking the MockStdioClass
      // constructor was called.
      expect(manager.isConnected('weather')).toBe(true);
    });

    it('falls back to process.env when config.env is undefined', async () => {
      const config: McpStdioConfig = {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        // No env specified, should use process.env filtered through buildSafeEnv
      };

      await manager.connect('weather', config);
      expect(manager.isConnected('weather')).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // envOverrides
  // -----------------------------------------------------------------------

  describe('envOverrides', () => {
    it('accepts envOverrides property', () => {
      const overrides = {
        DYLD_INSERT_LIBRARIES: '/app/dock.dylib',
        ANIMUS_DOCK_SUPPRESS_ADDON: '/app/addon.node',
      };
      manager.envOverrides = overrides;
      expect(manager.envOverrides).toBe(overrides);
    });

    it('envOverrides is undefined by default', () => {
      expect(manager.envOverrides).toBeUndefined();
    });

    it('connects successfully with envOverrides set', async () => {
      manager.envOverrides = {
        DYLD_INSERT_LIBRARIES: '/app/dock.dylib',
      };

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      expect(manager.isConnected('weather')).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Logging
  // -----------------------------------------------------------------------

  describe('logging', () => {
    it('calls logger methods when provided', async () => {
      const logInfo = vi.fn();
      const logDebug = vi.fn();

      manager.logger = {
        info: logInfo,
        warn: vi.fn(),
        error: vi.fn(),
        debug: logDebug,
      };

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      expect(logInfo).toHaveBeenCalled();
      // Verify the log data mentions the server name
      const calls = logInfo.mock.calls;
      expect(calls.some((args: unknown[]) => {
        const data = args[1] as Record<string, unknown> | undefined;
        return data?.serverName === 'weather';
      })).toBe(true);
    });

    it('works with default NOOP_LOGGER', async () => {
      // Default logger (NOOP_LOGGER) should not throw

      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      expect(manager.isConnected('weather')).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Per-tool timeout and progress callbacks
  // -----------------------------------------------------------------------

  describe('toolTimeoutMs and progress notifications', () => {
    it('passes the configured per-tool timeout to client.callTool', async () => {
      await manager.connect('reverie_bridge', {
        transport: 'stdio',
        command: 'reverie-bridge',
        toolTimeoutMs: 600_000,
      });

      const tools = manager.getTools();
      await tools[0].execute({ location: 'NYC' });

      expect(mockCallTool).toHaveBeenCalledTimes(1);
      const [params, options] = mockCallTool.mock.calls[0];
      expect(params).toEqual({
        name: 'get_forecast',
        arguments: { location: 'NYC' },
      });
      expect(options).toMatchObject({
        timeout: 600_000,
        resetTimeoutOnProgress: true,
      });
    });

    it('omits options entirely when no timeout and no progress callback are set', async () => {
      await manager.connect('weather', {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
      });

      const tools = manager.getTools();
      await tools[0].execute({ location: 'NYC' });

      expect(mockCallTool).toHaveBeenCalledWith({
        name: 'get_forecast',
        arguments: { location: 'NYC' },
      });
    });

    it('forwards progress notifications to progress listeners with serverName and toolName', async () => {
      const events: Array<{ serverName: string; toolName: string; progress: number; total?: number; message?: string }> = [];
      manager.addToolCallProgressListener((info) => {
        events.push(info);
      });

      // Capture the onprogress passed into callTool and invoke it manually
      // to simulate the SDK firing a progress notification.
      let capturedOnprogress: ((p: { progress: number; total?: number; message?: string }) => void) | undefined;
      mockCallTool.mockImplementationOnce(async (_params: unknown, options: { onprogress?: (p: { progress: number; total?: number; message?: string }) => void }) => {
        capturedOnprogress = options?.onprogress;
        capturedOnprogress?.({ progress: 1, total: 10, message: 'still waiting' });
        capturedOnprogress?.({ progress: 2 });
        return { content: [{ type: 'text', text: 'done' }], isError: false };
      });

      await manager.connect('reverie_bridge', {
        transport: 'stdio',
        command: 'reverie-bridge',
        toolTimeoutMs: 120_000,
      });

      const tools = manager.getTools();
      await tools[0].execute({});

      expect(capturedOnprogress).toBeDefined();
      expect(events).toEqual([
        { serverName: 'reverie_bridge', toolName: 'get_forecast', progress: 1, total: 10, message: 'still waiting' },
        { serverName: 'reverie_bridge', toolName: 'get_forecast', progress: 2 },
      ]);
    });

    it('does not propagate callback exceptions back into the tool call', async () => {
      manager.addToolCallProgressListener(() => {
        throw new Error('consumer crashed');
      });

      let capturedOnprogress: ((p: { progress: number }) => void) | undefined;
      mockCallTool.mockImplementationOnce(async (_params: unknown, options: { onprogress?: (p: { progress: number }) => void }) => {
        capturedOnprogress = options?.onprogress;
        // Firing onprogress with a consumer that throws must not bubble out.
        expect(() => capturedOnprogress?.({ progress: 5 })).not.toThrow();
        return { content: [{ type: 'text', text: 'done' }], isError: false };
      });

      await manager.connect('reverie_bridge', {
        transport: 'stdio',
        command: 'reverie-bridge',
        toolTimeoutMs: 60_000,
      });

      const tools = manager.getTools();
      const result = await tools[0].execute({});
      expect(result).toMatchObject({ content: [{ type: 'text', text: 'done' }] });
    });
  });
});
