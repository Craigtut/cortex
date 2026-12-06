/**
 * Owns the live pi-tui screen: which one runs, mounting the chat layout on
 * it, switching display modes mid-session, and what is left in the terminal
 * when the session ends.
 *
 * The rest of the TUI talks to `tui`, a stable reference that follows the
 * live screen, so nothing outside this module changes when the mode does.
 */

import type { Terminal, TUI, TuiMainScreenRenderState } from '@earendil-works/pi-tui';
import type { DisplayMode, DisplaySettings } from '../../config/display-settings.js';
import type { FreezeDiagnostics } from '../../diagnostics/freeze.js';
import { createChatLayout, type ChatLayout, type ChatRegions } from './chat-layout.js';
import type { HoverTracker } from '../pointer-hover.js';
import { RenderGuard } from './render-guard.js';
import { createScreen, FullscreenScreen, InlineScreen, type Screen } from './screens.js';
import { createTuiReference } from './tui-reference.js';

export type ApplyDisplayResult =
  | { applied: true }
  /** A dialog is open on the current screen; it cannot move to a new one. */
  | { applied: false; reason: 'overlay-open' };

export interface TuiHostOptions {
  terminal: Terminal;
  settings: DisplaySettings;
  diagnostics?: FreezeDiagnostics | undefined;
  /** Shared hover owner for fullscreen's clickable parts. */
  hover: HoverTracker;
}

export class TuiHost {
  /** The TUI every component holds. Always forwards to the live screen. */
  readonly tui: TUI;
  readonly terminal: Terminal;

  private readonly guard: RenderGuard;
  private settings: DisplaySettings;
  private screen: Screen;
  private layout: ChatLayout | null = null;
  /**
   * The inline screen's diff state from before a switch to fullscreen. The
   * main buffer comes back unchanged when fullscreen exits, so restoring this
   * lets inline mode continue below what it already drew instead of printing
   * the whole conversation a second time.
   */
  private inlineRenderState: TuiMainScreenRenderState | undefined;
  private started = false;
  private stopped = false;

  private readonly hover: HoverTracker;

  constructor(options: TuiHostOptions) {
    this.terminal = options.terminal;
    this.hover = options.hover;
    this.settings = { ...options.settings };
    this.guard = new RenderGuard(options.diagnostics);
    this.screen = createScreen(this.settings.mode, this.terminal, this.guard, this.settings);
    this.tui = createTuiReference(() => this.screen);
  }

  get mode(): DisplayMode {
    return this.settings.mode;
  }

  getSettings(): DisplaySettings {
    return { ...this.settings };
  }

  /**
   * Mount the chat regions. Separate from construction because the regions'
   * components (the editor in particular) are built with `tui`.
   */
  mount(regions: ChatRegions): void {
    this.layout = createChatLayout(regions, this.settings.scrollbar, this.hover);
    this.mountOn(this.screen);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.screen.start();
  }

  /**
   * Restore the terminal. Fullscreen leaves the alternate screen and prints
   * the transcript to the main screen, so the conversation stays in the
   * terminal's scrollback after exit. Idempotent.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    // Put the pointer cursor back before the terminal is handed back.
    this.hover.release();
    if (this.screen instanceof FullscreenScreen && this.layout) {
      this.screen.setLayoutRoot(this.layout.exitDocument);
    }
    this.screen.stop();
  }

  /** Log the next frame, tagged with why it was wanted (freeze diagnostics). */
  traceNextRender(reason: string): void {
    this.guard.trace(reason);
  }

  /** The transcript was replaced wholesale (/clear, resume): drop selection and follow the end. */
  onTranscriptReplaced(): void {
    if (this.screen instanceof FullscreenScreen) {
      this.screen.resetTextSelection();
      this.screen.scrollToBottom();
    }
  }

  /** Apply new display settings live, switching screens if the mode changed. */
  apply(next: DisplaySettings): ApplyDisplayResult {
    if (next.mode !== this.settings.mode && this.screen.hasOverlayEntries) {
      return { applied: false, reason: 'overlay-open' };
    }
    const modeChanged = next.mode !== this.settings.mode;
    this.settings = { ...next };
    if (modeChanged) this.switchScreen();

    this.layout?.transcriptView.setScrollbar(this.settings.scrollbar);
    if (this.screen instanceof FullscreenScreen) {
      this.screen.setCopyOnSelect(this.settings.copyOnSelect);
    }
    this.screen.requestRender();
    return { applied: true };
  }

  private switchScreen(): void {
    // The hovered part and the pointer cursor belong to the screen going away.
    this.hover.release();
    const previous = this.screen;
    const focus = previous.getFocusedComponent();
    if (previous instanceof InlineScreen) {
      this.inlineRenderState = previous.captureRenderState();
    }
    if (this.started) previous.stop({ preserveScreen: true });
    previous.setFocus(null);
    this.unmountFrom(previous);

    const next = createScreen(this.settings.mode, this.terminal, this.guard, this.settings);
    if (next instanceof InlineScreen && this.inlineRenderState) {
      next.restoreRenderState(this.inlineRenderState);
    }
    this.screen = next;
    this.mountOn(next);
    next.invalidate();
    next.setFocus(focus);
    if (this.started && !this.stopped) next.start();
  }

  private mountOn(screen: Screen): void {
    if (!this.layout) return;
    if (screen instanceof FullscreenScreen) {
      screen.setLayoutRoot(this.layout.fullscreen);
    } else {
      for (const component of this.layout.inline) screen.addChild(component);
    }
  }

  private unmountFrom(screen: Screen): void {
    if (screen instanceof FullscreenScreen) {
      screen.setLayoutRoot(undefined);
    } else {
      screen.clear();
    }
  }
}
