import { expect, it, vi } from 'vitest';
import { costCommand } from '../../src/commands/cost.js';
import type { CommandSession } from '../../src/commands/index.js';

it.each([
  [undefined, 'Estimated cost: $1.0000'],
  [1, 'Billed cost: $1.0000'],
  [0.25, 'Cost: $1.0000 ($0.2500 billed, $0.7500 estimated)'],
])('shows billed and estimated session spend (%s reported)', async (providerReportedCost, expected) => {
  const notify = vi.fn();
  const session = {
    getAgent: () => ({
      currentContextTokenCount: 0, effectiveContextWindow: 1000, estimateCurrentContextTokens: () => 0,
      getSessionUsage: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, totalCost: 1, totalTurns: 1, providerReportedCost }),
    }),
    getApp: () => ({ transcript: { addNotification: notify } }),
  };
  await costCommand.handler(session as unknown as CommandSession, []);
  expect(notify).toHaveBeenCalledWith('Cost Summary', expect.stringContaining(expected));
});
