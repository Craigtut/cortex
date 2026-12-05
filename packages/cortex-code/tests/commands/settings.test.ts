import { describe, expect, it, vi } from 'vitest';
import { buildSettingItems, settingPatch, settingsCommand } from '../../src/commands/settings.js';
import { DEFAULT_DISPLAY_SETTINGS } from '../../src/config/display-settings.js';

describe('settings menu items', () => {
  it('shows the settings in force', () => {
    const items = buildSettingItems({ mode: 'inline', scrollbar: 'always', copyOnSelect: false });
    expect(items.map((item) => [item.id, item.currentValue])).toEqual([
      ['mode', 'inline'],
      ['scrollbar', 'always'],
      ['copyOnSelect', 'off'],
    ]);
  });

  it('maps each menu change to a settings patch', () => {
    expect(settingPatch('mode', 'inline')).toEqual({ mode: 'inline' });
    expect(settingPatch('scrollbar', 'hidden')).toEqual({ scrollbar: 'hidden' });
    expect(settingPatch('copyOnSelect', 'off')).toEqual({ copyOnSelect: false });
    expect(settingPatch('copyOnSelect', 'on')).toEqual({ copyOnSelect: true });
  });

  it('ignores ids and values it does not know', () => {
    expect(settingPatch('mode', 'tiny')).toBeNull();
    expect(settingPatch('theme', 'dark')).toBeNull();
  });
});

describe('/settings', () => {
  function session() {
    const hide = vi.fn();
    const overlays: unknown[] = [];
    const update = vi.fn(async () => ({ applied: true as const, saved: true as const }));
    const app = {
      tui: { showOverlay: vi.fn((component: unknown) => { overlays.push(component); return { hide }; }) },
      focusEditor: vi.fn(),
      transcript: { addNotification: vi.fn() },
    };
    const s = {
      getApp: () => app,
      getDisplayPreferences: () => ({ get: () => ({ ...DEFAULT_DISPLAY_SETTINGS }), update }),
    };
    return { s, app, hide, overlays, update };
  }

  /** Press keys on the open settings overlay, as the TUI would. */
  function press(overlay: unknown, ...keys: string[]): void {
    for (const key of keys) (overlay as { handleInput(data: string): void }).handleInput(key);
  }

  it('closes the menu before switching display mode, then applies it', async () => {
    const { s, app, hide, overlays, update } = session();
    await settingsCommand.handler(s as never, []);
    expect(overlays).toHaveLength(1);

    // First row is Display; Enter cycles fullscreen -> inline.
    press(overlays[0], '\r');
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ mode: 'inline' }));
    expect(hide).toHaveBeenCalled();
    expect(app.focusEditor).toHaveBeenCalled();
  });

  it('keeps the menu open for options that apply in place', async () => {
    const { s, hide, overlays, update } = session();
    await settingsCommand.handler(s as never, []);

    // Down to Scrollbar; Enter cycles auto -> always.
    press(overlays[0], '\x1b[B', '\r');
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ scrollbar: 'always' }));
    expect(hide).not.toHaveBeenCalled();
  });
});
