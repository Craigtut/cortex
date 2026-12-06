import { registerSessionResourceCleanup } from '@earendil-works/pi-ai/session-resources';
import { expect, it, vi } from 'vitest';
import { AgentLoop } from '../../src/agent-loop.js';
import { ProviderManager } from '../../src/provider-manager.js';
import { trackSessionStream } from '../../src/agent-loop/provider-session.js';

it('retires only the last owner of an ID, including requests in flight when the ID rotates', async () => {
  const model = await new ProviderManager().resolveModel('anthropic', 'claude-haiku-5-5');
  const first = await AgentLoop.create({ workingDirectory: process.cwd(), model, sessionId: 'shared' });
  const second = await AgentLoop.create({ workingDirectory: process.cwd(), model, sessionId: 'shared' });
  const dispose = vi.fn();
  const unsubscribe = registerSessionResourceCleanup(dispose);
  try {
    let finish!: () => void;
    const request = new Promise<void>(resolve => { finish = resolve; });
    trackSessionStream('shared', { result: () => request });
    first.setSessionId('replacement');
    await second.destroy();
    await second.destroy();
    expect(dispose).not.toHaveBeenCalled();
    finish();
    await request;
    expect(dispose.mock.calls).toEqual([['shared']]);
    first.setSessionId(null);
    expect(dispose.mock.calls).toEqual([['shared'], ['replacement']]);
    await first.destroy();
    expect(dispose).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    await Promise.all([first.destroy(), second.destroy()]);
  }
});
