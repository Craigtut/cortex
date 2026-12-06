import { describe, expect, it, vi } from 'vitest';
import { contextWindowCommand } from '../../src/commands/context-window.js';
import type { OverlayBox } from '../../src/tui/overlay-box.js';

describe('/context-window', () => {
  it('can opt into full capacity and return to the default budget', async () => {
    const agent = {
      modelContextWindow: 1_000_000,
      contextWindowLimit: null as number | null,
      effectiveContextWindow: 500_000,
      setContextWindowLimit: vi.fn((limit: number | null) => {
        agent.contextWindowLimit = limit;
        agent.effectiveContextWindow = limit ?? 500_000;
      }),
    };
    const overlays: OverlayBox[] = [];
    const app = {
      tui: { showOverlay: (overlay: OverlayBox) => {
        overlays.push(overlay);
        return { hide: vi.fn() };
      } },
      updateStatus: vi.fn(),
    };
    const session = { getAgent: () => agent, getApp: () => app };

    await contextWindowCommand.handler(session as never, []);
    expect(overlays[0]!.render(60).join('\n')).toContain('Default ← current');
    overlays[0]!.handleInput('\x1b[A');
    overlays[0]!.handleInput('\r');
    expect(agent.setContextWindowLimit).toHaveBeenLastCalledWith(1_000_000);
    expect(app.updateStatus).toHaveBeenLastCalledWith({ contextTokenLimit: 1_000_000 });

    await contextWindowCommand.handler(session as never, []);
    expect(overlays[1]!.render(60).join('\n')).toContain('1000k  (100%) ← current');
    overlays[1]!.handleInput('\x1b[B');
    overlays[1]!.handleInput('\r');
    expect(agent.setContextWindowLimit).toHaveBeenLastCalledWith(null);
    expect(app.updateStatus).toHaveBeenLastCalledWith({ contextTokenLimit: 500_000 });
  });
});
