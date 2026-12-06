import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import type {
  AnyRecord,
  ContextSnapshot,
  DuplexSnapshot,
  QueuesSnapshot,
  RecordKind,
  ResolutionSnapshot,
  SnapshotDomain,
  SubagentsSnapshot,
} from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

const text = (hub: FakeHub, ref: string | undefined): string => JSON.stringify(hub.blobs.get(ref ?? ''));

async function snapshot<T>(hub: FakeHub, domain: SnapshotDomain, loopPath?: string): Promise<T> {
  const find = () => ofKind(hub, 'state.snapshot').find((r) => r.data.domain === domain && r.scope.loopPath === loopPath);
  await hub.waitFor(() => find() !== undefined);
  return find()!.data.data as T;
}

type OllamaServer = ReturnType<typeof ollamaServer>;

async function loopWith(server: OllamaServer, extra: Record<string, unknown> = {}): Promise<AgentLoop> {
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const loop = await AgentLoop.create({ model, ...bareLoopOptions, ...extra } as never);
  addCleanup(() => loop.destroy());
  return loop;
}

/** Hold the next chat request whose body contains `marker` until released. */
function holdRequest(server: OllamaServer, marker: string): { entered: () => boolean; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered = false;
  const original = server.fetch.getMockImplementation()!;
  server.fetch.mockImplementation(async (url, init) => {
    if (!entered && new URL(String(url)).pathname === '/api/chat' && String(init?.body ?? '').includes(marker)) {
      entered = true;
      await gate;
    }
    return original(url, init);
  });
  addCleanup(() => release());
  return { entered: () => entered, release };
}

describe('loop attach snapshots', () => {
  it('sends the live transcript and the system prompt sections it declares', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('TRANSCRIPT-PROMPT');
    await attachHub(hub);
    const context = await snapshot<ContextSnapshot>(hub, 'context', 'main');

    const transcript = context.messages.map((ref) => JSON.parse(hub.blobs.get(ref)!) as { role: string });
    expect(transcript[0]!.role).toBe('system');
    expect(transcript.some((m) => JSON.stringify(m).includes('TRANSCRIPT-PROMPT'))).toBe(true);
    const sections = context.systemSections.map((s) => s.name);
    expect(sections).toContain('System Rules');
    expect(text(hub, context.systemSections.find((s) => s.name === 'Instructions')?.content)).toContain('You are a test agent.');
    expect(Array.isArray(context.toolNames)).toBe(true);
  });

  it('lists running and ended sub-agents', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('warm up');
    server.replies.push([{ message: { content: 'ENDED-RESULT' }, done: true }]);
    const ended = await loop.spawnBackgroundSubAgent({ instructions: 'ENDED-CHILD' });
    await vi.waitFor(() => expect(loop.getActiveSubAgents()).toHaveLength(0));
    const held = holdRequest(server, 'RUNNING-CHILD');
    const running = await loop.spawnBackgroundSubAgent({ instructions: 'RUNNING-CHILD' });
    await vi.waitFor(() => expect(held.entered()).toBe(true));

    await attachHub(hub);
    const subagents = await snapshot<SubagentsSnapshot>(hub, 'subagents', 'main');
    expect(subagents.active).toEqual([expect.objectContaining({
      taskId: running.taskId, loopPath: `main/${running.taskId}`, background: true, status: 'running',
    })]);
    expect(text(hub, subagents.active[0]!.instructions)).toContain('RUNNING-CHILD');
    expect(subagents.recent).toEqual([expect.objectContaining({
      taskId: ended.taskId, loopPath: `main/${ended.taskId}`, background: true, status: 'completed',
    })]);
    held.release();
  });

  it('lists parked and silent deliveries', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('warm up');
    const held = holdRequest(server, 'BUSY-RUN');
    const run = loop.prompt('BUSY-RUN');
    run.catch(() => {});
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    expect(loop.deliver('PARKED-CONTENT', { causeTag: 'cause-1' }).outcome).toBe('parked');
    loop.deliver('SILENT-CONTENT', { wake: false });

    await attachHub(hub);
    const queues = await snapshot<QueuesSnapshot>(hub, 'queues', 'main');
    expect(queues.parked).toEqual([expect.objectContaining({ causeTag: 'cause-1' })]);
    expect(text(hub, queues.parked[0]!.content)).toContain('PARKED-CONTENT');
    expect(queues.silent.map((ref) => text(hub, ref))).toEqual([expect.stringContaining('SILENT-CONTENT')]);
    expect(queues.piNext).toEqual([]);
    expect(queues.background).toEqual([]);
    expect(queues.deadLetters).toEqual([]);
    held.release();
    await run;
  });
});

describe('agent attach snapshots', () => {
  it('sends the resolution report', async () => {
    const { CortexAgent } = await import('../../../src/cortex-agent.js');
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    // Duplex on a provider Cortex cannot enumerate: the talker falls back to the primary model.
    const agent = await CortexAgent.create({ model, ...bareLoopOptions, mode: 'duplex' });
    addCleanup(() => agent.destroy());
    const expected = agent.getResolutionReport();
    expect(expected.length).toBeGreaterThan(0);
    await attachHub(hub);

    const resolution = await snapshot<ResolutionSnapshot>(hub, 'resolution');
    expect(resolution.notes.map((n) => n.code)).toEqual(expected.map((n) => n.code));
    expect(resolution.notes[0]).toEqual({
      code: expected[0]!.code,
      severity: expected[0]!.severity,
      summary: expected[0]!.summary,
      detail: expected[0]!.detail,
      remedy: expected[0]!.remedy,
      data: expected[0]!.data,
    });
  });

  it('lists permission asks awaiting a decision in the duplex snapshot', async () => {
    const { CortexAgent } = await import('../../../src/cortex-agent.js');
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    let decide!: (allowed: boolean) => void;
    const decision = new Promise<boolean>((resolve) => { decide = resolve; });
    const agent = await CortexAgent.create({
      model, ...bareLoopOptions, mode: 'passthrough',
      tools: [{ name: 'guarded', description: 'Guarded', parameters: z.object({}), execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }],
      resolvePermission: () => decision,
    });
    addCleanup(() => agent.destroy());
    addCleanup(() => decide(false));
    server.replies.push([{ message: { tool_calls: [{ id: 'call-ask', function: { name: 'guarded', arguments: {} } }] }, done: true }]);
    const run = agent.prompt('ask for it');
    run.catch(() => {});
    await vi.waitFor(() => expect(agent.getPendingAsks()).toHaveLength(1));
    const [pending] = agent.getPendingAsks();

    await attachHub(hub);
    const duplex = await snapshot<DuplexSnapshot>(hub, 'duplex');
    expect(duplex.asks).toEqual([{
      askId: pending!.askId, loopPath: 'main', toolName: 'guarded',
      request: expect.any(String), requestedAt: pending!.requestedAt, voiced: false,
    }]);
    expect(JSON.parse(hub.blobs.get(duplex.asks[0]!.request)!)).toEqual({ text: pending!.renderedRequest });
    decide(true);
    await run;
  });
});
