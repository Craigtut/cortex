/**
 * The footer's context figure is Cortex's own: the work loop's published
 * usage, followed as it changes. Cortex Code used to blend the last
 * measurement with an estimate of the untrimmed source and show the larger,
 * which overstated a trimmed context by a wide margin.
 *
 * Driven through a real session wired to a real duplex facade, so what is
 * under test is the subscription the session makes, not a renderer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function currentHome(): string {
  const g = globalThis as { __sessionDuplexHome?: string };
  if (!g.__sessionDuplexHome) {
    g.__sessionDuplexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-duplex-home-'));
  }
  return g.__sessionDuplexHome;
}
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => currentHome() };
});

import { costCommand } from '../src/commands/cost.js';
import { createDuplexSession, destroyHarnessAgents } from './helpers/duplex-harness.js';

let cwd: string;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-duplex-ws-'));
});

afterEach(async () => {
  await destroyHarnessAgents();
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('the footer context figure', () => {
  it('follows the work loop\'s published usage without waiting for a turn', async () => {
    const ctx = await createDuplexSession(cwd);
    const work = ctx.harness.reasonerLoop.getCompactionManager();
    // Precondition: the footer does not already show the figure below.
    expect(ctx.app.statusState['contextTokenCount']).not.toBe(42_000);

    work.noteMeasured(42_000);

    expect(ctx.app.statusState['contextTokenCount']).toBe(42_000);
    expect(ctx.app.statusState['contextTokenLimit']).toBe(ctx.harness.agent.contextUsage.window);
  });

  it('shows Cortex\'s figure, not the larger of a measurement and an estimate', async () => {
    const ctx = await createDuplexSession(cwd);
    const work = ctx.harness.reasonerLoop.getCompactionManager();
    work.noteMeasured(42_000);
    // A history rewrite: the measurement no longer describes the context.
    work.invalidateMeasurement();

    const shown = ctx.app.statusState['contextTokenCount'];
    expect(shown).toBe(ctx.harness.agent.contextUsage.tokens);
    expect(shown).toBeLessThan(42_000);
  });

  it('reports the same figure in /cost', async () => {
    const ctx = await createDuplexSession(cwd);
    ctx.harness.reasonerLoop.getCompactionManager().noteMeasured(42_000);

    await costCommand.handler(ctx.session, []);

    const calls = ctx.app.transcript['addNotification']!.mock.calls;
    expect(String(calls.at(-1)?.[1])).toContain('Current context: 42.0k');
  });
});
