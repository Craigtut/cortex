/**
 * End to end against real Cortex: a CortexAgent (passthrough, a fake Ollama
 * server for the model) streams to a real hub, and the same run recorded to
 * disk imports to the same derived session. This is the "a live session and
 * an imported recording end up identical" promise in store.ts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyAction } from '../../cortex/src/action-classifier/index.js';
import { CortexAgent } from '../../cortex/src/cortex-agent.js';
import type { AnyRecord, HelloMessage } from '../../cortex/src/inspector/index.js';
import { ProviderManager } from '../../cortex/src/provider-manager.js';
import { inspectorProbe } from '../../cortex/src/inspector/probe.js';
import { ollamaServer } from '../../cortex/tests/helpers/ollama.js';
import { bareLoopOptions } from '../../cortex/tests/helpers/inspector-session.js';
import { startHub, type Hub } from '../src/hub.js';
import { Store } from '../src/store/store.js';
import { Sessions } from '../src/model/sessions.js';
import { importRecording } from '../src/recording/import.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  inspectorProbe.resetForTesting();
});

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** A hub, a probe pointed at it (optionally recording), and an attached CortexAgent. */
async function attachedAgent(env: Record<string, string> = {}): Promise<{ hub: Hub; agent: CortexAgent; sessionId: string; server: ReturnType<typeof ollamaServer> }> {
  const hub = await startHub({ home: mkdtempSync(join(tmpdir(), 'cortex-inspector-e2e-')), port: 0, storePath: ':memory:' });
  cleanup.push(() => hub.close());
  inspectorProbe.resetForTesting({ paths: hub.paths, env, appName: 'e2e', connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
  const server = ollamaServer();
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const agent = await CortexAgent.create({ model, ...bareLoopOptions, mode: 'passthrough', inspector: { label: 'e2e agent' } });
  cleanup.push(() => agent.destroy());
  await waitFor(() => hub.connections().some((c) => c.ready));
  const connection = hub.connections().find((c) => c.ready)!;
  expect(await connection.attach()).toBe(true);
  await waitFor(() => inspectorProbe.isAttached);
  return { hub, agent, sessionId: connection.sessionId!, server };
}

describe('inspector end to end', () => {
  it('folds a real CortexAgent session into calls, exchanges, cost and the agent label', async () => {
    const { hub, agent, sessionId } = await attachedAgent();
    await agent.prompt('first question');
    await agent.prompt('second question');
    await waitFor(() => (hub.sessions.get(sessionId)?.queries.calls() ?? []).filter((c) => c.purpose === 'turn' && !c.inFlight).length === 2);

    const { queries } = hub.sessions.get(sessionId)!;
    const summary = hub.sessions.summary(sessionId)!;
    expect(summary.agents.map((a) => a.label)).toEqual(['e2e agent']);
    expect(summary.loops.map((l) => l.loopPath)).toEqual(['main']);
    const turns = queries.calls().filter((c) => c.purpose === 'turn');
    expect(turns.map((c) => c.usage?.input)).toEqual([100, 100]);
    // Each prompt is its own exchange in passthrough (no session log), carrying its call.
    const exchanges = queries.exchanges();
    expect(exchanges).toHaveLength(2);
    expect(exchanges.every((x) => x.stats.calls === 1)).toBe(true);
    // The second call's cache analysis compares against the first of its stream.
    expect(queries.call(turns[1]!.callId)!.cache.previousCallId).toBe(turns[0]!.callId);
    // The usage snapshot at attach gives a lifetime total.
    expect(queries.cost().lifetime).not.toBeNull();
  }, 30_000);

  it('imports a recording of a run to the same calls, exchanges and tools as the live session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-inspector-rec-'));
    const { hub, agent, sessionId, server } = await attachedAgent({ CORTEX_INSPECT: 'record', CORTEX_INSPECT_DIR: dir });
    await agent.prompt('recorded question');
    await agent.prompt('another one');
    for (const content of ['BLOCK: Recheck the requested file', 'VERDICT: ALLOW']) {
      server.replies.push([{ message: { content }, done: true, prompt_eval_count: 100, eval_count: 1 }]);
    }
    await expect(classifyAction({
      intent: ['Read README.md'], recentActions: [], priorRefusals: [], action: { tool: 'Read', input: { path: 'README.md' } },
    }, (context, options) => agent.utilityComplete(context, options))).resolves.toEqual({ verdict: 'allow', passes: 2 });
    const live = hub.sessions.get(sessionId)!.queries;
    await waitFor(() => live.calls().filter((c) => !c.inFlight).length === 4);
    const turns = live.calls().filter((c) => c.purpose === 'turn');
    expect(turns).toHaveLength(2);
    const checks = live.calls().filter((c) => c.purpose === 'action_classifier');
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check).toMatchObject({ agentId: turns[0]!.agentId, loopPath: 'main', usage: { input: 100, output: 1 } });
    }
    expect(live.cost().byPurpose).toContainEqual({ purpose: 'action_classifier', calls: 2, costUsd: 0 });
    // Closing the probe flushes the recording.
    inspectorProbe.resetForTesting();

    const [recording] = readdirSync(dir);
    expect(recording).toBeDefined();
    const store = new Store(':memory:');
    const sessions = new Sessions(store);
    const imported = importRecording(join(dir, recording!), store, sessions);
    const replay = sessions.get(imported.sessionId)!.queries;

    const shape = (q: typeof live) => ({
      calls: q.calls().map((c) => ({ callId: c.callId, purpose: c.purpose, loopPath: c.loopPath, usage: c.usage, verdict: c.verdict, parts: c.parts, exchangeId: c.exchangeId })),
      exchanges: q.exchanges().map((x) => ({ id: x.id, calls: x.stats.calls, userText: x.userText, replyText: x.replyText })),
      tools: q.tools().map((t) => t.toolCallId),
      cost: q.cost(),
    });
    expect(shape(replay)).toEqual(shape(live));
  }, 30_000);

  it('preserves the historical Bash classifier purpose when importing an old recording', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-inspector-legacy-'));
    const hello: HelloMessage = {
      t: 'hello', pid: 1, startedAt: 100, appName: 'legacy', cortexVersion: 'old', platform: 'test', nodeVersion: 'test',
      agents: [], loops: [], recording: true,
    };
    const base = { v: 1, ts: 100, hr: 0, scope: { agentId: null } };
    const records: AnyRecord[] = [
      { ...base, seq: 1, kind: 'llm.request', data: { callId: 'c1', purpose: 'bash_classifier', provider: 'p', api: 'a', modelId: 'm', system: 's', messages: [], tools: [], parentToolCallId: 'toolu_1' } },
      { ...base, seq: 2, kind: 'llm.response', data: { callId: 'c1', message: 'r', stopReason: 'stop', usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.002 }, durationMs: 5 } },
    ];
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(hello));
    writeFileSync(join(dir, 'records.jsonl'), records.map((record) => JSON.stringify(record)).join('\n'));

    const store = new Store(':memory:');
    const sessions = new Sessions(store);
    const { sessionId } = importRecording(dir, store, sessions);
    const replay = sessions.get(sessionId)!.queries;
    expect(replay.calls()).toMatchObject([{ callId: 'c1', purpose: 'bash_classifier', parentToolCallId: 'toolu_1' }]);
    expect(replay.cost().byPurpose).toEqual([{ purpose: 'bash_classifier', calls: 1, costUsd: 0.002 }]);
  });
});
