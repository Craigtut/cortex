import { expect, it, vi } from 'vitest';
import { AgentLoop } from '../../src/agent-loop.js';
import { ProviderManager } from '../../src/provider-manager.js';

it('continues a loop across a one-shot and resends its full context after a slot edit', async () => {
  const model = await new ProviderManager().resolveModel('anthropic', 'claude-opus-5-5');
  const bodies: Array<{ thread?: { type: string }; messages: unknown[] }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    bodies.push(await request.json() as (typeof bodies)[number]);
    const usage = { input_tokens: 10, output_tokens: 1 };
    const events = [
      { type: 'message_start', message: { id: 'msg_' + bodies.length, model: model.modelId, role: 'assistant', type: 'message', content: [], usage } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ack' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
      { type: 'message_stop' },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  vi.stubGlobal('fetch', fetch);
  const loop = await AgentLoop.create({
    model, workingDirectory: process.cwd(), sessionId: 'thread-test', slots: ['facts'], initialBasePrompt: 'Follow the request.',
    getApiKey: async () => 'test-key',
  });
  try {
    loop.setCacheRetention('short');
    loop.getContextManager().setSlot('facts', 'old fact');
    await loop.prompt('first');
    await loop.directComplete({ systemPrompt: 'independent', prompt: 'one-shot' });
    await loop.prompt('second');
    loop.getContextManager().setSlot('facts', 'updated fact');
    await loop.prompt('third');
    expect(bodies.map(body => body.thread?.type)).toEqual(['create', undefined, 'continue', 'create']);
    expect(JSON.stringify(bodies[2]!.messages)).not.toContain('old fact');
    expect(JSON.stringify(bodies[3]!.messages)).toContain('updated fact');
  } finally {
    vi.unstubAllGlobals();
    await loop.destroy();
  }
});
