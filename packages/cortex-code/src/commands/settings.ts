import { SettingsList, type SettingItem } from '@earendil-works/pi-tui';
import {
  DISPLAY_MODES,
  SCROLLBAR_VISIBILITIES,
  isDisplayMode,
  isScrollbarVisibility,
  type DisplaySettings,
} from '../config/display-settings.js';
import type { DisplayUpdateResult } from '../session/display-preferences.js';
import { OverlayBox } from '../tui/overlay-box.js';
import { settingsListTheme } from '../tui/theme.js';
import type { Command, CommandSession } from './index.js';

const ON_OFF = ['on', 'off'];

/**
 * The settings menu. Each change applies immediately and becomes the default
 * for future sessions (saved to ~/.cortex/config.json).
 */
export function buildSettingItems(settings: DisplaySettings): SettingItem[] {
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
      currentValue: settings.copyOnSelect ? 'on' : 'off',
      values: ON_OFF,
    },
  ];
}

/** Map one menu change to a settings patch. Unknown ids or values yield null. */
export function settingPatch(id: string, value: string): Partial<DisplaySettings> | null {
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

export const settingsCommand: Command = {
  name: 'settings',
  description: 'Change display settings (fullscreen or inline, scrollbar, copy on select)',
  handler: (session) => {
    const app = session.getApp();
    if (!app) return;
    const preferences = session.getDisplayPreferences();
    const items = buildSettingItems(preferences.get());

    let handle: { hide(): void } | null = null;
    const close = () => {
      handle?.hide();
      handle = null;
      app.focusEditor();
    };

    const list = new SettingsList(items, items.length, settingsListTheme, (id, value) => {
      const patch = settingPatch(id, value);
      if (!patch) return;
      // A mode switch moves every component to a new screen, and an open
      // dialog cannot move with it, so the menu closes first.
      if (patch.mode !== undefined) close();
      void preferences.update(patch).then((result) => {
        reportUpdate(session, result);
        if (!result.applied) list.updateValue(id, currentValue(id, preferences.get()));
      });
    }, close);

    const overlayBox = new OverlayBox(list, 'Settings');
    overlayBox.setActiveChild(list);
    handle = app.tui.showOverlay(overlayBox, {
      anchor: 'center',
      width: '70%',
      minWidth: 50,
    });
  },
};

function currentValue(id: string, settings: DisplaySettings): string {
  if (id === 'mode') return settings.mode;
  if (id === 'scrollbar') return settings.scrollbar;
  return settings.copyOnSelect ? 'on' : 'off';
}

function reportUpdate(session: Pick<CommandSession, 'getApp'>, result: DisplayUpdateResult): void {
  const transcript = session.getApp()?.transcript;
  if (!transcript) return;
  if (!result.applied) {
    transcript.addNotification('Settings', 'Close the open dialog before changing the display mode.', {
      severity: 'warning',
    });
  } else if (!result.saved) {
    transcript.addNotification('Settings not saved', `Applied for this session only. ${result.error}`, {
      severity: 'warning',
    });
  }
}
