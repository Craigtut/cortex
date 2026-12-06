import {
  type Component,
  type Focusable,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  truncateToWidth,
  wrapTextWithAnsi,
  matchesKey,
} from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { palette } from './theme.js';

const BG = chalk.bgHex(palette.panelBg);
const BORDER = chalk.hex(palette.accentDeep);
const TITLE_COLOR = chalk.hex(palette.accent);
const LINE_NUM = chalk.hex(palette.borderMuted);
const SCROLL_BAR = chalk.hex(palette.accent);
const HINT = chalk.hex(palette.muted);
const CONTENT = chalk.hex(palette.contentFg);

interface ViewerOptions {
  wrap?: boolean;
  terminalRows?: () => number;
}

/**
 * A read-only scrollable text viewer rendered inside an overlay.
 *
 * Manages its own scroll offset and renders only the visible slice.
 * Uses pi-tui's keybinding system for input handling.
 * q or Escape to close.
 */
export class ScrollableViewer implements Component, Focusable {
  focused = false;

  private lines: string[] = [];
  private wrapped: { width: number; lines: string[] } | undefined;
  private scrollOffset = 0;
  private readonly title: string;
  private readonly onClose: () => void;

  constructor(title: string, content: string, onClose: () => void, private readonly options: ViewerOptions = {}) {
    this.title = title;
    this.onClose = onClose;
    this.setContent(content);
  }

  setContent(content: string): void {
    this.lines = content.split('\n');
    this.wrapped = undefined;
  }

  dismissOverlay(): void {
    this.onClose();
  }

  private get renderedLines(): string[] {
    return this.wrapped?.lines ?? this.lines;
  }

  handleInput(data: string): void {
    const viewportHeight = this.getViewportHeight();

    // Close
    if (matchesKey(data, 'escape') || data === 'q') {
      this.dismissOverlay();
      return;
    }

    // Scroll
    if (matchesKey(data, 'up')) {
      this.scrollOffset = Math.max(0, this.scrollOffset - 1);
    } else if (matchesKey(data, 'down')) {
      this.scrollOffset = Math.min(this.maxScroll(viewportHeight), this.scrollOffset + 1);
    } else if (matchesKey(data, 'pageUp')) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
    } else if (matchesKey(data, 'pageDown')) {
      this.scrollOffset = Math.min(this.maxScroll(viewportHeight), this.scrollOffset + viewportHeight);
    } else if (matchesKey(data, 'home')) {
      this.scrollOffset = 0;
    } else if (matchesKey(data, 'end')) {
      this.scrollOffset = this.maxScroll(viewportHeight);
    }
  }

  /** Fullscreen: the mouse wheel scrolls the viewer like the arrow keys. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== 'wheel' || !event.wheelDelta) return undefined;
    const viewportHeight = this.getViewportHeight();
    this.scrollOffset = Math.max(0, Math.min(this.maxScroll(viewportHeight), this.scrollOffset + event.wheelDelta));
    return { handled: true, render: true };
  }

  invalidate(): void {
    // No cache to clear
  }

  render(width: number): string[] {
    const viewportHeight = this.getViewportHeight();
    if (width < 8) return [truncateToWidth(this.title, width)];
    const innerWidth = width - 2;

    // Reserve enough gutter for the wrapped line numbers up front, so wrapping
    // never changes the space available to the text itself.
    const lineNumWidth = this.options.wrap
      ? String(this.lines.reduce((count, line) => count + Math.max(1, line.length), 0)).length
      : String(this.lines.length).length;
    const contentWidth = Math.max(1, innerWidth - 4 - lineNumWidth);
    if (this.options.wrap && this.wrapped?.width !== contentWidth) {
      this.wrapped = { width: contentWidth, lines: this.lines.flatMap((line) => wrapTextWithAnsi(line, contentWidth)) };
    }

    const lines = this.renderedLines;
    const totalLines = lines.length;

    // Clamp scroll
    if (this.scrollOffset > this.maxScroll(viewportHeight)) this.scrollOffset = this.maxScroll(viewportHeight);
    if (this.scrollOffset < 0) this.scrollOffset = 0;

    const output: string[] = [];

    // Top border with title
    const titleText = truncateToWidth(` ${this.title} `, innerWidth - 1);
    const titleLen = visibleWidth(titleText);
    const dashAfter = Math.max(0, innerWidth - 1 - titleLen);
    output.push(
      BORDER('\u256D\u2500') + TITLE_COLOR(titleText) + BORDER('\u2500'.repeat(dashAfter)) + BORDER('\u256E'),
    );

    // Scroll position info line
    const endLine = Math.min(this.scrollOffset + viewportHeight, totalLines);
    const posInfo = truncateToWidth(`Lines ${this.scrollOffset + 1}-${endLine} of ${totalLines}`, innerWidth - 1);
    const posInfoLen = visibleWidth(posInfo);
    const posPad = Math.max(0, innerWidth - 1 - posInfoLen);
    output.push(
      BORDER('\u2502') + BG(' ' + HINT(posInfo) + ' '.repeat(posPad)) + BORDER('\u2502'),
    );

    // Separator
    output.push(
      BORDER('\u251C') + BORDER('\u2500'.repeat(innerWidth)) + BORDER('\u2524'),
    );

    // Content lines with line numbers
    const numPrefixWidth = lineNumWidth + 3; // "NNN | "

    for (let i = 0; i < viewportHeight; i++) {
      const lineIdx = this.scrollOffset + i;
      if (lineIdx < totalLines) {
        const num = LINE_NUM(String(lineIdx + 1).padStart(lineNumWidth, ' ') + ' \u2502 ');
        const line = lines[lineIdx] ?? '';
        const truncated = truncateToWidth(line, contentWidth);
        const lineLen = visibleWidth(truncated);
        const pad = Math.max(0, innerWidth - 1 - numPrefixWidth - lineLen);
        output.push(
          BORDER('\u2502') + BG(truncateToWidth(' ' + num + CONTENT(truncated) + ' '.repeat(pad), innerWidth)) + BORDER('\u2502'),
        );
      } else {
        output.push(
          BORDER('\u2502') + BG(' '.repeat(innerWidth)) + BORDER('\u2502'),
        );
      }
    }

    // Scroll bar overlay (modify right border of content lines)
    if (totalLines > viewportHeight) {
      const barHeight = Math.max(1, Math.round((viewportHeight / totalLines) * viewportHeight));
      const barStart = Math.round((this.scrollOffset / totalLines) * viewportHeight);

      for (let i = 0; i < viewportHeight; i++) {
        const outputIdx = i + 3; // offset past title + info + separator
        const isBar = i >= barStart && i < barStart + barHeight;
        if (isBar && output[outputIdx]) {
          const existing = output[outputIdx]!;
          const lastBorderPos = existing.lastIndexOf('\u2502');
          if (lastBorderPos > 0) {
            output[outputIdx] = existing.substring(0, lastBorderPos) + SCROLL_BAR('\u2588');
          }
        }
      }
    }

    // Bottom border
    output.push(
      BORDER('\u2570') + BORDER('\u2500'.repeat(innerWidth)) + BORDER('\u256F'),
    );

    // Hint line (outside the box)
    const hintText = '  \u2191\u2193 scroll  PgUp/PgDn page  Home/End jump  q/Esc close';
    output.push(HINT(truncateToWidth(hintText, width)));

    return output;
  }

  private getViewportHeight(): number {
    const termRows = (this.options.terminalRows?.() ?? process.stdout.rows) || 40;
    // chrome: top border (1) + info line (1) + separator (1) + bottom border (1) + hint (1) = 5
    // margin: overlay offset from edges = 2 (top + bottom)
    return Math.max(1, termRows - 5 - 2);
  }

  private maxScroll(viewportHeight: number): number {
    return Math.max(0, this.renderedLines.length - viewportHeight);
  }
}
