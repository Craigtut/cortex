import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as dns } from 'node:dns';
import { z } from 'zod';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { TOOL_NAMES } from '../../../src/tools/index.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();
afterEach(() => vi.restoreAllMocks());

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

const toolCall = (id: string, name: string, args: Record<string, unknown>) =>
  [{ message: { tool_calls: [{ id, function: { name, arguments: args } }] }, done: true }];

const reply = (content: string) => [{ message: { content }, done: true }];

/** A loop with only `tools` of the built-ins enabled. */
async function loopWith(server: ReturnType<typeof ollamaServer>, tools: string[], extra: Record<string, unknown> = {}): Promise<AgentLoop> {
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const loop = await AgentLoop.create({
    model, ...bareLoopOptions,
    disableTools: Object.values(TOOL_NAMES).filter((name) => !tools.includes(name)),
    ...extra,
  } as never);
  addCleanup(() => loop.destroy());
  return loop;
}

describe('tool records', () => {
  it('attributes the Bash classifier call to the tool call it classifies', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, [TOOL_NAMES.Bash], { isAutoApprove: () => true });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-classify', 'Bash', { command: 'echo CLASSIFIED', description: 'echo' }));
    server.replies.push(reply('{"decision":"allow","reason":"harmless"}'));
    await loop.prompt('run it');
    await hub.waitFor(() => ofKind(hub, 'tool.call_end').length > 0);

    const classifier = ofKind(hub, 'llm.request').find((r) => r.data.purpose === 'bash_classifier');
    expect(classifier).toBeDefined();
    expect(classifier!.data.parentToolCallId).toBe('call-classify');
    expect(ofKind(hub, 'safety.bash')[0]!.data).toMatchObject({ toolCallId: 'call-classify', decision: 'allow' });
  });

  it('attributes the WebFetch summary call to the tool call it summarizes', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    vi.spyOn(dns, 'lookup').mockResolvedValue({ address: '93.184.216.34', family: 4 } as never);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      '<html><body><p>PAGE-CONTENT that is long enough to summarize.</p></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    ));
    const loop = await loopWith(server, [TOOL_NAMES.WebFetch]);
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-fetch', 'WebFetch', { url: 'https://example.com/page', prompt: 'what is it?' }));
    server.replies.push(reply('SUMMARY'));
    await loop.prompt('fetch it');
    await hub.waitFor(() => ofKind(hub, 'tool.call_end').length > 0);

    const summary = ofKind(hub, 'llm.request').find((r) => r.data.purpose === 'webfetch');
    expect(summary).toBeDefined();
    expect(summary!.data.parentToolCallId).toBe('call-fetch');
  });

  it('records a result the persistence layer cut down, with its sizes', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const big = 'X'.repeat(20_000);
    const loop = await loopWith(server, [], {
      tools: [{ name: 'big', description: 'Big output', parameters: z.object({}), execute: async () => ({ content: [{ type: 'text', text: big }] }) }],
      toolResultThresholds: { big: 100 },
    });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-big', 'big', {}));
    await loop.prompt('make it big');
    await hub.waitFor(() => ofKind(hub, 'tool.call_end').length > 0);

    const persisted = ofKind(hub, 'tool.persisted');
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.data).toMatchObject({ toolCallId: 'call-big', toolName: 'big', mode: 'bookended', originalSize: big.length });
    expect(persisted[0]!.data.keptSize).toBeLessThan(big.length);
    expect(persisted[0]!.scope.loopPath).toBe('main');
  });

  it('records the deferred tools a ToolSearch loaded', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, [], {
      tools: [{ name: 'hidden_tool', description: 'Hidden', parameters: z.object({}), shouldDefer: true, execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }],
      deferredTools: { enabled: true },
    });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-search', 'ToolSearch', { query: 'select:hidden_tool' }));
    await loop.prompt('find it');
    await hub.waitFor(() => ofKind(hub, 'tool.deferred_loaded').length > 0);

    expect(ofKind(hub, 'tool.deferred_loaded')[0]!.data).toEqual({ toolNames: ['hidden_tool'] });
    expect(ofKind(hub, 'tool.deferred_loaded')[0]!.scope.loopPath).toBe('main');
  });

  it('records a sandbox denial against the Bash call that hit it', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const denial = { dimension: 'filesystem-write', detail: 'file-write-create /etc/blocked', escalatable: true } as const;
    const sandbox = {
      initialize: async () => ({ filesystem: 'enforced', network: 'enforced', backend: 'seatbelt', degradations: [] }),
      wrapSpawn: async (spec: { shell: string; shellArgs: string[]; command: string; env: NodeJS.ProcessEnv }) =>
        ({ file: spec.shell, args: [...spec.shellArgs, spec.command], env: spec.env }),
      classifyFailure: () => denial,
      dispose: async () => {},
    };
    const loop = await loopWith(server, [TOOL_NAMES.Bash], { sandbox, isAutoApprove: () => true });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-denied', 'Bash', { command: 'exit 3', description: 'fail' }));
    server.replies.push(reply('{"decision":"allow","reason":"harmless"}'));
    await loop.prompt('run it');
    await hub.waitFor(() => ofKind(hub, 'tool.call_end').length > 0);

    expect(ofKind(hub, 'safety.sandbox').map((r) => r.data)).toEqual([
      { toolCallId: 'call-denied', kind: 'filesystem-write', detail: 'file-write-create /etc/blocked', escalatable: true },
    ]);
  });
});
