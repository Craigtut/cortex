/**
 * An explicit `anthropic-beta` model header replaces pi's automatic beta
 * list. On a model with native tool changes, a list without the inline-tools
 * beta would make mid-conversation tool changes fail, so the loop warns.
 */
import { describe, expect, it, vi } from 'vitest';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { AgentLoop } from '../../../src/agent-loop.js';
import { wrapModel } from '../../../src/model-wrapper.js';
import { TOOL_NAMES } from '../../../src/tools/index.js';
import type { CortexLogger } from '../../../src/types.js';

function logger(): CortexLogger & { warn: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
}

async function loopWith(modelId: string, headers: Record<string, string> | undefined, log: CortexLogger) {
  const raw = { ...getBuiltinModel('anthropic', modelId as never)!, ...(headers ? { headers } : {}) };
  return AgentLoop.create({
    model: wrapModel(raw, 'anthropic', modelId, raw.contextWindow),
    workingDirectory: process.cwd(),
    initialBasePrompt: 'Test',
    getApiKey: async () => 'unused',
    disableTools: Object.values(TOOL_NAMES),
    enableSubAgentTool: false,
    enableLoadSkillTool: false,
    logger: log,
  });
}

const betaWarnings = (log: { warn: ReturnType<typeof vi.fn> }) =>
  log.warn.mock.calls.filter(([message]) => String(message).includes('anthropic-beta'));

describe('anthropic-beta header override', () => {
  it('warns once when the header omits the inline-tools beta on a native-tool-change model', async () => {
    const log = logger();
    const loop = await loopWith('claude-opus-5-5', { 'Anthropic-Beta': 'context-1m-2025-08-07' }, log);
    try {
      loop.setModel(wrapModel({ ...getBuiltinModel('anthropic', 'claude-opus-5-5')!, headers: { 'anthropic-beta': 'context-1m-2025-08-07' } }, 'anthropic', 'claude-opus-5-5'));
      expect(betaWarnings(log)).toHaveLength(1);
      expect(betaWarnings(log)[0]![1]).toMatchObject({ model: 'anthropic/claude-opus-5-5' });
    } finally {
      await loop.destroy();
    }
  });

  it('stays quiet when the header includes the beta, when there is no header, or on other models', async () => {
    for (const [modelId, headers] of [
      ['claude-opus-5-5', { 'anthropic-beta': 'context-1m-2025-08-07, inline-tools-2026-09-15' }],
      ['claude-opus-5-5', undefined],
      ['claude-sonnet-4-6', { 'anthropic-beta': 'context-1m-2025-08-07' }],
    ] as const) {
      const log = logger();
      const loop = await loopWith(modelId, headers, log);
      try {
        expect(betaWarnings(log)).toHaveLength(0);
      } finally {
        await loop.destroy();
      }
    }
  });
});
