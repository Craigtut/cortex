/**
 * Where the chat's regions go on each screen. The only module that knows the
 * two display modes lay things out differently.
 *
 * Both modes mount the same component instances, so switching modes moves
 * components rather than rebuilding them, and no component knows which mode
 * it is in:
 *
 * - inline: one flat stack. The terminal scrolls the whole thing, and the
 *   dock regions are simply the last rows.
 * - fullscreen: the transcript fills the screen inside a ScrollView that
 *   follows new output, and the dock is pinned beneath it at its natural
 *   height, so a permission prompt or the editor never scrolls out of view.
 */

import {
  ScrollView,
  VStack,
  type Component,
  type Container,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui';
import type { ScrollbarVisibility } from '../../config/display-settings.js';
import type { HoverTracker } from '../pointer-hover.js';
import { fullscreenTheme } from '../theme.js';

export interface ChatRegions {
  /** Messages, tool rows, notifications. The only region that scrolls. */
  transcript: Container;
  /** Compact background status: running sub-agents, connection retries. */
  activity: Container;
  /** The working spinner while a turn runs. */
  status: Container;
  /** The active permission or network prompt, if any. */
  prompt: Container;
  editor: Component;
  footer: Component;
}

export interface ChatLayout {
  /** Inline mode: children in top-to-bottom order. */
  readonly inline: readonly Component[];
  /** Fullscreen mode: the layout root. */
  readonly fullscreen: Component;
  /** Fullscreen transcript viewport, for scrollbar and scroll control. */
  readonly transcriptView: ScrollView;
  /**
   * What fullscreen prints to the main screen on exit, so the conversation is
   * still in the terminal's scrollback afterwards: the transcript alone, not
   * the editor and footer around it.
   */
  readonly exitDocument: Component;
}

/**
 * The fullscreen root. pi-tui offers a mouse event to the deepest component
 * under the pointer first and the root last, so a move reaching here is one
 * nothing clickable claimed: whatever was hovered no longer is. It handles
 * nothing itself, so text selection carries on as before.
 */
class ChatRoot extends VStack {
  constructor(entries: ConstructorParameters<typeof VStack>[0], private readonly hover: HoverTracker) {
    super(entries);
  }

  override handleMouse(event: TuiMouseEvent): undefined {
    if (event.type === 'move') this.hover.release();
    return undefined;
  }
}

export function createChatLayout(regions: ChatRegions, scrollbar: ScrollbarVisibility, hover: HoverTracker): ChatLayout {
  const transcriptView = new ScrollView(regions.transcript, {
    follow: 'end',
    primary: true,
    overscroll: 'chain',
    scrollbar,
    scrollbarTrackStyle: fullscreenTheme.scrollbarTrack,
    scrollbarThumbStyle: fullscreenTheme.scrollbarThumb,
  });

  // Every dock region gives up rows before the editor does, and the editor
  // keeps enough to type in: on a short terminal the prompt shrinks first.
  const dock = new VStack([
    { component: regions.activity, shrink: 1, minSize: 0 },
    { component: regions.status, shrink: 1, minSize: 0 },
    { component: regions.prompt, shrink: 1, minSize: 0 },
    { component: regions.editor, shrink: 1, minSize: 3 },
    { component: regions.footer, shrink: 1, minSize: 0 },
  ]);

  return {
    inline: [
      regions.transcript,
      regions.activity,
      regions.status,
      regions.prompt,
      regions.editor,
      regions.footer,
    ],
    fullscreen: new ChatRoot([
      { component: transcriptView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: 'auto', grow: 0, shrink: 1, minSize: 1 },
    ], hover),
    transcriptView,
    exitDocument: regions.transcript,
  };
}
