import { describe, expect, it, vi } from 'vitest';
import { DisplayPreferences } from '../../src/session/display-preferences.js';
import { DEFAULT_DISPLAY_SETTINGS, type DisplaySettings } from '../../src/config/display-settings.js';
import type { ApplyDisplayResult } from '../../src/tui/screen/tui-host.js';

function fakeApp(initial: DisplaySettings, result: ApplyDisplayResult = { applied: true }) {
  let current = { ...initial };
  return {
    getDisplaySettings: () => ({ ...current }),
    applyDisplaySettings: vi.fn((next: DisplaySettings) => {
      if (result.applied) current = { ...next };
      return result;
    }),
  };
}

describe('DisplayPreferences', () => {
  it('reports the initial settings before the TUI exists', () => {
    const prefs = new DisplayPreferences({ initial: DEFAULT_DISPLAY_SETTINGS, getApp: () => null, store: { set: vi.fn() } });
    expect(prefs.get()).toEqual(DEFAULT_DISPLAY_SETTINGS);
  });

  it('applies a change to the TUI, then saves the full settings as the default', async () => {
    const app = fakeApp(DEFAULT_DISPLAY_SETTINGS);
    const store = { set: vi.fn(async () => {}) };
    const prefs = new DisplayPreferences({ initial: DEFAULT_DISPLAY_SETTINGS, getApp: () => app, store });

    const result = await prefs.update({ mode: 'inline' });

    expect(result).toEqual({ applied: true, saved: true });
    expect(app.applyDisplaySettings).toHaveBeenCalledWith({ ...DEFAULT_DISPLAY_SETTINGS, mode: 'inline' });
    expect(store.set).toHaveBeenCalledWith('display', { ...DEFAULT_DISPLAY_SETTINGS, mode: 'inline' });
    expect(prefs.get().mode).toBe('inline');
  });

  it('does not save a change the TUI refused', async () => {
    const app = fakeApp(DEFAULT_DISPLAY_SETTINGS, { applied: false, reason: 'overlay-open' });
    const store = { set: vi.fn(async () => {}) };
    const prefs = new DisplayPreferences({ initial: DEFAULT_DISPLAY_SETTINGS, getApp: () => app, store });

    expect(await prefs.update({ mode: 'inline' })).toEqual({ applied: false, reason: 'overlay-open' });
    expect(store.set).not.toHaveBeenCalled();
    expect(prefs.get().mode).toBe('fullscreen');
  });

  it('keeps an applied change for the session when saving fails, and says so', async () => {
    const app = fakeApp(DEFAULT_DISPLAY_SETTINGS);
    const store = { set: vi.fn(async () => { throw new Error('disk full'); }) };
    const prefs = new DisplayPreferences({ initial: DEFAULT_DISPLAY_SETTINGS, getApp: () => app, store });

    expect(await prefs.update({ copyOnSelect: false })).toEqual({ applied: true, saved: false, error: 'disk full' });
    expect(prefs.get().copyOnSelect).toBe(false);
  });
});
