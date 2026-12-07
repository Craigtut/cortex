/**
 * A completion at a chosen thinking level. Each test captures the request
 * body pi builds and stops it there with onPayload, so nothing reaches the
 * network.
 */
import { describe, expect, it } from 'vitest';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { completeModel } from '../../src/model-runtime.js';
import { wrapModel } from '../../src/model-wrapper.js';
import type { ThinkingLevel } from '../../src/types.js';

const context = { systemPrompt: 'Answer ALLOW or BLOCK.', messages: [{ role: 'user' as const, content: 'npm test', timestamp: 0 }] };

async function payloadFor(modelId: string, thinkingLevel?: ThinkingLevel): Promise<Record<string, unknown>> {
  const raw = getBuiltinModel('anthropic', modelId);
  if (!raw) throw new Error(`pi's catalog has no ${modelId}`);
  const model = wrapModel(raw, raw.provider, raw.name, raw.contextWindow);
  let captured: Record<string, unknown> | undefined;
  await completeModel(model, context as never, {
    apiKey: 'sk-ant-test-not-a-key',
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    onPayload: (payload: Record<string, unknown>) => {
      captured = payload;
      throw new Error('stop before sending');
    },
  });
  if (!captured) throw new Error('no request was built');
  return captured;
}

/** The effort a request asks for: the per-message marker when pi sends one, else output_config. */
function effortOf(payload: Record<string, unknown>): string | undefined {
  const text = JSON.stringify(payload['messages']);
  const marker = /"effort":"(low|medium|high|xhigh|max)"/.exec(text);
  if (marker) return marker[1];
  return (payload['output_config'] as { effort?: string } | undefined)?.effort;
}

describe('completeModel at a thinking level', () => {
  it('precondition: unset, the library default thinks at high effort', async () => {
    for (const modelId of ['claude-opus-5-5', 'claude-haiku-5-5']) {
      const payload = await payloadFor(modelId);
      expect((payload['thinking'] as { type: string }).type).toBe('adaptive');
      expect(effortOf(payload)).toBe('high');
    }
  });

  it.each([
    ['claude-opus-5-5', 'low'],
    ['claude-opus-5-5', 'medium'],
    ['claude-haiku-5-5', 'low'],
    ['claude-haiku-5-5', 'high'],
    ['claude-sonnet-5-5', 'xhigh'],
  ] as const)('%s at %s thinks at that effort', async (modelId, level) => {
    const payload = await payloadFor(modelId, level);
    expect((payload['thinking'] as { type: string }).type).toBe('adaptive');
    expect(effortOf(payload)).toBe(level);
  });

  it('off turns thinking off where the model allows it', async () => {
    const payload = await payloadFor('claude-haiku-5-5', 'off');
    expect((payload['thinking'] as { type: string }).type).toBe('disabled');
  });

  it('off on a model that always thinks runs at its lowest level, not the library default', async () => {
    const payload = await payloadFor('claude-opus-5-5', 'off');
    expect((payload['thinking'] as { type: string }).type).toBe('adaptive');
    expect(effortOf(payload)).toBe('low');
  });

  it('a level the model lacks becomes the nearest weaker one it has', async () => {
    // pi lists no "minimal" for these models; the weakest they have is "low".
    const payload = await payloadFor('claude-opus-5-5', 'minimal');
    expect(effortOf(payload)).toBe('low');
  });
});
