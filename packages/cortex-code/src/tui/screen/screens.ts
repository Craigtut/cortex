/**
 * The two pi-tui screens Cortex Code runs on, one per display mode.
 *
 * Each is a thin subclass that routes its frames through the shared
 * RenderGuard. Everything about what is drawn lives in the component tree;
 * everything about where it goes lives in chat-layout.ts. This file only
 * picks and configures the screen.
 */

import {
  TuiAltScreen,
  TuiMainScreen,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type Terminal,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui';
import type { DisplayMode, DisplaySettings } from '../../config/display-settings.js';
import { copyToClipboard } from '../../terminal/clipboard.js';
import { openExternalUrl } from '../../terminal/open-url.js';
import { fullscreenTheme } from '../theme.js';
import { log } from '../../logger.js';
import type { RenderGuard } from './render-guard.js';

export type Screen = InlineScreen | FullscreenScreen;

type OverlayComponent = Component & { dismissOverlay?: () => void };

interface FullscreenOverlay {
  component: OverlayComponent;
  handle: OverlayHandle;
  nonCapturing: boolean;
  order: number;
}

/** Main-screen renderer: output flows into the terminal's own scrollback. */
export class InlineScreen extends TuiMainScreen {
  constructor(terminal: Terminal, private readonly guard: RenderGuard) {
    super(terminal);
    this.suppressHardwareCursorMoves();
  }

  override requestRender(force = false): void {
    this.guard.requested(force);
    super.requestRender(force);
  }

  protected override doRender(): void {
    this.guard.run(
      () => super.doRender(),
      () => this.resetRenderState(),
      () => ({ mode: 'inline', columns: this.terminal.columns, rows: this.terminal.rows,
        renderedLines: this.captureRenderState().previousLines.length }),
    );
  }

  /**
   * pi-tui moves the hardware cursor to the focused editor after every frame,
   * including spinner ticks. On the main screen that snaps the terminal back
   * to the bottom while the user is reading scrollback. Cortex Code draws its
   * own cursor inside the editor, so the move is replaced with a hide.
   * The method is private in pi-tui; if it disappears this warns instead of
   * failing, and the only loss is the scroll pinning described above.
   */
  private suppressHardwareCursorMoves(): void {
    const self = this as unknown as Record<string, unknown>;
    if (typeof self['positionHardwareCursor'] !== 'function') {
      log.warn('[TUI] pi-tui has no positionHardwareCursor; inline cursor suppression not installed');
      return;
    }
    self['positionHardwareCursor'] = () => this.terminal.hideCursor();
  }
}

/** Alternate-screen renderer: Cortex Code owns the viewport and its scrolling. */
export class FullscreenScreen extends TuiAltScreen {
  private readonly overlays = new Set<FullscreenOverlay>();
  private overlayOrder = 0;

  constructor(terminal: Terminal, private readonly guard: RenderGuard, settings: DisplaySettings) {
    super(terminal, false, undefined, {
      mouse: true,
      wheelScrollLines: 'auto',
      copyOnSelect: settings.copyOnSelect,
      copySelection: (text) => copyToClipboard(text, (data) => terminal.write(data)),
      openUrl: (url) => {
        openExternalUrl(url).catch((error: unknown) => {
          log.debug('[TUI] could not open link', { error: error instanceof Error ? error.message : String(error) });
        });
      },
      searchMatchStyle: fullscreenTheme.searchMatch,
      searchCurrentMatchStyle: fullscreenTheme.searchCurrentMatch,
      searchNavigationButtonStyle: fullscreenTheme.searchNavigationButton,
      scrollToEndIndicator: () => fullscreenTheme.scrollToEnd(' ↓ Jump to latest · Ctrl+End '),
    });
  }

  override requestRender(force = false): void {
    this.guard.requested(force);
    super.requestRender(force);
  }

  override showOverlay(component: OverlayComponent, options?: OverlayOptions): OverlayHandle {
    const handle = super.showOverlay(component, options);
    const overlay = { component, handle, nonCapturing: options?.nonCapturing ?? false, order: ++this.overlayOrder };
    this.overlays.add(overlay);
    return {
      ...handle,
      hide: () => {
        this.overlays.delete(overlay);
        handle.hide();
      },
      focus: () => {
        handle.focus();
        if (handle.isFocused()) overlay.order = ++this.overlayOrder;
      },
      setHidden: (hidden) => {
        const wasHidden = handle.isHidden();
        handle.setHidden(hidden);
        if (wasHidden && !hidden && handle.isFocused()) overlay.order = ++this.overlayOrder;
      },
    };
  }

  override hideOverlay(): void {
    // pi-tui's stack pop removes the last added entry, regardless of focus.
    const last = [...this.overlays].at(-1);
    if (last) this.overlays.delete(last);
    super.hideOverlay();
  }

  protected override dispatchMouseToOverlay(event: TuiMouseEvent): ReturnType<TuiAltScreen['dispatchMouseToOverlay']> {
    if (event.type === 'press' && event.button === 'left') {
      const overlay = this.frontmostOverlay();
      const bounds = overlay?.handle.getBounds();
      if (overlay?.component.dismissOverlay && bounds && (
        event.screenX < bounds.col || event.screenX >= bounds.col + bounds.width ||
        event.screenY < bounds.row || event.screenY >= bounds.row + bounds.height
      )) {
        // Let pi-tui recognize the press/release as a click. Capturing the
        // press keeps it away from links and controls behind the dialog.
        const backdrop: Component = {
          render: () => [],
          invalidate: () => {},
          handleMouse: (mouse) => {
            if (mouse.type === 'click' && this.frontmostOverlay() === overlay) {
              overlay.component.dismissOverlay?.();
            }
            return { handled: true, render: false };
          },
        };
        return {
          hit: true,
          result: {
            handled: true,
            render: false,
            target: { component: backdrop, originX: 0, originY: 0, width: event.width, height: event.height },
          },
        };
      }
    }
    return super.dispatchMouseToOverlay(event);
  }

  private frontmostOverlay(): FullscreenOverlay | undefined {
    let frontmost: FullscreenOverlay | undefined;
    for (const overlay of this.overlays) {
      if (!overlay.nonCapturing && overlay.handle.getBounds() && (!frontmost || overlay.order > frontmost.order)) {
        frontmost = overlay;
      }
    }
    return frontmost;
  }

  protected override doRender(): void {
    this.guard.run(
      () => super.doRender(),
      () => this.resetRenderState(),
      () => ({ mode: 'fullscreen', columns: this.terminal.columns, rows: this.terminal.rows,
        viewportTop: this.viewportTop, following: this.isFollowingOutput }),
    );
  }
}

export function createScreen(
  mode: DisplayMode,
  terminal: Terminal,
  guard: RenderGuard,
  settings: DisplaySettings,
): Screen {
  return mode === 'fullscreen'
    ? new FullscreenScreen(terminal, guard, settings)
    : new InlineScreen(terminal, guard);
}
