/**
 * Deferred-tool name changes and the prompt cache. The `_available_tools`
 * slot sits right after the system head, so rewriting it costs nearly the
 * whole cached prefix. While the cache is warm a change leaves the slot
 * alone and is announced in the `tool_updates` injection after the cache
 * boundary; the slot catches up when the cache is lost anyway.
 *
 * Real pi Agent and provider catalog; the provider transport is replaced and
 * each request's messages captured.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { TOOL_NAMES } from '../../../src/tools/index.js';
import { getModelRuntime } from '../../../src/model-runtime.js';

type Sent = Array<{ role: string; content?: unknown }>;

function mockProvider(requests: Sent[]): void {
  vi.spyOn(getModelRuntime().models.getProvider('anthropic')!, 'streamSimple').mockImplementation((rawModel, context) => {
    requests.push(structuredClone(context.messages) as unknown as Sent);
    const message: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Done' }],
      api: rawModel.api,
      provider: rawModel.provider,
      model: rawModel.id,
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    const events = createAssistantMessageEventStream();
    events.push({ type: 'start', partial: message });
    events.push({ type: 'done', reason: 'stop', message });
    return events;
  });
}

function deferred(name: string) {
  return {
    name,
    description: `Deferred ${name}.`,
    parameters: z.object({}),
    shouldDefer: true,
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
  };
}

async function buildLoop() {
  const manager = new ProviderManager();
  const catalog = await manager.listModels('anthropic');
  const model = await manager.resolveModel('anthropic', catalog[0]!.id);
  return AgentLoop.create({
    model,
    workingDirectory: process.cwd(),
    initialBasePrompt: 'You are the probe host.',
    getApiKey: async () => 'unused-test-key',
    disableTools: Object.values(TOOL_NAMES),
    enableSubAgentTool: false,
    enableLoadSkillTool: false,
    retryPolicy: { enabled: false },
    deferredTools: { enabled: true },
    tools: [deferred('alpha')],
  });
}

const textOf = (message: { content?: unknown }): string =>
  typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((block: { text?: string }) => block.text ?? '').join('')
      : '';

const slotOf = (sent: Sent) => sent.map(textOf).find((text) => text.startsWith('# Available Tools')) ?? '';
const updatesOf = (sent: Sent) => sent.map(textOf).find((text) => text.startsWith('# Tool Updates')) ?? null;

describe('deferred-tool updates', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes the slot directly before the first request', async () => {
    const requests: Sent[] = [];
    mockProvider(requests);
    const loop = await buildLoop();
    try {
      loop.addConsumerTool(deferred('beta'));
      await loop.prompt('Hello.');

      expect(slotOf(requests[0]!)).toContain('- alpha');
      expect(slotOf(requests[0]!)).toContain('- beta');
      expect(updatesOf(requests[0]!)).toBeNull();
    } finally {
      await loop.destroy();
    }
  });

  it('announces changes after the cache boundary while the cache is warm, leaving the slot intact', async () => {
    const requests: Sent[] = [];
    mockProvider(requests);
    const loop = await buildLoop();
    try {
      await loop.prompt('Hello.');
      vi.spyOn(loop.getCompactionManager(), 'isCacheCold').mockReturnValue(false);
      loop.addConsumerTool(deferred('beta'));
      loop.removeConsumerTool('alpha');
      await loop.prompt('Again.');

      const [first, second] = requests;
      expect(slotOf(second!)).toBe(slotOf(first!));
      const updates = updatesOf(second!)!;
      expect(updates).toMatch(/became available[\s\S]*- beta/);
      expect(updates).toMatch(/no longer available[\s\S]*- alpha/);
      // After the slot region and the history it caches, never before it.
      const slotIndex = second!.findIndex((m) => textOf(m).startsWith('# Available Tools'));
      const updatesIndex = second!.findIndex((m) => textOf(m).startsWith('# Tool Updates'));
      expect(updatesIndex).toBeGreaterThan(slotIndex + 2);
    } finally {
      await loop.destroy();
    }
  });

  it('folds pending changes into the slot when a run starts on a cold cache', async () => {
    const requests: Sent[] = [];
    mockProvider(requests);
    const loop = await buildLoop();
    try {
      await loop.prompt('Hello.');
      const cold = vi.spyOn(loop.getCompactionManager(), 'isCacheCold').mockReturnValue(false);
      loop.addConsumerTool(deferred('beta'));
      cold.mockReturnValue(true);
      await loop.prompt('After a break.');

      const second = requests[1]!;
      expect(slotOf(second)).toContain('- beta');
      expect(updatesOf(second)).toBeNull();
    } finally {
      await loop.destroy();
    }
  });

  it('folds pending changes on a model switch', async () => {
    const requests: Sent[] = [];
    mockProvider(requests);
    const loop = await buildLoop();
    try {
      await loop.prompt('Hello.');
      vi.spyOn(loop.getCompactionManager(), 'isCacheCold').mockReturnValue(false);
      loop.addConsumerTool(deferred('beta'));
      expect(loop.getContextManager().getSlot('_available_tools')).not.toContain('- beta');
      loop.setModel(loop.getModel());
      expect(loop.getContextManager().getSlot('_available_tools')).toContain('- beta');
    } finally {
      await loop.destroy();
    }
  });
});
