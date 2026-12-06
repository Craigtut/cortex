/**
 * Compaction's thresholds read the loop's context account: the request's
 * estimate at the ratio the provider's measurements taught it. The
 * estimator undercounts real tokenizers by a third or more, so on the raw
 * estimate memory would activate, and the failsafe would cut, only once
 * the real request was already past the line.
 */
import { describe, it, expect, vi } from 'vitest';
import { CompactionManager, buildCompactionConfig } from '../../../src/compaction/index.js';
import { historyTokens } from '../../../src/compaction/message-tokens.js';
import type { CompleteFn } from '../../../src/compaction/observational/types.js';
import type { AgentContext, AgentMessage } from '../../../src/context-manager.js';
import { makeToolCallMsg, makeToolResultMsg } from './helpers.js';

const userMsg = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 0 });
const assistantMsg = (content: string): AgentMessage => ({ role: 'assistant', content, timestamp: 0 });

/** About 80k estimated tokens: 80% of a 100k window at ratio 1. */
function history(): AgentMessage[] {
  return Array.from({ length: 20 }, (_, i) => (i % 2 ? assistantMsg(`a${i} ` + 'x'.repeat(28_000)) : userMsg(`u${i}`)));
}

function manager(complete: CompleteFn): CompactionManager {
  const m = new CompactionManager(buildCompactionConfig({ observational: { maxAttempts: 1 } }), 1);
  m.setContextWindow(100_000);
  m.setModelContextWindow(100_000);
  m.memory.setCompleteFn(complete);
  // A warm prompt cache keeps tool-result trimming out of the way.
  m.setCacheInfo('anthropic', 'short');
  return m;
}

/** Teach the account a ratio, then rewrite history so only the ratio remains. */
function calibrate(m: CompactionManager, ratio: number): void {
  m.account.noteSent(10_000);
  m.noteMeasured(10_000 * ratio);
  m.invalidateMeasurement();
}

async function transform(m: CompactionManager, h: AgentMessage[]): Promise<AgentMessage[]> {
  let source = [...h];
  const result = await m.applyInTransformContext(
    { systemPrompt: '', model: null, messages: [userMsg('slot'), ...h], tools: [], thinkingLevel: 'medium' } as AgentContext,
    (ctx) => ctx.messages.slice(1),
    (ctx, next) => ({ ...ctx, messages: [...ctx.messages.slice(0, 1), ...next] }),
    () => source,
    (next) => { source = next; },
  );
  return result.messages.slice(1);
}

describe('calibrated compaction thresholds', () => {
  it('is set up with a request the raw estimate puts under every threshold', () => {
    const est = historyTokens(history());
    expect(est).toBeGreaterThan(78_000);
    expect(est).toBeLessThan(85_000);
  });

  it('activates memory once the ratio puts the request over the threshold', async () => {
    const complete = vi.fn<CompleteFn>().mockRejectedValue(new Error('500 internal server error'));

    const raw = manager(complete);
    await transform(raw, history());
    // Precondition: on the raw estimate (80%) nothing activates.
    expect(complete).not.toHaveBeenCalled();

    const calibrated = manager(complete);
    calibrate(calibrated, 1.2);
    await transform(calibrated, history());
    // 80k at 1.2 is 96%: over the 90% activation threshold.
    expect(complete).toHaveBeenCalled();
  });

  it('cuts the view at the failsafe ceiling in provider tokens', async () => {
    const failing = vi.fn<CompleteFn>().mockRejectedValue(new Error('500 internal server error'));
    const h = history();

    const raw = manager(failing);
    expect(await transform(raw, h)).toEqual(h);

    const calibrated = manager(failing);
    calibrate(calibrated, 1.3);
    const view = await transform(calibrated, h);
    // 80k at 1.3 is 104k, past the 95k ceiling: the view is cut to fit.
    expect(view.length).toBeLessThan(h.length);
    expect(calibrated.account.tokensFor(historyTokens(view))).toBeLessThan(95_000);
  });

  it('trims tool results on an automatic prefix cache once the ratio puts the request past the trim line', async () => {
    // About 60k estimated: tool groups old enough to leave the hot zone.
    const h: AgentMessage[] = [userMsg('go')];
    for (let i = 0; i < 6; i++) {
      h.push(makeToolCallMsg([{ id: `t${i}`, name: 'Read' }]), makeToolResultMsg(`t${i}`, 'Read', 'r'.repeat(35_000)));
    }
    h.push(userMsg('latest'));
    const prefixCached = (): CompactionManager => {
      const m = manager(vi.fn<CompleteFn>().mockRejectedValue(new Error('500')));
      m.setCacheInfo('openai', 'short', 'automatic-prefix');
      return m;
    };

    // Precondition: the raw estimate (60%) is under the 70% trim line.
    expect(await transform(prefixCached(), h)).toEqual(h);

    const calibrated = prefixCached();
    calibrate(calibrated, 1.3);
    const view = await transform(calibrated, h);
    expect(historyTokens(view)).toBeLessThan(historyTokens(h));
  });

  it('sizes the whole request, slots included, at the ratio', async () => {
    const m = manager(vi.fn<CompleteFn>().mockRejectedValue(new Error('500')));
    calibrate(m, 1.5);
    const h = history();

    expect(m.account.tokensFor(m.requestEstimate(
      { systemPrompt: '', model: null, messages: [userMsg('slot'), ...h], tools: [], thinkingLevel: 'medium' } as AgentContext,
      h,
    ))).toBeCloseTo(1.5 * historyTokens([userMsg('slot'), ...h]), 0);
  });
});
