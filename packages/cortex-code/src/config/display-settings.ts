/**
 * Display settings: how the TUI presents the session in the terminal.
 *
 * - `fullscreen` (default): the alternate screen. Cortex Code owns the whole
 *   viewport, scrolls the transcript itself (wheel, PageUp/PageDown, search),
 *   and keeps the editor and footer pinned to the bottom.
 * - `inline`: the main screen. Output flows into the terminal's own
 *   scrollback, and the terminal owns scrolling, selection and search.
 *
 * These are user-scope preferences about the user's terminal, so they are read
 * from the global config only (see loadConfig) and written by /settings.
 */

export type DisplayMode = 'fullscreen' | 'inline';
export type ScrollbarVisibility = 'auto' | 'always' | 'hidden';

/** The `display` block of ~/.cortex/config.json, as written by hand or by /settings. */
export interface DisplayConfig {
  /** Default: 'fullscreen'. */
  mode?: DisplayMode;
  /** Fullscreen transcript scrollbar. Default: 'auto' (shown while scrolling). */
  scrollbar?: ScrollbarVisibility;
  /** Fullscreen: copy a mouse selection to the clipboard on release. Default: true. */
  copyOnSelect?: boolean;
}

/** Fully resolved display settings: every field decided. */
export interface DisplaySettings {
  mode: DisplayMode;
  scrollbar: ScrollbarVisibility;
  copyOnSelect: boolean;
}

export const DISPLAY_MODES: readonly DisplayMode[] = ['fullscreen', 'inline'];
export const SCROLLBAR_VISIBILITIES: readonly ScrollbarVisibility[] = ['auto', 'always', 'hidden'];

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
  mode: 'fullscreen',
  scrollbar: 'auto',
  copyOnSelect: true,
};

export function isDisplayMode(value: unknown): value is DisplayMode {
  return typeof value === 'string' && (DISPLAY_MODES as readonly string[]).includes(value);
}

export function isScrollbarVisibility(value: unknown): value is ScrollbarVisibility {
  return typeof value === 'string' && (SCROLLBAR_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * Resolve the settings one session starts with: the `--fullscreen` /
 * `--inline` flag for the mode, else the config, else the defaults.
 *
 * Total by construction, like resolveAgentMode: a hand-edited config with an
 * unrecognized value falls back to the default rather than failing startup.
 */
export function resolveDisplaySettings(
  configured: DisplayConfig | undefined,
  modeFlag?: DisplayMode,
): DisplaySettings {
  return {
    mode: modeFlag ?? (isDisplayMode(configured?.mode) ? configured.mode : DEFAULT_DISPLAY_SETTINGS.mode),
    scrollbar: isScrollbarVisibility(configured?.scrollbar)
      ? configured.scrollbar
      : DEFAULT_DISPLAY_SETTINGS.scrollbar,
    copyOnSelect: typeof configured?.copyOnSelect === 'boolean'
      ? configured.copyOnSelect
      : DEFAULT_DISPLAY_SETTINGS.copyOnSelect,
  };
}
