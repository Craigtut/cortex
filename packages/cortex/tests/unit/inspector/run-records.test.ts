import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

type OllamaServer = ReturnType<typeof ollamaServer>;

async function loopWith(server: OllamaServer, extra: Record<string, unknown> = {}): Promise<AgentLoop> {
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const loop = await AgentLoop.create({ model, ...bareLoopOptions, ...extra } as never);
  addCleanup(() => loop.destroy());
  return loop;
}

const serverError = (): Response => Response.json({ error: 'internal server error' }, { status: 500 });
const FAST_RETRY = { retryPolicy: { backoffMs: [1, 1], backoffJitterRatio: 0, maxAttempts: 2 } };

describe('retry records', () => {
  it('records a scheduled retry and its success', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, FAST_RETRY);
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(serverError());
    await loop.prompt('flaky');
    await hub.waitFor(() => ofKind(hub, 'retry.succeeded').length > 0);

    expect(ofKind(hub, 'retry.scheduled').map((r) => r.data)).toEqual([{ attempt: 1, delayMs: expect.any(Number), category: 'server_error' }]);
    expect(ofKind(hub, 'retry.succeeded').map((r) => r.data)).toEqual([{ attempt: 1 }]);
    expect(ofKind(hub, 'retry.exhausted')).toEqual([]);
    expect(ofKind(hub, 'retry.scheduled')[0]!.scope.loopPath).toBe('main');
  });

  it('records retries given up on', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, FAST_RETRY);
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(serverError(), serverError(), serverError());
    await expect(loop.prompt('broken')).rejects.toThrow();
    await hub.waitFor(() => ofKind(hub, 'retry.exhausted').length > 0);

    expect(ofKind(hub, 'retry.scheduled').map((r) => r.data.attempt)).toEqual([1, 2]);
    expect(ofKind(hub, 'retry.exhausted').map((r) => r.data)).toEqual([{ attempts: 2, category: 'server_error' }]);
    expect(ofKind(hub, 'retry.succeeded')).toEqual([]);
  });
});

describe('overflow records', () => {
  it('records the messages a provider overflow dropped', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer({ context: 4096 });
    // Memory never activates on its own here: only the overflow shrinks history.
    const loop = await loopWith(server, { retryPolicy: { enabled: false }, compaction: { observational: { activationThreshold: 0.99 } } });
    for (let i = 0; i < 4; i++) await loop.prompt(`filler ${i} ${'lorem ipsum '.repeat(250)}`);
    await attachHub(hub);
    server.replies.push(Response.json({ error: 'prompt is too long' }, { status: 400 }));
    await expect(loop.prompt('one more')).rejects.toThrow(/prompt is too long/);
    await hub.waitFor(() => ofKind(hub, 'compaction.overflow_drop').length > 0);

    const [drop] = ofKind(hub, 'compaction.overflow_drop');
    expect(drop!.data.droppedMessages).toBeGreaterThan(0);
    expect(drop!.scope.loopPath).toBe('main');
  });
});

describe('duplex delivery records', () => {
  it('records how a reasoner result was delivered to the talker', async () => {
    const { CortexAgent } = await import('../../../src/cortex-agent.js');
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const agent = await CortexAgent.create({ model, ...bareLoopOptions, mode: 'duplex' });
    addCleanup(() => agent.destroy());
    await agent.prompt('warm up');
    await attachHub(hub);

    // The talker hands the work off; the reasoner answers; the answer is delivered back.
    server.replies.push([{ message: { tool_calls: [{ id: 'call-spawn', function: { name: 'spawn_task', arguments: { instructions: 'Find the answer.' } } }] }, done: true }]);
    server.replies.push([{ message: { content: 'REASONER-RESULT' }, done: true }]);
    await agent.prompt('please work on it');
    await hub.waitFor(() => ofKind(hub, 'duplex.delivery_decision').length > 0, 8_000);

    const [decision] = ofKind(hub, 'duplex.delivery_decision');
    expect(decision!.data).toMatchObject({ decision: 'delivered', via: expect.stringMatching(/^(interrupt|idle|degraded)$/) });
    expect(decision!.data.decision === 'delivered' && decision!.data.heldMs).toBeGreaterThanOrEqual(0);
    expect(decision!.scope.loopPath).toBe(ofKind(hub, 'loop.created').find((r) => r.data.role === 'talker')!.data.loopPath);
  }, 15_000);
});

describe('context usage records', () => {
  it('publishes the loop\'s context usage as the provider measures it', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push([{ message: { content: 'Done' }, done: true, prompt_eval_count: 2_400, eval_count: 1 }]);
    await loop.prompt('how full is it?');
    await hub.waitFor(() => ofKind(hub, 'context.usage').some((r) => r.data.measured?.tokens === 2_400));

    const last = ofKind(hub, 'context.usage').at(-1)!;
    expect(last.scope.loopPath).toBe('main');
    expect(last.data).toMatchObject({ measured: { tokens: 2_400 }, window: loop.effectiveContextWindow });
    expect(last.data.parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(last.data.tokens);
  });
});
