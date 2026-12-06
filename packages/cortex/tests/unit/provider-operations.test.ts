import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryCredentialStore, type ClassifierContext } from '@earendil-works/pi-ai';
import { AgentLoop } from '../../src/agent-loop.js';
import { ProviderManager } from '../../src/provider-manager.js';
import { unwrapModel } from '../../src/model-wrapper.js';

afterEach(() => vi.unstubAllGlobals());

async function configured(provider: string) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(provider, async () => ({ type: 'api_key', key: 'test-key' }));
  return { credentials, manager: new ProviderManager({ credentials }) };
}

const question: ClassifierContext = {
  state: { color: 'blue' },
  questions: { blue: { type: 'bool', instructions: 'Identify the color.', criteria: { true: 'blue', false: 'other' } } },
};

describe('provider operations', () => {
  it('discovers configured classifiers and returns native answers and usage', async () => {
    const { manager } = await configured('openai');
    const models = await manager.listClassifierModels('openai');
    expect(models.map(model => model.id)).toContain('gpt-6-luna');
    const fetch = vi.fn(async () => Response.json({
      answers: [{ type: 'predicate', name: 'blue', probability: 0.97 }],
      usage: { input_tokens: 7, output_tokens: 1 },
    }));
    vi.stubGlobal('fetch', fetch);
    const result = await manager.classify('openai', 'gpt-6-luna', question);
    expect(result).toMatchObject({
      stopReason: 'stop', answers: { blue: { type: 'bool', probability: 0.97 } }, usage: { input: 7, output: 1 },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('distinguishes missing classifiers, missing credentials, cancellation and rejected answers', async () => {
    const fetch = vi.fn(async () => Response.json({ answers: [{ type: 'refusal', name: 'blue' }] }));
    vi.stubGlobal('fetch', fetch);
    const manager = new ProviderManager();
    expect(await manager.listClassifierModels('openai')).toEqual([]);
    await expect(manager.classify('openai', 'missing', question)).rejects.toThrow('Unknown classifier');
    expect(await manager.classify('openai', 'gpt-6-luna', question)).toMatchObject({ stopReason: 'error', answers: {} });
    expect(await manager.classify('openai', 'gpt-6-luna', question, { signal: AbortSignal.abort() }))
      .toMatchObject({ stopReason: 'aborted', answers: {} });
    expect(fetch).not.toHaveBeenCalled();
    expect(await manager.classify('openai', 'gpt-6-luna', question, { apiKey: 'explicit-key' }))
      .toMatchObject({ stopReason: 'error', answers: {} });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses one account catalog for the picker, context, prices and automatic utility selection', async () => {
    const { credentials, manager } = await configured('openrouter');
    const catalog = await manager.listModels('openrouter');
    const chosen = catalog[0]!.id;
    const excluded = catalog[1]!.id;
    const fetch = vi.fn(async () => Response.json({ data: [{
      id: chosen, context_length: 65536, pricing: { prompt: '0.000002', completion: '0.000003' },
    }] }));
    vi.stubGlobal('fetch', fetch);
    await manager.refreshModels('openrouter');
    expect(await manager.listModels('openrouter')).toMatchObject([
      { id: chosen, contextWindow: 65536, pricing: { input: 2, output: 3 } },
    ]);
    await expect(manager.resolveModel('openrouter', excluded)).rejects.toThrow('account catalog');
    const primary = await manager.resolveModel('openrouter', chosen);
    expect(unwrapModel(primary)).toMatchObject({ contextWindow: 65536, cost: { input: 2, output: 3 } });
    const loop = await AgentLoop.create({ workingDirectory: process.cwd(), model: primary });
    try {
      expect(loop.getUtilityModel().modelId).toBe(chosen);
    } finally {
      await loop.destroy();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    await credentials.modify('openrouter', async () => ({ type: 'api_key', key: 'different-account' }));
    expect(await manager.listModels('openrouter')).toHaveLength(catalog.length);
    await manager.logout('openrouter');
    expect(await manager.listModels('openrouter')).toHaveLength(catalog.length);
  });
});

it('defaults attribution to Pi and strips telemetry on standalone and loop requests', async () => {
  const { PI_ATTRIBUTION } = await import('@earendil-works/pi-ai');
  const { completeModel, getModelRuntime, streamModelSimple } = await import('../../src/model-runtime.js');
  const runtime = getModelRuntime();
  const stream = { result: () => Promise.resolve({}) } as ReturnType<typeof runtime.stream>;
  const full = vi.spyOn(runtime, 'stream').mockReturnValue(stream);
  const simple = vi.spyOn(runtime, 'streamSimple').mockReturnValue(stream);
  try {
    const handle = await new ProviderManager().resolveModel('openai', 'gpt-6-luna');
    const raw = unwrapModel(handle) as Parameters<typeof streamModelSimple>[0];
    const telemetry = {} as NonNullable<NonNullable<Parameters<typeof streamModelSimple>[2]>['telemetry']>;
    await completeModel(handle, { messages: [] });
    streamModelSimple(raw, { messages: [] }, { identity: { attribution: null }, telemetry });
    expect(full.mock.calls[0]?.[2]?.identity?.attribution).toEqual(PI_ATTRIBUTION);
    expect(simple.mock.calls[0]?.[2]?.identity?.attribution).toBeNull();
    expect(simple.mock.calls[0]?.[2]).not.toHaveProperty('telemetry');
  } finally {
    full.mockRestore();
    simple.mockRestore();
  }
});
