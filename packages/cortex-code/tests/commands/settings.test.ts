import { describe, expect, it, vi } from 'vitest';
import {
  buildDisplayItems,
  buildGeneralItems,
  buildModelItems,
  displayPatch,
  generalPatch,
  settingsCommand,
} from '../../src/commands/settings.js';
import { DEFAULT_DISPLAY_SETTINGS } from '../../src/config/display-settings.js';

const { modelHandler } = vi.hoisted(() => ({ modelHandler: vi.fn() }));
vi.mock('../../src/commands/model.js', () => ({
  modelCommand: { name: 'model', description: '', handler: modelHandler },
  providerCommand: { name: 'provider', description: '', handler: vi.fn() },
  utilityModelCommand: { name: 'utility-model', description: '', handler: vi.fn() },
}));

describe('Display tab', () => {
  it('shows the settings in force', () => {
    const items = buildDisplayItems({ mode: 'inline', scrollbar: 'always', copyOnSelect: false });
    expect(items.map((item) => [item.id, item.currentValue])).toEqual([
      ['mode', 'inline'],
      ['scrollbar', 'always'],
      ['copyOnSelect', 'off'],
    ]);
  });

  it('maps each change to a settings patch and ignores unknown input', () => {
    expect(displayPatch('mode', 'inline')).toEqual({ mode: 'inline' });
    expect(displayPatch('scrollbar', 'hidden')).toEqual({ scrollbar: 'hidden' });
    expect(displayPatch('copyOnSelect', 'off')).toEqual({ copyOnSelect: false });
    expect(displayPatch('mode', 'tiny')).toBeNull();
    expect(displayPatch('theme', 'dark')).toBeNull();
  });
});

describe('General tab', () => {
  it('shows the saved defaults and names the agent mode in force', () => {
    const items = buildGeneralItems({ terminalTitle: 'static', updateCheck: false, agentMode: 'duplex' }, 'passthrough');
    expect(items.map((item) => [item.id, item.currentValue])).toEqual([
      ['terminalTitle', 'static'],
      ['updateCheck', 'off'],
      ['agentMode', 'duplex'],
    ]);
    expect(items[2]!.description).toContain('this session: passthrough');
  });

  it('maps each change to a typed value and ignores unknown input', () => {
    expect(generalPatch('terminalTitle', 'off')).toEqual({ key: 'terminalTitle', value: 'off' });
    expect(generalPatch('updateCheck', 'off')).toEqual({ key: 'updateCheck', value: false });
    expect(generalPatch('agentMode', 'duplex')).toEqual({ key: 'agentMode', value: 'duplex' });
    expect(generalPatch('agentMode', 'triplex')).toBeNull();
  });
});

describe('Model tab', () => {
  it('shows the values in force, each as the row\'s only value', () => {
    const agent = {
      getUtilityModel: () => ({ modelId: 'small-1' }),
      isUtilityModelOverridden: () => false,
      contextWindowLimit: 100_000,
      effectiveContextWindow: 100_000,
      modelContextWindow: 200_000,
    };
    const items = buildModelItems({
      getAgent: () => agent as never,
      getProvider: () => 'anthropic',
      getModelId: () => 'big-1',
      getEffectiveEffort: () => 'high',
    });
    expect(items.map((item) => [item.id, item.currentValue])).toEqual([
      ['provider', 'anthropic'],
      ['model', 'big-1'],
      ['utilityModel', 'auto (small-1)'],
      ['effort', 'high'],
      ['contextWindow', '100k of 200k'],
    ]);
    for (const item of items) expect(item.values).toEqual([item.currentValue]);
  });

  it('shows the effective default budget on a large model', () => {
    const agent = {
      getUtilityModel: () => ({ modelId: 'small-1' }),
      isUtilityModelOverridden: () => false,
      contextWindowLimit: null,
      effectiveContextWindow: 500_000,
      modelContextWindow: 1_000_000,
    };
    const items = buildModelItems({
      getAgent: () => agent as never,
      getProvider: () => 'anthropic',
      getModelId: () => 'big-1',
      getEffectiveEffort: () => 'high',
    });
    expect(items.find(item => item.id === 'contextWindow')?.currentValue).toBe('500k of 1000k (default)');
  });
});

describe('/settings', () => {
  function session() {
    const hide = vi.fn();
    const overlays: unknown[] = [];
    const displayUpdate = vi.fn(async () => ({ applied: true as const, saved: true as const }));
    const generalUpdate = vi.fn(async () => ({ saved: true as const }));
    const app = {
      tui: { showOverlay: vi.fn((component: unknown) => { overlays.push(component); return { hide }; }) },
      focusEditor: vi.fn(),
      transcript: { addNotification: vi.fn() },
    };
    const s = {
      getApp: () => app,
      getAgent: () => null,
      getProvider: () => 'anthropic',
      getModelId: () => 'big-1',
      getEffectiveEffort: () => 'high',
      getDisplayPreferences: () => ({ get: () => ({ ...DEFAULT_DISPLAY_SETTINGS }), update: displayUpdate }),
      getGeneralPreferences: () => ({
        get: () => ({ terminalTitle: 'dynamic', updateCheck: true, agentMode: 'passthrough' }),
        agentModeInForce: () => 'passthrough',
        update: generalUpdate,
      }),
    };
    return { s, app, hide, overlays, displayUpdate, generalUpdate };
  }

  /** Press keys on the open settings overlay, as the TUI would. */
  function press(overlay: unknown, ...keys: string[]): void {
    for (const key of keys) (overlay as { handleInput(data: string): void }).handleInput(key);
  }

  const DOWN = '\x1b[B';
  const TAB = '\t';

  it('closes the panel before switching display mode, then applies it', async () => {
    const { s, app, hide, overlays, displayUpdate } = session();
    await settingsCommand.handler(s as never, []);

    // Display tab, first row; Enter cycles fullscreen -> inline.
    press(overlays[0], '\r');
    await vi.waitFor(() => expect(displayUpdate).toHaveBeenCalledWith({ mode: 'inline' }));
    expect(hide).toHaveBeenCalled();
    expect(app.focusEditor).toHaveBeenCalled();
  });

  it('keeps the panel open for options that apply in place', async () => {
    const { s, hide, overlays, displayUpdate } = session();
    await settingsCommand.handler(s as never, []);

    press(overlays[0], DOWN, '\r');
    await vi.waitFor(() => expect(displayUpdate).toHaveBeenCalledWith({ scrollbar: 'always' }));
    expect(hide).not.toHaveBeenCalled();
  });

  it('saves a General change from the second tab', async () => {
    const { s, overlays, generalUpdate } = session();
    await settingsCommand.handler(s as never, []);

    // Tab to General; Enter on Terminal title cycles dynamic -> static.
    press(overlays[0], TAB, '\r');
    await vi.waitFor(() => expect(generalUpdate).toHaveBeenCalledWith('terminalTitle', 'static'));
  });

  it('opens on a named tab: /settings general', async () => {
    const { s, overlays, generalUpdate } = session();
    await settingsCommand.handler(s as never, ['general']);

    // No Tab press: Enter lands on General's first row (Terminal title).
    press(overlays[0], '\r');
    await vi.waitFor(() => expect(generalUpdate).toHaveBeenCalledWith('terminalTitle', 'static'));
  });

  it('opens the existing picker from a Model row and closes the panel', async () => {
    const { s, hide, overlays } = session();
    await settingsCommand.handler(s as never, []);

    // Tab twice to Model; Down to Model (second row); Enter opens /model.
    press(overlays[0], TAB, TAB, DOWN, '\r');
    expect(hide).toHaveBeenCalled();
    expect(modelHandler).toHaveBeenCalledWith(s, []);
  });
});
