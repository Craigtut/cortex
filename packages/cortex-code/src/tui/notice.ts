/**
 * A notice in the transcript: a severity glyph in the same gutter column as
 * a work block's dot, then the text, wrapped with a hanging indent so every
 * line starts where the first one does.
 *
 *   ⚠  Memory model failing · The memory model did not answer within 60s.
 *      Recent messages stay in context until it recovers; if the context …
 *
 * A body of its own (a command list, a status report) sits under the title
 * at the same indent. No padding rows: spacing between transcript items is
 * the transcript's job, so a notice costs exactly the lines it has.
 */

import {
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { colors } from './theme.js';
import { NO_HOVER, type HoverOwner, type HoverTracker } from './pointer-hover.js';

/**
 * Visual severity of a notice. It drives the glyph and the title's color;
 * the rest stays muted so severity is what the eye catches.
 */
export type NoticeSeverity = 'error' | 'warning' | 'info' | 'success';

/** Glyph and tint per severity. Single-width glyphs only. */
const SEVERITY_STYLE: Record<NoticeSeverity, { glyph: string; tint: (s: string) => string }> = {
  error: { glyph: '✕', tint: colors.error },
  warning: { glyph: '⚠', tint: colors.accent },
  info: { glyph: '•', tint: colors.primaryMuted },
  success: { glyph: '✓', tint: colors.success },
};

/** Glyph, two spaces: text starts in column 3, as a work block's does. */
const INDENT = 3;

export interface NoticeContent {
  severity: NoticeSeverity;
  title: string;
  /** One line of detail after the title. */
  detail?: string | undefined;
  /** The call to action ("run /login to reconnect"), accented. */
  action?: string | undefined;
  /** A multi-line body under the title, kept line for line. */
  body?: string | undefined;
}

/** The slash command an action names ("run /login to reconnect" -> "/login"), if any. */
export function commandInAction(action: string | undefined): string | null {
  return action?.match(/(?:^|\s)(\/[a-z][\w-]*)/)?.[1] ?? null;
}

export interface NoticeOptions {
  /** Runs the action's slash command; with it, a click on the notice runs it. */
  onCommand?: ((command: string) => void) | undefined;
  hover?: HoverTracker | undefined;
}

export class Notice implements Component, HoverOwner {
  private cachedWidth = -1;
  private cachedLines: string[] = [];
  private readonly command: string | null;
  private readonly hover: HoverTracker;
  private hovered = false;

  constructor(private readonly content: NoticeContent, private readonly options: NoticeOptions = {}) {
    this.command = options.onCommand ? commandInAction(content.action) : null;
    this.hover = options.hover ?? NO_HOVER;
  }

  endHover(): void {
    this.hovered = false;
    this.cachedWidth = -1;
  }

  /** In fullscreen, a notice whose action names a command runs it on click. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.command) return undefined;
    if (event.type === 'move') {
      const changed = !this.hovered || !this.hover.isHovering(this);
      this.hover.claim(this);
      this.hovered = true;
      this.cachedWidth = -1;
      return { handled: true, render: changed };
    }
    if (event.type === 'click' && event.button === 'left') {
      this.options.onCommand?.(this.command);
      return { handled: true };
    }
    return undefined;
  }

  invalidate(): void {
    this.cachedWidth = -1;
  }

  render(width: number): string[] {
    if (width === this.cachedWidth) return this.cachedLines;
    const { severity, title, detail, action, body } = this.content;
    const { glyph, tint } = SEVERITY_STYLE[severity];
    const separator = colors.muted(' · ');
    const head = [tint(title)];
    if (detail) head.push(colors.muted(detail));
    if (action) head.push(this.hovered ? chalk.underline(colors.accent(action)) : colors.accent(action));

    const textWidth = Math.max(width - INDENT, 10);
    const pad = ' '.repeat(INDENT);
    const lines = wrapTextWithAnsi(head.join(separator), textWidth).map((line, index) =>
      index === 0 ? `${tint(glyph)}  ${line}` : pad + line,
    );
    if (body) {
      for (const raw of dedent(body.replace(/\t/g, '   ').split('\n'))) {
        // Wrap each body line on its own, so its line breaks survive.
        const wrapped = raw.trim() === '' ? [''] : wrapTextWithAnsi(colors.muted(raw), textWidth);
        for (const line of wrapped) lines.push(line ? pad + line : '');
      }
    }
    this.cachedLines = lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
    this.cachedWidth = width;
    return this.cachedLines;
  }
}

/**
 * Bodies often arrive pre-indented for the old layout ("  /help  ..."). The
 * notice supplies the indent, so the indent the lines share is removed.
 */
function dedent(lines: string[]): string[] {
  const indents = lines.filter((line) => line.trim() !== '').map((line) => line.length - line.trimStart().length);
  const common = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(Math.min(common, line.length - line.trimStart().length)));
}
