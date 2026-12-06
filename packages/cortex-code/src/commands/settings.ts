/**
 * /settings: one tabbed panel for the session's preferences.
 *
 * - Display: fullscreen or inline, scrollbar, copy on select. Applies live.
 * - General: terminal title (applies live), update check and agent mode
 *   (next session). Saved as defaults in ~/.cortex/config.json.
 * - Model: provider, model, utility model, effort, context window. Each row
 *   shows the value in force and opens the same picker as its slash command,
 *   which owns applying and remembering the choice.
 */

import type { SettingItem } from '@earendil-works/pi-tui';
import {
  DISPLAY_MODES,
  SCROLLBAR_VISIBILITIES,
  isDisplayMode,
  isScrollbarVisibility,
  type DisplaySettings,
} from '../config/display-settings.js';
import type { DisplayUpdateResult } from '../session/display-preferences.js';
import {
  AGENT_MODES,
  TERMINAL_TITLE_MODES,
  type GeneralSettings,
  type GeneralUpdateResult,
} from '../session/general-preferences.js';
import { OverlayBox } from '../tui/overlay-box.js';
import { SettingsPanel, type SettingsTab } from '../tui/settings-panel.js';
import { settingsPanelTheme } from '../tui/theme.js';
import { contextWindowCommand } from './context-window.js';
import { effortCommand } from './effort.js';
import { modelCommand, providerCommand, utilityModelCommand } from './model.js';
import type { Command, CommandSession } from './index.js';

const ON_OFF = ['on', 'off'];
const onOff = (value: boolean) => (value ? 'on' : 'off');

// ---------------------------------------------------------------------------
// Display tab
// ---------------------------------------------------------------------------

export function buildDisplayItems(settings: DisplaySettings): SettingItem[] {
  return [
    {
      id: 'mode',
      label: 'Display',
      description: 'fullscreen: Cortex Code scrolls the conversation itself, with mouse, search and a pinned editor. '
        + 'inline: output goes to your terminal\'s scrollback.',
      currentValue: settings.mode,
      values: [...DISPLAY_MODES],
    },
    {
      id: 'scrollbar',
      label: 'Scrollbar',
      description: 'Fullscreen only. auto shows the scrollbar while you scroll.',
      currentValue: settings.scrollbar,
      values: [...SCROLLBAR_VISIBILITIES],
    },
    {
      id: 'copyOnSelect',
      label: 'Copy on select',
      description: 'Fullscreen only. Copy a mouse selection to the clipboard when you release the button.',
      currentValue: onOff(settings.copyOnSelect),
      values: ON_OFF,
    },
  ];
}

/** Map one Display change to a settings patch. Unknown ids or values yield null. */
export function displayPatch(id: string, value: string): Partial<DisplaySettings> | null {
  switch (id) {
    case 'mode':
      return isDisplayMode(value) ? { mode: value } : null;
    case 'scrollbar':
      return isScrollbarVisibility(value) ? { scrollbar: value } : null;
    case 'copyOnSelect':
      return ON_OFF.includes(value) ? { copyOnSelect: value === 'on' } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// General tab
// ---------------------------------------------------------------------------

export function buildGeneralItems(settings: GeneralSettings, agentModeInForce: string): SettingItem[] {
  return [
    {
      id: 'terminalTitle',
      label: 'Terminal title',
      description: 'dynamic names the tab after what you are working on; static uses the folder name; '
        + 'off leaves the tab alone. Applies now.',
      currentValue: settings.terminalTitle,
      values: [...TERMINAL_TITLE_MODES],
    },
    {
      id: 'updateCheck',
      label: 'Update check',
      description: 'Check npm for a newer Cortex Code at startup. Takes effect next session.',
      currentValue: onOff(settings.updateCheck),
      values: ON_OFF,
    },
    {
      id: 'agentMode',
      label: 'Agent mode',
      description: 'duplex puts a fast talker in front of the reasoner, so you can ask or correct while it works. '
        + `Takes effect next session (this session: ${agentModeInForce}).`,
      currentValue: settings.agentMode,
      values: [...AGENT_MODES],
    },
  ];
}

type GeneralPatch = { [K in keyof GeneralSettings]: { key: K; value: GeneralSettings[K] } }[keyof GeneralSettings];

/** Map one General change to the key and typed value to save. Unknown input yields null. */
export function generalPatch(id: string, value: string): GeneralPatch | null {
  switch (id) {
    case 'terminalTitle':
      return (TERMINAL_TITLE_MODES as readonly string[]).includes(value)
        ? { key: 'terminalTitle', value: value as GeneralSettings['terminalTitle'] }
        : null;
    case 'updateCheck':
      return ON_OFF.includes(value) ? { key: 'updateCheck', value: value === 'on' } : null;
    case 'agentMode':
      return (AGENT_MODES as readonly string[]).includes(value)
        ? { key: 'agentMode', value: value as GeneralSettings['agentMode'] }
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Model tab
// ---------------------------------------------------------------------------

/** Model rows open the picker for the slash command of the same name. */
const MODEL_ROW_COMMANDS: Record<string, Command> = {
  provider: providerCommand,
  model: modelCommand,
  utilityModel: utilityModelCommand,
  effort: effortCommand,
  contextWindow: contextWindowCommand,
};

type ModelSession = Pick<CommandSession, 'getAgent' | 'getProvider' | 'getModelId' | 'getEffectiveEffort'>;

/**
 * Each row has exactly one value, the one in force, so Enter "changes" it to
 * itself: the panel treats that as opening the row's picker.
 */
export function buildModelItems(session: ModelSession): SettingItem[] {
  const agent = session.getAgent();
  const row = (id: string, label: string, value: string, description: string): SettingItem => ({
    id, label, description, currentValue: value, values: [value],
  });
  const utility = agent?.getUtilityModel();
  const contextWindow = agent
    ? `${formatTokens(agent.effectiveContextWindow)} of ${formatTokens(agent.modelContextWindow)}`
      + (agent.contextWindowLimit === null ? ' (default)' : '')
    : 'default';
  return [
    row('provider', 'Provider', session.getProvider(), 'Switch provider and model. Opens the /provider picker.'),
    row('model', 'Model', session.getModelId(), 'Switch the primary model. Opens the /model picker.'),
    row(
      'utilityModel',
      'Utility model',
      utility ? (agent!.isUtilityModelOverridden() ? utility.modelId : `auto (${utility.modelId})`) : 'auto',
      'The cheap model for titles and background work. Opens the /utility-model picker.',
    ),
    row('effort', 'Effort', session.getEffectiveEffort(), 'Thinking effort. Opens the /effort picker.'),
    row(
      'contextWindow',
      'Context window',
      contextWindow,
      'Cap how much of the model\'s context window the session uses. Opens the /context-window picker.',
    ),
  ];
}

function formatTokens(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export const settingsCommand: Command = {
  name: 'settings',
  description: 'Settings: display, general preferences, and model (/settings <tab> opens that tab)',
  handler: (session, args) => {
    const app = session.getApp();
    if (!app) return;
    const display = session.getDisplayPreferences();
    const general = session.getGeneralPreferences();

    let handle: { hide(): void } | null = null;
    const close = () => {
      handle?.hide();
      handle = null;
      app.focusEditor();
    };

    const tabs: SettingsTab[] = [
      {
        id: 'display',
        label: 'Display',
        items: buildDisplayItems(display.get()),
        onChange: (id, value) => {
          const patch = displayPatch(id, value);
          if (!patch) return;
          // A mode switch moves every component to a new screen, and an open
          // dialog cannot move with it, so the panel closes first.
          if (patch.mode !== undefined) close();
          void display.update(patch).then((result) => {
            reportDisplayUpdate(session, result);
            if (!result.applied) {
              const shown = buildDisplayItems(display.get()).find((item) => item.id === id);
              if (shown) panel.updateValue('display', id, shown.currentValue);
            }
          });
        },
      },
      {
        id: 'general',
        label: 'General',
        items: buildGeneralItems(general.get(), general.agentModeInForce()),
        onChange: (id, value) => {
          const patch = generalPatch(id, value);
          if (!patch) return;
          void general.update(patch.key, patch.value).then((result) => reportSaveFailure(session, result));
        },
      },
      {
        id: 'model',
        label: 'Model',
        items: buildModelItems(session),
        onChange: (id) => {
          const command = MODEL_ROW_COMMANDS[id];
          if (!command) return;
          close();
          void command.handler(session, []);
        },
      },
    ];

    const panel = new SettingsPanel(tabs, settingsPanelTheme, close);
    // "/settings general": the footer's duplex badge opens where agent mode lives.
    if (args[0]) panel.selectTab(args[0].toLowerCase());
    const overlayBox = new OverlayBox(panel, 'Settings');
    overlayBox.setActiveChild(panel);
    handle = app.tui.showOverlay(overlayBox, { anchor: 'center', width: '70%', minWidth: 56 });
  },
};

function reportDisplayUpdate(session: Pick<CommandSession, 'getApp'>, result: DisplayUpdateResult): void {
  if (!result.applied) {
    session.getApp()?.transcript.addNotification('Settings', 'Close the open dialog before changing the display mode.', {
      severity: 'warning',
    });
  } else {
    reportSaveFailure(session, result);
  }
}

function reportSaveFailure(session: Pick<CommandSession, 'getApp'>, result: GeneralUpdateResult): void {
  if (result.saved) return;
  session.getApp()?.transcript.addNotification('Settings not saved', `Applied for this session only. ${result.error}`, {
    severity: 'warning',
  });
}
