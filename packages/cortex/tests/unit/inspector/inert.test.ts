/**
 * The probe is inert while detached: across a full scripted run (turns,
 * tool calls, a memory observation), nothing is built, hashed or recorded.
 * Each check is paired with the same run attached, so a spy that could
 * never fire does not pass for an inert probe.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const spies = vi.hoisted(() => ({
  canonicalJson: vi.fn(),
  hashCanonical: vi.fn(),
  buildManifest: vi.fn(),
  tapModelRequest: vi.fn(),
}));

vi.mock('../../../src/inspector/protocol/canonical.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/inspector/protocol/canonical.js')>();
  return {
    ...real,
    canonicalJson: (...args: Parameters<typeof real.canonicalJson>) => { spies.canonicalJson(); return real.canonicalJson(...args); },
    hashCanonical: (...args: Parameters<typeof real.hashCanonical>) => { spies.hashCanonical(); return real.hashCanonical(...args); },
  };
});
vi.mock('../../../src/agent-loop/manifest.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/agent-loop/manifest.js')>();
  return { ...real, buildManifest: (...args: Parameters<typeof real.buildManifest>) => { spies.buildManifest(); return real.buildManifest(...args); } };
});
vi.mock('../../../src/inspector/llm-tap.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/inspector/llm-tap.js')>();
  return { ...real, tapModelRequest: (...args: Parameters<typeof real.tapModelRequest>) => { spies.tapModelRequest(); return real.tapModelRequest(...args); } };
});

const { AgentLoop } = await import('../../../src/agent-loop.js');
const { ProviderManager } = await import('../../../src/provider-manager.js');
const { Recorder } = await import('../../../src/inspector/recorder.js');
const { inspectorProbe } = await import('../../../src/inspector/probe.js');
const { ollamaServer } = await import('../../helpers/ollama.js');
const { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } = await import('../../helpers/inspector-session.js');

const addCleanup = useInspectorCleanup();

const OBSERVER_OUTPUT =
  '<observations>\n* INERT-OBSERVATION\n</observations>\n\n' +
  '<current-task>\nt\n</current-task>\n\n<suggested-response>\nr\n</suggested-response>';

/** A run that exercises every instrumented path: turns, a tool call, a memory call. */
async function scriptedRun(loop: Awaited<ReturnType<typeof AgentLoop.create>>, server: ReturnType<typeof ollamaServer>): Promise<void> {
  server.replies.push([{ message: { tool_calls: [{ id: `call-${Date.now()}`, function: { name: 'probe', arguments: { target: 'x' } } }] }, done: true }]);
  await loop.prompt('use the probe');
  server.replies.push([{ message: { content: OBSERVER_OUTPUT }, done: true }]);
  await loop.observeNow();
}

describe('inert probe', () => {
  it('builds, hashes and records nothing across a full run while detached', async () => {
    const emit = vi.spyOn(Recorder.prototype, 'emit');
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const loop = await AgentLoop.create({
      model, ...bareLoopOptions,
      tools: [{ name: 'probe', description: 'Probe', parameters: z.object({ target: z.string() }), execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }],
    } as never);
    addCleanup(() => loop.destroy());

    // Connected to a hub, not attached: the gate is closed.
    await loop.prompt('warm up');
    await hub.waitFor(() => hub.hello() !== undefined);
    expect(inspectorProbe.active).toBe(false);
    for (const spy of [...Object.values(spies), emit]) spy.mockClear();
    await scriptedRun(loop, server);
    expect(emit).not.toHaveBeenCalled();
    expect(spies.tapModelRequest).not.toHaveBeenCalled();
    expect(spies.buildManifest).not.toHaveBeenCalled();
    expect(spies.canonicalJson).not.toHaveBeenCalled();
    expect(spies.hashCanonical).not.toHaveBeenCalled();

    // Positive precondition: the same run attached does all of it.
    await attachHub(hub);
    await scriptedRun(loop, server);
    expect(emit).toHaveBeenCalled();
    expect(spies.tapModelRequest).toHaveBeenCalled();
    expect(spies.buildManifest).toHaveBeenCalled();
    expect(spies.hashCanonical).toHaveBeenCalled();
  });
});
