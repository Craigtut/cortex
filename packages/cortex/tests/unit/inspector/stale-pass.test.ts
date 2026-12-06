import { describe, expect, it, vi } from 'vitest';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { ollamaServer } from '../../helpers/ollama.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const OBSERVER_OUTPUT =
  '<observations>\n* STALE-OBSERVATION\n</observations>\n\n' +
  '<current-task>\nt\n</current-task>\n\n<suggested-response>\nr\n</suggested-response>';

type Pipeline = { takeManifest(): unknown };
const pipelineOf = (loop: AgentLoop): Pipeline => (loop as unknown as { parts: { pipeline: Pipeline } }).parts.pipeline;

describe('composition manifest of an abandoned pass', () => {
  it('a digestion pass abandoned before its memory call returns leaves no manifest', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    // Past activation at once, with almost no verbatim tail: the threshold pass observes in-band.
    const loop = await AgentLoop.create({
      model, ...bareLoopOptions,
      // Non-blocking turns and no background buffering: only digestion's forced pass observes.
      compaction: { nonBlocking: true, observational: { activationThreshold: 0.0001, tailRatio: 0.0001, bufferMinTokens: 1e9, maxAttempts: 1 } },
    } as never);
    addCleanup(() => loop.destroy());
    await loop.prompt('first piece of work');
    await loop.prompt('second piece of work');
    await attachHub(hub);

    // Hold the threshold pass's in-band observer request, abandon the pass, then let the request finish late.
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
    addCleanup(() => release());
    const controller = new AbortController();
    const digestion = loop.digestIdle({ observerTimeoutMs: 5_000, signal: controller.signal });
    await vi.waitFor(() => expect(entered).toBe(true));
    controller.abort();
    expect(await digestion).toMatchObject({ preempted: true });
    server.replies.push([{ message: { content: OBSERVER_OUTPUT }, done: true }]);
    release();
    // The abandoned pass runs to its end in the background: wait for its observer run to finish.
    await hub.waitFor(() => hub.records().some((r) => r.kind === 'memory.observer_end'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pipelineOf(loop).takeManifest()).toBeUndefined();

    // Positive precondition: the same pass, not abandoned, builds a manifest.
    server.fetch.mockImplementation(original);
    await loop.prompt('third piece of work');
    server.replies.push([{ message: { content: OBSERVER_OUTPUT }, done: true }]);
    await loop.digestIdle({ observerTimeoutMs: 5_000 });
    expect(pipelineOf(loop).takeManifest()).toBeDefined();
  });
});
