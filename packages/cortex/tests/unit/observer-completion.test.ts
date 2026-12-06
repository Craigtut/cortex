import { describe, expect, it, vi } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import { completeObserver } from '../../src/agent-loop/observer-completion.js';
import { ProviderManager } from '../../src/provider-manager.js';
import { unwrapModel } from '../../src/model-wrapper.js';
import { ollamaServer } from '../helpers/ollama.js';

describe('observer model requests', () => {
  it.each([['qwen3', false], ['gpt-oss', 'low']] as const)('uses inexpensive thinking on %s and reports stream progress', async (family, think) => {
    const server = ollamaServer({ family });
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    server.replies.push([
      { message: { thinking: 'working' }, done: false },
      { message: { content: '- saved' }, done: true },
    ]);
    const progress = vi.fn();
    const reply = await completeObserver(unwrapModel(model) as Model<Api>, {
      messages: [{ role: 'user', content: 'Observe this.', timestamp: 1 }],
    }, {}, progress);
    expect(reply.stopReason).toBe('stop');
    expect(progress).toHaveBeenCalledTimes(2);
    expect(server.requests.at(-1)?.body).toMatchObject({ think });
  });

  it('retains a failed HTTP response’s retry delay', async () => {
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    server.replies.push(new Response('Busy', { status: 429, headers: { 'Retry-After': '15' } }));
    await expect(completeObserver(unwrapModel(model) as Model<Api>, {
      messages: [{ role: 'user', content: 'Observe this.', timestamp: 1 }],
    }, {})).rejects.toMatchObject({ status: 429, retryAfterMs: 15_000 });
  });
});
