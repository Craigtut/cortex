/**
 * The General settings tab: terminal title, update check, agent mode.
 *
 * Each value shown is the saved default, which is what a change writes. The
 * terminal title also applies to the running session. The other two are read
 * once at startup (the update check runs before the TUI exists; the agent is
 * built in its mode), so a change takes effect next session and the menu says
 * so. The agent mode actually in force can differ from the saved default (the
 * --duplex flag), so it is reported separately.
 */

import type { CortexAgentMode } from '@animus-labs/cortex';
import type { CortexCodeConfig } from '../config/config.js';
import type { UserConfigStore } from '../config/user-config-store.js';
import type { TerminalTitleMode, TitleManager } from '../terminal/title-manager.js';

export interface GeneralSettings {
  terminalTitle: TerminalTitleMode;
  updateCheck: boolean;
  agentMode: CortexAgentMode;
}

export const TERMINAL_TITLE_MODES: readonly TerminalTitleMode[] = ['dynamic', 'static', 'off'];
export const AGENT_MODES: readonly CortexAgentMode[] = ['passthrough', 'duplex'];

/** The saved defaults, with unrecognized hand-edited values read as the default. */
export function resolveGeneralSettings(config: CortexCodeConfig): GeneralSettings {
  return {
    terminalTitle: TERMINAL_TITLE_MODES.includes(config.terminalTitle as TerminalTitleMode)
      ? config.terminalTitle!
      : 'dynamic',
    updateCheck: config.updateCheck !== false,
    agentMode: config.agentMode === 'duplex' ? 'duplex' : 'passthrough',
  };
}

export type GeneralUpdateResult = { saved: true } | { saved: false; error: string };

export interface GeneralPreferencesDeps {
  initial: GeneralSettings;
  /** The agent mode this session runs, which may differ from the saved default. */
  agentModeInForce: CortexAgentMode;
  store: Pick<UserConfigStore, 'set'>;
  getTitleManager: () => Pick<TitleManager, 'setMode'> | null;
}

export class GeneralPreferences {
  private settings: GeneralSettings;

  constructor(private readonly deps: GeneralPreferencesDeps) {
    this.settings = { ...deps.initial };
  }

  get(): GeneralSettings {
    return { ...this.settings };
  }

  agentModeInForce(): CortexAgentMode {
    return this.deps.agentModeInForce;
  }

  /**
   * Save one change as the default. The terminal title applies right away
   * even if saving fails, so the session matches what the user picked.
   */
  async update<K extends keyof GeneralSettings>(key: K, value: GeneralSettings[K]): Promise<GeneralUpdateResult> {
    this.settings = { ...this.settings, [key]: value };
    if (key === 'terminalTitle') {
      this.deps.getTitleManager()?.setMode(value as TerminalTitleMode);
    }
    try {
      await this.deps.store.set(key, value);
      return { saved: true };
    } catch (error) {
      return { saved: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
