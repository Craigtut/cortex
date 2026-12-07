import { describe, expect, it, vi } from 'vitest';
import { modelCommand, utilityModelCommand } from '../../src/commands/model.js';
import type { OverlayBox } from '../../src/tui/overlay-box.js';

const current = 'claude-opus-4-6';
const archive = 'claude-opus-4-5';
const latest = 'claude-opus-5-5';

function harness(utilityOverridden = false) {
  const overlays: OverlayBox[] = [];
  const app = {
    tui: { showOverlay: (box: OverlayBox) => {
      overlays.push(box);
      return { hide: vi.fn() };
    } },
    showStatusSpinner: vi.fn(),
    hideStatusSpinner: vi.fn(),
    focusEditor: vi.fn(),
    transcript: { addNotification: vi.fn() },
  };
  const agent = {
    getUtilityModel: () => ({ modelId: utilityOverridden ? current : latest }),
    getAutoResolvedUtilityModel: () => ({ modelId: latest }),
    isUtilityModelOverridden: () => utilityOverridden,
    contextUsage: { tokens: 100 },
  };
  const listModels = vi.fn(async () => [archive, current, latest].map(
    id => ({ id, name: id, contextWindow: 200_000 }),
  ));
  const session = {
    getAgent: () => agent,
    getApp: () => app,
    getProvider: () => 'anthropic',
    getModelId: () => current,
    getProviderManager: () => ({ listModels }),
    switchModel: vi.fn(),
    setUtilityModel: vi.fn(),
    resetUtilityModel: vi.fn(),
  };
  const overlayAt = async (index: number) => {
    await vi.waitFor(() => expect(overlays).toHaveLength(index + 1));
    return overlays[index]!;
  };
  return { session, app, overlayAt, listModels };
}

function view(box: OverlayBox) {
  return box.render(80).join('\n');
}

describe('model pickers', () => {
  it('pins the current primary, opens More, goes back with Escape and can select an older model', async () => {
    const { session, overlayAt, listModels, app } = harness();
    const done = modelCommand.handler(session as never, []);
    const picker = await overlayAt(0);
    const rows = view(picker);
    expect(rows).toContain(`→ ${current} ← current`);
    expect(rows).toContain(latest);
    expect(rows).not.toContain(archive);
    expect(rows).toContain('More models (1)');
    expect(listModels).toHaveBeenCalledWith('anthropic', { accountSpecific: true, includeAll: true });
    picker.handleInput('\x1b[A');
    picker.handleInput('\r');

    const more = await overlayAt(1);
    expect(view(more)).toContain(archive);
    expect(view(more)).not.toContain(current);
    more.handleInput('\x1b');
    const returned = await overlayAt(2);
    expect(view(returned)).toContain(`→ ${current} ← current`);
    returned.handleInput('\x1b[A');
    returned.handleInput('\r');
    const reopened = await overlayAt(3);
    reopened.handleInput('\x1b[B');
    reopened.handleInput('\r');
    await done;
    expect(session.switchModel).toHaveBeenCalledWith(archive);
    expect(app.focusEditor).toHaveBeenCalledOnce();
  });

  it('puts the utility override above Auto and can reset to Auto', async () => {
    const { session, overlayAt } = harness(true);
    const done = utilityModelCommand.handler(session as never, []);
    const picker = await overlayAt(0);
    expect(view(picker)).toContain(`→ ${current} ← current`);
    expect(view(picker)).toContain(`Auto (${latest})`);
    picker.handleInput('\x1b[B');
    picker.handleInput('\r');
    await done;
    expect(session.resetUtilityModel).toHaveBeenCalledOnce();
    expect(session.setUtilityModel).not.toHaveBeenCalled();
  });

  it('puts Auto first in automatic utility mode and lets a model from More become the override', async () => {
    const { session, overlayAt } = harness();
    const done = utilityModelCommand.handler(session as never, []);
    const picker = await overlayAt(0);
    expect(view(picker)).toContain(`→ Auto (${latest})`);
    expect(view(picker)).toContain('← current');
    expect(view(picker)).toContain('More models (2)');
    picker.handleInput('\x1b[A');
    picker.handleInput('\r');
    const more = await overlayAt(1);
    more.handleInput('\x1b[B');
    more.handleInput('\r');
    await done;
    expect(session.setUtilityModel).toHaveBeenCalledWith(archive);
  });
});
