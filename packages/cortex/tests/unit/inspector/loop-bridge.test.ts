import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import { inspectorProbe } from '../../../src/inspector/probe.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const OBSERVER_OUTPUT =
  '<observations>\n* BRIDGE-OBSERVATION\n</observations>\n\n' +
  '<current-task>\nt\n</current-task>\n\n<suggested-response>\nr\n</suggested-response>';

async function loopWith(server: ReturnType<typeof ollamaServer>, extra: Record<string, unknown> = {}): Promise<AgentLoop> {
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const loop = await AgentLoop.create({ model, ...bareLoopOptions, ...extra } as never);
  addCleanup(() => loop.destroy());
  return loop;
}

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

const text = (hub: FakeHub, ref: string | undefined): string => JSON.stringify(hub.blobs.get(ref ?? ''));

describe('loop inspector bridge', () => {
  it('records a run with its turns and tool calls, scoped to the loop and run', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const execute = vi.fn(async () => ({ content: [{ type: 'text', text: 'PROBE-RESULT' }] }));
    const loop = await loopWith(server, {
      tools: [{ name: 'probe', description: 'Probe', parameters: z.object({
        target: z.string(),
      }), execute }],
    });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push([{ message: { tool_calls: [{ id: 'call-1', function: { name: 'probe', arguments: { target: 'PROBE-ARG' } } }] }, done: true }]);
    await loop.prompt('use the probe');
    await hub.waitFor(() => ofKind(hub, 'loop.run_end').length > 0);

    const [start] = ofKind(hub, 'loop.run_start');
    const [end] = ofKind(hub, 'loop.run_end');
    expect(start!.scope).toMatchObject({ loopPath: 'main', runId: start!.data.runId });
    expect(end!.data).toMatchObject({ runId: start!.data.runId, outcome: 'ok' });
    expect(ofKind(hub, 'loop.turn_start').map((r) => r.data.turnIndex)).toEqual([0, 1]);

    const [toolStart] = ofKind(hub, 'tool.call_start');
    const [toolEnd] = ofKind(hub, 'tool.call_end');
    expect(toolStart!.data).toMatchObject({ toolCallId: 'call-1', toolName: 'probe' });
    expect(text(hub, toolStart!.data.args)).toContain('PROBE-ARG');
    expect(toolEnd!.data).toMatchObject({ toolCallId: 'call-1', isError: false });
    expect(text(hub, toolEnd!.data.result)).toContain('PROBE-RESULT');
    expect(toolEnd!.scope.runId).toBe(start!.data.runId);

    // Each turn and tool call links to the request that produced it.
    const requests = ofKind(hub, 'llm.request').filter((r) => r.data.purpose === 'turn');
    expect(requests).toHaveLength(2);
    expect(ofKind(hub, 'loop.turn_end').map((r) => r.data.callId)).toEqual(requests.map((r) => r.data.callId));
    expect(toolStart!.data.callId).toBe(requests[0]!.data.callId);
  });

  it('links no turn to an earlier request when its own request went out before attach', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('warm up');
    await attachHub(hub);
    // A recorded turn first, so a stale id would exist to inherit.
    await loop.prompt('recorded turn');
    await hub.waitFor(() => ofKind(hub, 'loop.turn_end').length === 1);
    expect(ofKind(hub, 'loop.turn_end')[0]!.data.callId).toBeDefined();

    // Detach while the next request is in flight, then reattach before its turn ends.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    const original = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (url, init) => {
      if (!entered && new URL(String(url)).pathname === '/api/chat') {
        entered = true;
        await gate;
      }
      return original(url, init);
    });
    hub.command('disable');
    await hub.waitFor(() => !inspectorProbe.isAttached);
    const run = loop.prompt('unrecorded request');
    await vi.waitFor(() => expect(entered).toBe(true));
    hub.command('enable');
    await hub.waitFor(() => inspectorProbe.isAttached);
    release();
    await run;
    await hub.waitFor(() => ofKind(hub, 'loop.turn_end').length === 2);
    expect(ofKind(hub, 'loop.turn_end')[1]!.data.callId).toBeUndefined();
  });

  it('records a failed run with its classified error', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, { retryPolicy: { maxAttempts: 1 } });
    // A standalone loop registers on its first model call.
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(new Response('bad request body', { status: 400 }));
    await expect(loop.prompt('fail please')).rejects.toThrow();
    await hub.waitFor(() => ofKind(hub, 'loop.run_end').length > 0 && ofKind(hub, 'error.classified').length > 0);
    expect(ofKind(hub, 'loop.run_end')[0]!.data.outcome).toBe('error');
    expect(ofKind(hub, 'error.classified')[0]!.data.message).toContain('bad request');
  });

  it('records the memory lifecycle of an explicit observation: call, swap, and resulting state', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('some work to remember');
    await attachHub(hub);
    server.replies.push([{ message: { content: OBSERVER_OUTPUT }, done: true }]);
    await loop.observeNow();
    const afterSwap = (): boolean => {
      const swap = ofKind(hub, 'memory.swap')[0];
      return swap !== undefined && ofKind(hub, 'memory.state').some((r) => r.seq > swap.seq);
    };
    await hub.waitFor(afterSwap);

    const [observerStart] = ofKind(hub, 'memory.observer_start');
    const [observerEnd] = ofKind(hub, 'memory.observer_end');
    expect(observerStart!.data).toMatchObject({ trigger: 'observe-now' });
    expect(observerEnd!.data).toMatchObject({ runId: observerStart!.data.runId, outcome: 'ok' });
    expect(text(hub, observerEnd!.data.observations)).toContain('BRIDGE-OBSERVATION');

    // The observer's own model call is recorded with its purpose, and its run links to it.
    const observerCall = ofKind(hub, 'llm.request').find((r) => r.data.purpose === 'observer')!;
    expect(observerCall).toBeDefined();
    expect(observerEnd!.data.callId).toBe(observerCall.data.callId);
    expect(observerStart!.data.inputTokens).toBeGreaterThan(0);

    expect(ofKind(hub, 'memory.swap')[0]!.data).toMatchObject({ trigger: 'observe-now' });
    // The observed chunk moved into the log, just ahead of the swap that reports it.
    const [activation] = ofKind(hub, 'memory.activation');
    expect(activation!.data).toMatchObject({ chunksActivated: 1, sync: true });
    const [from, to] = activation!.data.rangeObserved!;
    expect(to).toBeGreaterThan(from);
    expect(activation!.seq).toBeLessThan(ofKind(hub, 'memory.swap')[0]!.seq);
    const state = ofKind(hub, 'memory.state').at(-1)!;
    expect(state.scope.loopPath).toBe('main');
    expect(text(hub, state.data.observations)).toContain('BRIDGE-OBSERVATION');
    expect(state.data.thresholds.activation).toBeGreaterThan(0);
    // The interval the last turn end computed for background observation.
    expect(state.data.thresholds.bufferInterval).toBeGreaterThan(0);
    expect(state.data.generation).toBeGreaterThanOrEqual(0);
  });

  it('records a reflection with its call, the log it condensed, and the sizes before and after', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    // A near-zero tail and reflection threshold: compactNow swaps, then reflects at once.
    const loop = await loopWith(server, {
      compaction: { observational: { tailRatio: 0.0001, reflectionThreshold: 0.0001, maxAttempts: 1 } },
    });
    await loop.prompt('first piece of work');
    await loop.prompt('second piece of work');
    await attachHub(hub);
    server.replies.push([{ message: { content: OBSERVER_OUTPUT }, done: true }]);
    server.replies.push([{ message: { content: '<observations>\n* R\n</observations>' }, done: true }]);
    const result = await loop.compactNow();
    expect(result).toMatchObject({ status: 'compacted', reflection: { status: 'reflected' } });
    await hub.waitFor(() => ofKind(hub, 'memory.reflector_end').length > 0);
    expect(ofKind(hub, 'memory.activation').map((r) => r.data)).toEqual([
      expect.objectContaining({ chunksActivated: 1, sync: true }),
    ]);

    const [start] = ofKind(hub, 'memory.reflector_start');
    const [end] = ofKind(hub, 'memory.reflector_end');
    const reflectorCall = ofKind(hub, 'llm.request').find((r) => r.data.purpose === 'reflector')!;
    expect(reflectorCall).toBeDefined();
    expect(end!.data).toMatchObject({ runId: start!.data.runId, outcome: 'ok', callId: reflectorCall.data.callId });
    expect(text(hub, end!.data.previous)).toContain('BRIDGE-OBSERVATION');
    expect(text(hub, end!.data.next)).toContain('* R');
    expect(end!.data.tokensBefore).toBe(start!.data.inputTokens);
    expect(end!.data.tokensAfter).toBeGreaterThan(0);
    expect(end!.data.tokensAfter).toBeLessThan(end!.data.tokensBefore!);
  });

  it('sends the loop context and memory as attach snapshots', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, { slots: ['notes'] });
    loop.getContextManager().setSlot('notes', 'SNAPSHOT-SLOT');
    loop.getContextManager().setEphemeral('SNAPSHOT-EPHEMERAL');
    await loop.prompt('register me');
    await attachHub(hub);
    await hub.waitFor(() => ofKind(hub, 'state.snapshot').some((r) => r.data.domain === 'context'));

    const snapshots = ofKind(hub, 'state.snapshot').filter((r) => r.scope.loopPath === 'main');
    const context = snapshots.find((r) => r.data.domain === 'context')!;
    const data = context.data.data as { slots: Array<{ name: string; content: string }>; ephemeral: string };
    expect(data.slots.find((s) => s.name === 'notes')).toBeDefined();
    expect(text(hub, data.slots.find((s) => s.name === 'notes')!.content)).toContain('SNAPSHOT-SLOT');
    expect(text(hub, data.ephemeral)).toContain('SNAPSHOT-EPHEMERAL');
    expect(snapshots.some((r) => r.data.domain === 'memory')).toBe(true);
    const budget = snapshots.find((r) => r.data.domain === 'budget')!.data.data as { turns: number; breached: boolean };
    expect(budget).toMatchObject({ breached: false });
    expect(budget.turns).toBeGreaterThan(0);
    expect(snapshots.find((r) => r.data.domain === 'mcp')!.data.data).toEqual({ servers: [] });
    expect(snapshots.some((r) => r.data.domain === 'skills')).toBe(true);
    // Usage made before the hub attached reaches it only through this snapshot.
    const usage = snapshots.find((r) => r.data.domain === 'usage')!.data.data as { turns: number; tokens: { input: number }; byCategory: object };
    expect(usage.turns).toBe(loop.getSessionUsage().totalTurns);
    expect(usage.turns).toBeGreaterThan(0);
    expect(usage.tokens.input).toBe(loop.getSessionUsage().tokens.input);
    expect(usage.byCategory).toEqual({});
  });

  it('records a sub-agent from spawn to completion, with the child under its own loop path', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server);
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push([{ message: { content: 'CHILD-RESULT' }, done: true }]);
    const { taskId } = await loop.spawnBackgroundSubAgent({ instructions: 'CHILD-INSTRUCTIONS' });
    await hub.waitFor(() => ofKind(hub, 'subagent.completed').length > 0);

    const spawned = ofKind(hub, 'subagent.spawned')[0]!;
    expect(spawned.data).toMatchObject({ taskId, loopPath: `main/${taskId}`, background: true });
    expect(spawned.scope.loopPath).toBe('main');
    expect(text(hub, spawned.data.instructions)).toContain('CHILD-INSTRUCTIONS');
    const completed = ofKind(hub, 'subagent.completed')[0]!;
    expect(text(hub, completed.data.result)).toContain('CHILD-RESULT');
    // The child's own call is attributed to its loop.
    expect(ofKind(hub, 'llm.request').some((r) => r.scope.loopPath === `main/${taskId}`)).toBe(true);
    expect(ofKind(hub, 'loop.created').some((r) => r.data.loopPath === `main/${taskId}` && r.data.role === 'subagent')).toBe(true);
  });
});

describe('facade inspector', () => {
  it('forwards the session log, captures log lines, and snapshots the log on attach', async () => {
    const { CortexAgent } = await import('../../../src/cortex-agent.js');
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const agent = await CortexAgent.create({ model, ...bareLoopOptions, mode: 'passthrough' });
    addCleanup(() => agent.destroy());
    server.replies.push([{ message: { content: 'FIRST-REPLY' }, done: true }]);
    await agent.prompt('FIRST-UTTERANCE');
    await attachHub(hub);

    // The log from before attach arrives as the duplex snapshot.
    await hub.waitFor(() => ofKind(hub, 'state.snapshot').some((r) => r.data.domain === 'duplex'));
    const snapshot = ofKind(hub, 'state.snapshot').find((r) => r.data.domain === 'duplex')!;
    expect(text(hub, (snapshot.data.data as { log: string }).log)).toContain('FIRST-UTTERANCE');

    await agent.prompt('SECOND-UTTERANCE');
    await hub.waitFor(() => ofKind(hub, 'duplex.log_entry').some((r) => r.data.content?.includes('SECOND-UTTERANCE')));
    const entries = ofKind(hub, 'duplex.log_entry');
    expect(entries.some((r) => r.data.content?.includes('FIRST-UTTERANCE'))).toBe(false);
    expect(entries.map((r) => r.data.type)).toContain('utterance');

    // Loop log lines are captured with the loop's scope, though the consumer set no logger.
    await hub.waitFor(() => ofKind(hub, 'log.line').some((r) => r.scope.loopPath === 'main'));
    const line = ofKind(hub, 'log.line').find((r) => r.scope.loopPath === 'main')!;
    expect(line.scope.agentId).toBe(snapshot.scope.agentId);
    expect(line.data.message).not.toMatch(/^\[/);
  });
});
