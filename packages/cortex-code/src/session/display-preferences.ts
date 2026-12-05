/**
 * The session's display settings: what is in force, applying a change to the
 * live TUI, and saving it as the user's default.
 *
 * Apply comes first and save second. A change the TUI refused (a dialog is
 * open) is not saved, so the saved default never names a mode the user did
 * not actually get. A change that applied but could not be saved still holds
 * for this session, and the caller is told so it can say the default did not
 * change.
 */

import type { DisplaySettings } from '../config/display-settings.js';
import type { UserConfigStore } from '../config/user-config-store.js';
import type { App } from '../tui/app.js';

export type DisplayUpdateResult =
  | { applied: true; saved: true }
  | { applied: true; saved: false; error: string }
  | { applied: false; reason: 'overlay-open' };

export interface DisplayPreferencesDeps {
  initial: DisplaySettings;
  getApp: () => Pick<App, 'getDisplaySettings' | 'applyDisplaySettings'> | null;
  store: Pick<UserConfigStore, 'set'>;
}

export class DisplayPreferences {
  constructor(private readonly deps: DisplayPreferencesDeps) {}

  /** The settings in force: the live TUI's once it exists. */
  get(): DisplaySettings {
    return this.deps.getApp()?.getDisplaySettings() ?? { ...this.deps.initial };
  }

  async update(patch: Partial<DisplaySettings>): Promise<DisplayUpdateResult> {
    const next: DisplaySettings = { ...this.get(), ...patch };
    const app = this.deps.getApp();
    if (app) {
      const result = app.applyDisplaySettings(next);
      if (!result.applied) return result;
    }
    try {
      await this.deps.store.set('display', next);
      return { applied: true, saved: true };
    } catch (error) {
      return { applied: true, saved: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
