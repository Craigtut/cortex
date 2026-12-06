/**
 * The loop's published context usage, end to end through the real pipeline:
 * the estimate recorded when a request is sent must be the estimate of that
 * same context when nothing has changed, or a fresh measurement would never
 * read as `measured` and every ratio would be off by the difference.
 */
import { describe, it, expect } from 'vitest';
import { AgentLoop } from '../../../src/agent-loop.js';
import type { PiAgent, PiModel } from '../../../src/agent-loop.js';
import { wrapModel } from '../../../src/model-wrapper.js';
import type { AgentLoopConfig } from '../../../src/types.js';
import type { AgentContext, AgentMessage } from '../../../src/context-manager.js';
import type { ContextUsage } from '../../../src/context-account.js';
import { textAssistant } from '../../helpers/messages.js';
import { makeToolCallMsg, makeToolResultMsg } from '../compaction/helpers.js';

type Ctor = new (
  agent: PiAgent,
  config: AgentLoopConfig,
  tools?: unknown[],
  options?: { enableSubAgentTool?: boolean; enableLoadSkillTool?: boolean },
) => AgentLoop;

function createLoop(): { loop: AgentLoop; piAgent: PiAgent } {
  const piAgent = {
    state: { messages: [] as AgentMessage[], systemPrompt: '', tools: [] },
    subscribe() { return () => {}; },
    async prompt() { return {}; },
    async continue() { return {}; },
    abort() {},
    async waitForIdle() {},
    reset() {},
    steer() {},
    clearSteeringQueue() {},
    hasQueuedMessages() { return false; },
  } as unknown as PiAgent;
  const raw = { provider: 'anthropic', name: 'model', contextWindow: 200_000 } as PiModel;
  const loop = new (AgentLoop as unknown as Ctor)(
    piAgent,
    {
      model: wrapModel(raw, raw.provider, raw.name, raw.contextWindow),
      workingDirectory: '/tmp/test-workspace',
      initialBasePrompt: 'Test prompt',
      slots: ['project'],
      contextWindowLimit: 100_000,
    },
    [],
    { enableSubAgentTool: false, enableLoadSkillTool: false },
  );
  return { loop, piAgent };
}

/** Run the request-building hook pi runs before each model call. */
async function send(loop: AgentLoop, piAgent: PiAgent): Promise<void> {
  await loop.getTransformContextHook()({
    systemPrompt: '', model: null, messages: piAgent.state.messages as AgentMessage[], tools: [], thinkingLevel: 'medium',
  } as AgentContext);
}

function seeded(): { loop: AgentLoop; piAgent: PiAgent } {
  const t = createLoop();
  t.loop.getContextManager().setSlot('project', 'Project notes. '.repeat(400));
  t.loop.getContextManager().setEphemeral('Right now: '.repeat(100));
  t.piAgent.state.messages.push(
    { role: 'user', content: 'question '.repeat(2_000), timestamp: 1 } as AgentMessage,
    textAssistant('answer '.repeat(2_000), 2),
  );
  return t;
}

describe('loop context usage', () => {
  it('reads a measurement of an unchanged context as measured, and learns the exact ratio', async () => {
    const { loop, piAgent } = seeded();
    const before = loop.contextUsage;
    // Precondition: big enough to calibrate on, and nothing measured yet.
    expect(before.tokens).toBeGreaterThan(5_000);
    expect(before.basis).toBe('estimate');

    await send(loop, piAgent);
    const measured = Math.round(before.tokens * 1.4);
    loop.getCompactionManager().noteMeasured(measured);

    expect(loop.contextUsage).toMatchObject({ tokens: measured, basis: 'measured', calibrated: true });
    expect(loop.contextUsage.ratio).toBeCloseTo(1.4, 3);
  });

  it('adds what changed since at the learned ratio', async () => {
    const { loop, piAgent } = seeded();
    const before = loop.contextUsage.tokens;
    await send(loop, piAgent);
    loop.getCompactionManager().noteMeasured(Math.round(before * 1.4));
    const anchored = loop.contextUsage.tokens;

    piAgent.state.messages.push({ role: 'user', content: 'follow up '.repeat(350), timestamp: 3 } as AgentMessage);
    const grown = loop.contextUsage;

    expect(grown.basis).toBe('anchored');
    // About 1,000 estimated tokens of new message, at 1.4.
    expect(grown.tokens - anchored).toBeGreaterThan(1_300);
    expect(grown.tokens - anchored).toBeLessThan(1_500);
  });

  it('sizes the request with the tool results microcompaction trimmed, not the source', async () => {
    const { loop, piAgent } = createLoop();
    piAgent.state.messages.push({ role: 'user', content: 'read everything', timestamp: 1 } as AgentMessage);
    for (let i = 0; i < 6; i++) {
      piAgent.state.messages.push(
        makeToolCallMsg([{ id: `t${i}`, name: 'Read' }]),
        makeToolResultMsg(`t${i}`, 'Read', 'r'.repeat(35_000)),
      );
    }
    const untrimmed = loop.contextUsage.tokens;

    // A cold cache: the request trims the old tool results in its view.
    await send(loop, piAgent);
    const trimmed = loop.contextUsage.tokens;
    // Precondition: the trims happened, and the source still holds every byte.
    expect(trimmed).toBeLessThan(untrimmed * 0.6);
    expect(JSON.stringify(piAgent.state.messages)).toContain('r'.repeat(35_000));

    loop.getCompactionManager().noteMeasured(Math.round(trimmed * 1.3));
    expect(loop.contextUsage).toMatchObject({ basis: 'measured', tokens: Math.round(trimmed * 1.3) });
  });

  it('names the parts of the request, and they sum to the total', () => {
    const { loop } = seeded();
    const usage: ContextUsage = loop.contextUsage;

    const names = usage.parts.map((p) => p.name ?? p.kind);
    expect(names).toEqual(expect.arrayContaining(['project', 'ephemeral']));
    expect(usage.parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(usage.tokens);
  });
});
