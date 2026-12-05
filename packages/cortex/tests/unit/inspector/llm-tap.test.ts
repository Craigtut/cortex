import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop } from '../../../src/agent-loop.js';
import { CortexAgent } from '../../../src/cortex-agent.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { TOOL_NAMES } from '../../../src/tools/index.js';
import { inspectorProbe } from '../../../src/inspector/probe.js';
import { inspectorPaths, writeInspectorConfig, writeInspectorKey } from '../../../src/inspector/key-file.js';
import type { AnyRecord } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import { startFakeHub, type FakeHub } from '../../helpers/inspector-hub.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  inspectorProbe.resetForTesting();
});

async function attachedHub(): Promise<FakeHub> {
  const paths = inspectorPaths(mkdtempSync(join(tmpdir(), 'cortex-inspector-')));
  const hub = await startFakeHub(writeInspectorKey(paths));
  writeInspectorConfig(paths, { port: hub.port });
  cleanup.push(() => hub.close());
  inspectorProbe.resetForTesting({ paths, env: {}, appName: 'tap-test', connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
  return hub;
}

async function attach(hub: FakeHub): Promise<void> {
  await hub.waitFor(() => hub.hello() !== undefined);
  hub.command('enable');
  await hub.waitFor(() => inspectorProbe.isAttached);
}

const loopOptions = {
  workingDirectory: process.cwd(),
  initialBasePrompt: 'You are a test agent.',
  disableTools: Object.values(TOOL_NAMES),
  enableSubAgentTool: false,
  enableLoadSkillTool: false,
};

function byCall(records: AnyRecord[], callId: string): AnyRecord[] {
  return records.filter((r) => (r.data as { callId?: string }).callId === callId);
}

describe('LLM tap', () => {
  it('records an agentic turn with scope, the sent payload, and usage', async () => {
    const hub = await attachedHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const loop = await AgentLoop.create({ model, ...loopOptions });
    cleanup.push(() => loop.destroy());

    // A standalone loop registers on its first call; prompt once to connect, then attach.
    await loop.prompt('warm up');
    await attach(hub);
    await loop.prompt('Hello there');

    await hub.waitFor(() => hub.records().some((r) => r.kind === 'llm.response'));
    const requests = hub.records().filter((r) => r.kind === 'llm.request');
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.scope).toMatchObject({ agentId: 'a1', loopPath: 'main' });
    expect(request.scope.runId).toBeDefined();
    const data = request.data as { callId: string; purpose: string; provider: string; modelId: string; messages: string[] };
    expect(data).toMatchObject({ purpose: 'turn', provider: 'ollama' });
    // Every referenced message blob arrived, and the last is the prompt just sent.
    for (const ref of data.messages) expect(hub.blobs.has(ref)).toBe(true);
    expect(hub.blobs.get(data.messages.at(-1)!)).toContain('Hello there');

    const call = byCall(hub.records(), data.callId);
    const payload = call.find((r) => r.kind === 'llm.payload')!;
    const sent = JSON.parse(hub.blobs.get((payload.data as { payload: string }).payload)!);
    const chat = server.requests.filter((r) => r.path === '/api/chat').at(-1)!.body;
    expect(sent.messages).toEqual(chat['messages']);
    const response = call.find((r) => r.kind === 'llm.response')!;
    expect(response.data).toMatchObject({ stopReason: 'stop', usage: { input: 100, output: 1 } });
  });

  it('attributes direct and utility completions by purpose', async () => {
    const hub = await attachedHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const loop = await AgentLoop.create({ model, ...loopOptions });
    cleanup.push(() => loop.destroy());
    await loop.directComplete({ systemPrompt: 's', prompt: 'warm' });
    await attach(hub);

    await loop.directComplete({ systemPrompt: 's', prompt: 'one' });
    await loop.utilityComplete({ systemPrompt: 's', prompt: 'two' }, { usageCategory: 'reflector' });
    await hub.waitFor(() => hub.records().filter((r) => r.kind === 'llm.response').length === 2);
    const purposes = hub.records().filter((r) => r.kind === 'llm.request').map((r) => (r.data as { purpose: string }).purpose);
    expect(purposes).toEqual(['direct', 'reflector']);
  });

  it('records nothing and wraps nothing while detached', async () => {
    const hub = await attachedHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const loop = await AgentLoop.create({ model, ...loopOptions });
    cleanup.push(() => loop.destroy());
    await loop.prompt('one');
    await hub.waitFor(() => hub.hello() !== undefined);
    await loop.prompt('two');
    expect(inspectorProbe.active).toBe(false);
    expect(hub.records()).toHaveLength(0);

    // Positive precondition: the same loop records once attached.
    await attach(hub);
    await loop.prompt('three');
    await hub.waitFor(() => hub.records().some((r) => r.kind === 'llm.request'));
  });

  it('registers a CortexAgent with its label and adopts its loop under the agent', async () => {
    const hub = await attachedHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const agent = await CortexAgent.create({ model, ...loopOptions, mode: 'passthrough', inspector: { label: 'Facade' } });
    cleanup.push(() => agent.destroy());
    const states: string[] = [];
    agent.onInspectorStateChange((s) => states.push(s));

    await hub.waitFor(() => hub.hello()?.loops.length === 1);
    expect(hub.hello()).toMatchObject({
      agents: [{ agentId: 'a1', label: 'Facade', mode: 'passthrough' }],
      loops: [{ agentId: 'a1', loopPath: 'main', role: 'main', provider: 'ollama' }],
    });
    await attach(hub);
    await agent.prompt('Hello');
    await hub.waitFor(() => hub.records().some((r) => r.kind === 'llm.response'));
    expect(hub.records().find((r) => r.kind === 'llm.request')!.scope).toMatchObject({ agentId: 'a1', loopPath: 'main' });
    expect(states).toEqual(['attached']);
  });

  it('inspector.enabled false turns the probe off for the process', async () => {
    const hub = await attachedHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const agent = await CortexAgent.create({ model, ...loopOptions, mode: 'passthrough', inspector: { enabled: false } });
    cleanup.push(() => agent.destroy());
    await new Promise((r) => setTimeout(r, 100));
    expect(hub.upgrades).toBe(0);
    expect(inspectorProbe.disabled).toBe(true);
  });
});
