import { describe, expect, it, vi } from 'vitest';
import { GeneralPreferences, resolveGeneralSettings } from '../../src/session/general-preferences.js';

describe('resolveGeneralSettings', () => {
  it('defaults to a dynamic title, update checks on, and passthrough', () => {
    expect(resolveGeneralSettings({})).toEqual({ terminalTitle: 'dynamic', updateCheck: true, agentMode: 'passthrough' });
  });

  it('reads saved values and falls back on unrecognized ones', () => {
    expect(resolveGeneralSettings({ terminalTitle: 'off', updateCheck: false, agentMode: 'duplex' }))
      .toEqual({ terminalTitle: 'off', updateCheck: false, agentMode: 'duplex' });
    expect(resolveGeneralSettings({ terminalTitle: 'loud' as never, agentMode: 'triplex' as never }))
      .toEqual({ terminalTitle: 'dynamic', updateCheck: true, agentMode: 'passthrough' });
  });
});

describe('GeneralPreferences', () => {
  function prefs(store = { set: vi.fn(async () => {}) }) {
    const titleManager = { setMode: vi.fn() };
    const p = new GeneralPreferences({
      initial: { terminalTitle: 'dynamic', updateCheck: true, agentMode: 'passthrough' },
      agentModeInForce: 'duplex',
      store,
      getTitleManager: () => titleManager,
    });
    return { p, store, titleManager };
  }

  it('applies a terminal title change live and saves it', async () => {
    const { p, store, titleManager } = prefs();
    expect(await p.update('terminalTitle', 'off')).toEqual({ saved: true });
    expect(titleManager.setMode).toHaveBeenCalledWith('off');
    expect(store.set).toHaveBeenCalledWith('terminalTitle', 'off');
    expect(p.get().terminalTitle).toBe('off');
  });

  it('saves next-session settings without touching the running session', async () => {
    const { p, store, titleManager } = prefs();
    await p.update('agentMode', 'duplex');
    await p.update('updateCheck', false);
    expect(store.set).toHaveBeenCalledWith('agentMode', 'duplex');
    expect(store.set).toHaveBeenCalledWith('updateCheck', false);
    expect(titleManager.setMode).not.toHaveBeenCalled();
    expect(p.agentModeInForce()).toBe('duplex');
  });

  it('reports a failed save', async () => {
    const { p } = prefs({ set: vi.fn(async () => { throw new Error('read-only'); }) });
    expect(await p.update('updateCheck', false)).toEqual({ saved: false, error: 'read-only' });
  });
});
