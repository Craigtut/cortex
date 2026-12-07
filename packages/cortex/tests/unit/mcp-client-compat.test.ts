/**
 * McpClientManager against real MCP servers over stdio: a 2025-era server
 * built with the v1 SDK and a server built with the v2 SDK. Unlike
 * mcp-client.test.ts nothing is mocked, so these pin the wire behavior the
 * manager depends on (pagination, progress, cancellation, crash handling,
 * the message cap).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { AgentLoop } from '../../src/agent-loop.js';
import type { PiAgent, PiModel } from '../../src/agent-loop.js';
import { MCP_INSTRUCTIONS_SECTION } from '../../src/agent-loop/system-prompt.js';
import { McpAuthorizationRequiredError, McpClientManager } from '../../src/mcp-client.js';
import { wrapModel } from '../../src/model-wrapper.js';
import type { AgentLoopConfig, McpElicitationRequest, McpStdioConfig } from '../../src/types.js';
import { startHttpMcpServer, type TestHttpServer } from '../helpers/mcp-servers/http-server.js';

const LEGACY_SERVER = fileURLToPath(new URL('../helpers/mcp-servers/legacy-server.mjs', import.meta.url));
const MODERN_SERVER = fileURLToPath(new URL('../helpers/mcp-servers/modern-server.mjs', import.meta.url));

function stdio(script: string, extra: Partial<McpStdioConfig> = {}): McpStdioConfig {
  return { transport: 'stdio', command: process.execPath, args: [script], ...extra };
}

/** A loop over a stub pi agent: enough to compose its system prompt. */
function createLoop(): AgentLoop {
  const agent = {
    state: { messages: [], systemPrompt: '', tools: [] },
    subscribe() { return () => {}; },
    async prompt() { return { content: 'ok' }; },
    abort() {},
    async waitForIdle() {},
    reset() {},
    steer() {},
  } as unknown as PiAgent;
  const Ctor = AgentLoop as unknown as new (agent: PiAgent, config: AgentLoopConfig, tools: unknown[], options: object) => AgentLoop;
  return new Ctor(agent, {
    model: wrapModel({ provider: 'anthropic', name: 'claude-sonnet-4-20250514' } as PiModel, 'anthropic', 'claude-sonnet-4-20250514'),
    workingDirectory: process.cwd(),
    initialBasePrompt: 'Test prompt',
    slots: [],
  }, [], { enableSubAgentTool: false, enableLoadSkillTool: false });
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((block) => block.text ?? '').join('\n');
}

describe('McpClientManager against real servers', () => {
  const managers: McpClientManager[] = [];
  function createManager(): McpClientManager {
    const manager = new McpClientManager();
    managers.push(manager);
    return manager;
  }
  function tool(manager: McpClientManager, name: string) {
    const found = manager.getTools().find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}; have ${manager.getTools().map((t) => t.name).join(', ')}`);
    return found;
  }

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.closeAll()));
  });

  describe('2025-era server (v1 SDK)', () => {
    it('discovers every page of a paginated tool list', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER));
      expect(manager.getTools().map((t) => t.name)).toEqual([
        'legacy__echo', 'legacy__fails', 'legacy__slow', 'legacy__hang',
        'legacy__crash', 'legacy__big', 'legacy__add_tool',
      ]);
      expect(textOf(await tool(manager, 'legacy__echo').execute({ text: 'hi' }))).toBe('echo:hi');
    });

    it('surfaces an isError result as a thrown error with the server text', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER));
      await expect(tool(manager, 'legacy__fails').execute({})).rejects.toThrow('boom');
    });

    it('delivers progress notifications to listeners', async () => {
      const manager = createManager();
      const progress: number[] = [];
      manager.addToolCallProgressListener((event) => progress.push(event.progress));
      await manager.connect('legacy', stdio(LEGACY_SERVER, { toolTimeoutMs: 5_000 }));
      await tool(manager, 'legacy__slow').execute({});
      // The SDK settles a response at once but runs notification handlers a
      // microtask later, so a progress update read in the same chunk as the
      // result finds its call already finished and is dropped. Under load that
      // can be the last update or two: what arrives is the first ones, in order.
      expect(progress.length).toBeGreaterThan(0);
      expect(progress).toEqual([1, 2, 3].slice(0, progress.length));
    });

    it('cancels the server-side call when the turn aborts', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER));
      const controller = new AbortController();
      const pending = tool(manager, 'legacy__hang').execute({}, { toolCallId: 'c1', signal: controller.signal });
      setTimeout(() => controller.abort(new Error('turn aborted')), 50);
      await expect(pending).rejects.toThrow();
      // The server saw notifications/cancelled and released its handler.
      expect(textOf(await tool(manager, 'legacy__slow').execute({}))).toContain('cancelled so far: 1');
    });

    it('rejects an in-flight call promptly when the server dies', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER, { toolTimeoutMs: 30_000 }));
      const started = Date.now();
      await expect(tool(manager, 'legacy__crash').execute({})).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(manager.isConnected('legacy')).toBe(false);
    });

    it('accepts messages past the SDK default 10 MB cap', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER));
      const bytes = 12 * 1024 * 1024;
      expect(textOf(await tool(manager, 'legacy__big').execute({ bytes }))).toHaveLength(bytes);
    });

    it('fails a call whose result exceeds a configured maxMessageBytes', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER, { maxMessageBytes: 4_096, toolTimeoutMs: 5_000 }));
      await expect(tool(manager, 'legacy__big').execute({ bytes: 10_000 })).rejects.toThrow();
    });
  });

  describe('v2 SDK server', () => {
    it('serves the legacy handshake to a default client', async () => {
      const manager = createManager();
      await manager.connect('modern', stdio(MODERN_SERVER));
      expect(manager.getConnectionStates()[0]?.protocolEra).toBe('legacy');
      expect(textOf(await tool(manager, 'modern__echo').execute({ text: 'hi' }))).toBe('echo:hi');
    });
  });

  describe('elicitation', () => {
    for (const protocol of ['legacy', 'auto'] as const) {
      it(`hands a form request to the consumer and returns the answer (${protocol === 'auto' ? '2026-07-28 input_required' : '2025 request'})`, async () => {
        const manager = createManager();
        const seen: McpElicitationRequest[] = [];
        manager.setElicitationHandler(async (request) => {
          seen.push(request);
          return { action: 'accept', content: { city: 'Lisbon' } };
        });
        await manager.connect('modern', stdio(MODERN_SERVER, { protocol }));
        expect(manager.getConnectionStates()[0]?.protocolEra).toBe(protocol === 'auto' ? 'modern' : 'legacy');

        expect(textOf(await tool(manager, 'modern__ask_city').execute({}))).toBe('city:Lisbon');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ mode: 'form', serverName: 'modern', message: 'Which city?' });
        expect(seen[0]?.mode === 'form' && seen[0].requestedSchema.properties).toHaveProperty('city');
        expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
      });
    }

    it('passes a decline through to the server', async () => {
      const manager = createManager();
      manager.setElicitationHandler(async () => ({ action: 'decline' }));
      await manager.connect('modern', stdio(MODERN_SERVER));
      expect(textOf(await tool(manager, 'modern__ask_city').execute({}))).toBe('elicitation decline');
    });

    it('cancels when the consumer handler throws', async () => {
      const manager = createManager();
      manager.setElicitationHandler(async () => { throw new Error('UI crashed'); });
      await manager.connect('modern', stdio(MODERN_SERVER));
      expect(textOf(await tool(manager, 'modern__ask_city').execute({}))).toBe('elicitation cancel');
    });

    it('declares no elicitation capability without a handler', async () => {
      const manager = createManager();
      await manager.connect('modern', stdio(MODERN_SERVER));
      // The v2 server refuses to elicit from a client that cannot.
      await expect(tool(manager, 'modern__ask_city').execute({})).rejects.toThrow();
    });

    it('declines when the handler was cleared after connecting', async () => {
      const manager = createManager();
      manager.setElicitationHandler(async () => ({ action: 'accept', content: { city: 'x' } }));
      await manager.connect('modern', stdio(MODERN_SERVER));
      manager.setElicitationHandler(undefined);
      expect(textOf(await tool(manager, 'modern__ask_city').execute({}))).toBe('elicitation decline');
    });
  });

  describe('live tool-list updates', () => {
    async function waitForTool(manager: McpClientManager, name: string, timeoutMs = 5_000): Promise<void> {
      const start = Date.now();
      while (!manager.getTools().some((t) => t.name === name)) {
        if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${name}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    for (const [label, script, protocol] of [
      ['2025 server', LEGACY_SERVER, 'legacy'],
      ['v2 server on 2025', MODERN_SERVER, 'legacy'],
      ['v2 server on 2026-07-28', MODERN_SERVER, 'auto'],
    ] as const) {
      it(`picks up a tool the server adds at runtime (${label})`, async () => {
        const manager = createManager();
        const server = script === LEGACY_SERVER ? 'legacy' : 'modern';
        await manager.connect(server, stdio(script, { protocol, protocolProbeTimeoutMs: 2_000 }));
        let changes = 0;
        manager.addToolsChangedListener(() => { changes += 1; });

        await tool(manager, `${server}__add_tool`).execute({});
        await waitForTool(manager, `${server}__added`);

        expect(changes).toBe(1);
        expect(textOf(await tool(manager, `${server}__added`).execute({}))).toMatch(/added/);
      });
    }

    it('ignores the change when liveToolUpdates is false', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER, { liveToolUpdates: false }));
      await tool(manager, 'legacy__add_tool').execute({});
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(manager.getTools().some((t) => t.name === 'legacy__added')).toBe(false);
    });
  });

  describe('server instructions', () => {
    it('reads guidance from both protocol eras', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER));
      await manager.connect('modern', stdio(MODERN_SERVER, { protocol: 'auto' }));
      expect(manager.getServerInstructions()).toEqual([
        { serverName: 'legacy', instructions: 'Legacy fixture instructions.' },
        { serverName: 'modern', instructions: 'Modern fixture instructions.' },
      ]);
    });

    it('reaches the loop\'s system prompt and leaves it on disconnect', async () => {
      const loop = createLoop();
      try {
        await loop.connectMcpServer('legacy', stdio(LEGACY_SERVER));
        const section = loop.getSystemPromptSections().find((s) => s.name === MCP_INSTRUCTIONS_SECTION);
        expect(section?.content).toContain('<mcp_server_instructions server="legacy">\nLegacy fixture instructions.');
        await loop.disconnectMcpServer('legacy');
        expect(loop.getSystemPromptSections().map((s) => s.name)).not.toContain(MCP_INSTRUCTIONS_SECTION);
      } finally {
        await loop.destroy();
      }
    });
  });

  describe('HTTP authentication', () => {
    const servers: TestHttpServer[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    it('attaches a consumer bearer token to every request', async () => {
      const server = await startHttpMcpServer({ acceptToken: () => 'secret-1' });
      servers.push(server);
      const manager = createManager();
      await manager.connect('svc', { transport: 'http', url: server.url, auth: { type: 'bearer', token: () => 'secret-1' } });
      expect(textOf(await tool(manager, 'svc__echo').execute({ text: 'hi' }))).toBe('echo:hi');
      expect(server.authorizations.length).toBeGreaterThan(0);
      expect(server.authorizations.every((value) => value === 'Bearer secret-1')).toBe(true);
    });

    it('fails with McpAuthorizationRequiredError when the token is rejected and cannot be refreshed', async () => {
      const server = await startHttpMcpServer({ acceptToken: () => 'secret-1' });
      servers.push(server);
      const manager = createManager();
      const error = await manager
        .connect('svc', { transport: 'http', url: server.url, auth: { type: 'bearer', token: () => 'stale' } })
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(McpAuthorizationRequiredError);
      expect((error as McpAuthorizationRequiredError).awaitingCallback).toBe(false);
      expect(manager.isAwaitingAuth('svc')).toBe(false);
    });

    it('refreshes through onUnauthorized and retries', async () => {
      let current = 'stale';
      const server = await startHttpMcpServer({ acceptToken: () => 'fresh' });
      servers.push(server);
      const manager = createManager();
      await manager.connect('svc', {
        transport: 'http',
        url: server.url,
        auth: { type: 'bearer', token: () => current, onUnauthorized: () => { current = 'fresh'; } },
      });
      expect(textOf(await tool(manager, 'svc__echo').execute({ text: 'ok' }))).toBe('echo:ok');
      expect(server.authorizations[0]).toBe('Bearer stale');
    });

    it('never surfaces credentials in connection state', async () => {
      const server = await startHttpMcpServer({ acceptToken: () => 'secret-1' });
      servers.push(server);
      const manager = createManager();
      await manager.connect('svc', { transport: 'http', url: server.url, auth: { type: 'bearer', token: () => 'secret-1' } });
      const [state] = manager.getConnectionStates();
      expect(state?.config).toMatchObject({ authType: 'bearer', hasHeaders: false });
      expect(JSON.stringify(state)).not.toContain('secret-1');
      expect(state?.config).not.toHaveProperty('auth');
    });
  });

  describe('protocol 2026-07-28', () => {
    it('auto negotiates the stateless revision with a server that offers it', async () => {
      const manager = createManager();
      await manager.connect('modern', stdio(MODERN_SERVER, { protocol: 'auto' }));
      expect(manager.getConnectionStates()[0]).toMatchObject({ protocolEra: 'modern', protocolVersion: '2026-07-28' });
      expect(textOf(await tool(manager, 'modern__echo').execute({ text: 'hi' }))).toBe('echo:hi');
    });

    it('auto falls back to the legacy handshake with a 2025-era server', async () => {
      const manager = createManager();
      await manager.connect('legacy', stdio(LEGACY_SERVER, { protocol: 'auto', protocolProbeTimeoutMs: 2_000 }));
      expect(manager.getConnectionStates()[0]?.protocolEra).toBe('legacy');
      expect(textOf(await tool(manager, 'legacy__echo').execute({ text: 'hi' }))).toBe('echo:hi');
    });

    it('a pinned revision connects to a server that offers it', async () => {
      const manager = createManager();
      await manager.connect('modern', stdio(MODERN_SERVER, { protocol: '2026-07-28' }));
      expect(manager.getConnectionStates()[0]?.protocolEra).toBe('modern');
    });

    it('a pinned revision refuses a 2025-era server', async () => {
      const manager = createManager();
      await expect(
        manager.connect('legacy', stdio(LEGACY_SERVER, { protocol: '2026-07-28', protocolProbeTimeoutMs: 2_000 })),
      ).rejects.toThrow('MCP connection failed for "legacy"');
      expect(manager.getConnectionStates()).toHaveLength(0);
    });
  });
});
