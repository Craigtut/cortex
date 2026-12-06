/**
 * WorkBlock: every tool call between two pieces of agent prose, as one line.
 *
 * While the agent works, the line says what it is doing now and tallies what
 * it has done:
 *
 *   ⋯  Running npm view pi-ai versions        read 7 files, 6 searches, ran 4 commands
 *
 * Once prose (or the end of the turn) closes the block, it settles:
 *
 *   ●  Read 7 files, 6 searches, ran 4 commands (2 failed), changed 2 files +40 -12  1m 33s
 *
 * Three levels, each one expand deeper (Ctrl+E, or a click in fullscreen):
 * the line; one header per call; a call's own output. Failures and diffs
 * are never shown until asked for: the tally counts them.
 */

import {
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { getToolTheme, type ToolTheme } from '../theme.js';
import { NO_HOVER, type HoverOwner, type HoverTracker } from '../pointer-hover.js';
import { formatDuration } from './path-utils.js';
import { ToolExecutionComponent } from './tool-execution.js';
import type { ToolStatus } from './types.js';
import {
  categoryOf,
  describeAction,
  diffCounts,
  tallyParts,
  type TallyEntry,
  type TallyPart,
} from './work-tally.js';

/** One call's row: the per-tool renderer, header-only until expanded. */
export interface WorkRow extends Component {
  start(args: Record<string, unknown>): void;
  streamUpdate(partialResult: unknown): void;
  complete(result: unknown, details: unknown, durationMs: number): void;
  fail(error: string, durationMs: number): void;
  toggleExpand(): void;
  readonly isExpanded: boolean;
  readonly toolStatus: ToolStatus;
  dispose(): void;
}

export type WorkRowFactory = (toolName: string) => WorkRow;

interface WorkEntry {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  row: WorkRow;
  running: boolean;
  tally: TallyEntry;
}

const DOT = '●';
const ACTIVE_GLYPH = '⋯';
/** Rows sit under the headline, indented past its gutter. */
const ROW_INDENT = '   ';
/** Below this a stretch of work is not worth a duration. */
const NOTABLE_ELAPSED_MS = 1000;

export class WorkBlock implements Component, HoverOwner {
  private readonly entries: WorkEntry[] = [];
  private readonly byId = new Map<string, WorkEntry>();
  private readonly startedAt: number;
  private closedAt: number | null = null;
  private expanded = false;
  /** Where each row starts in the last render, for routing clicks. */
  private rowOffsets: Array<{ start: number; end: number; row: WorkRow }> = [];
  /** What the pointer is on: the headline, or a call's header line. */
  private hovered: 'headline' | WorkRow | null = null;

  constructor(
    private readonly createRow: WorkRowFactory,
    private readonly now: () => number = Date.now,
    private readonly hover: HoverTracker = NO_HOVER,
  ) {
    this.startedAt = now();
  }

  /** A block whose rows are the per-tool renderers, animated by `tui`. */
  static forTui(tui: TUI, hover: HoverTracker = NO_HOVER): WorkBlock {
    return new WorkBlock((toolName) => new ToolExecutionComponent(toolName, tui, { headerOnlyUntilExpanded: true }), Date.now, hover);
  }

  endHover(): void {
    this.hovered = null;
  }

  get isOpen(): boolean {
    return this.closedAt === null;
  }

  get isExpanded(): boolean {
    return this.expanded;
  }

  startToolCall(id: string, toolName: string, args: Record<string, unknown>): void {
    const row = this.createRow(toolName);
    row.start(args);
    const filePath = typeof args['file_path'] === 'string' ? args['file_path'] : undefined;
    const entry: WorkEntry = {
      id,
      toolName,
      args,
      row,
      running: true,
      tally: { category: categoryOf(toolName), filePath, failed: false },
    };
    this.entries.push(entry);
    this.byId.set(id, entry);
  }

  updateToolCall(id: string, partialResult: unknown): void {
    this.byId.get(id)?.row.streamUpdate(partialResult);
  }

  completeToolCall(id: string, result: unknown, details: unknown, durationMs: number): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    entry.row.complete(result, details, durationMs);
    entry.running = false;
    const d = details && typeof details === 'object' ? details as Record<string, unknown> : {};
    const exitCode = d['exitCode'];
    entry.tally.failed = entry.row.toolStatus === 'error' || (typeof exitCode === 'number' && exitCode !== 0);
    if (entry.tally.category === 'change' && !entry.tally.failed) {
      if (typeof d['filePath'] === 'string') entry.tally.filePath = d['filePath'];
      const counts = diffCounts(Array.isArray(d['diff']) ? d['diff'] : undefined);
      entry.tally.additions = counts.additions;
      entry.tally.removals = counts.removals;
    }
  }

  failToolCall(id: string, error: string, durationMs: number): void {
    const entry = this.byId.get(id);
    if (!entry) return;
    entry.row.fail(error, durationMs);
    entry.running = false;
    entry.tally.failed = true;
  }

  /** Prose or the end of the turn: the stretch of work is over. */
  close(): void {
    if (this.closedAt === null) this.closedAt = this.now();
  }

  toggleExpand(): void {
    this.expanded = !this.expanded;
  }

  dispose(): void {
    this.hover.forget(this);
    for (const entry of this.entries) entry.row.dispose();
  }

  /**
   * Fullscreen clicks: the headline expands or collapses the block; a row,
   * once the block is open, expands or collapses that call's output.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'move') {
      // The headline, or a call's header line once expanded: the parts a click toggles.
      const target = event.y === 0 ? 'headline' : this.rowOffsets.find((offset) => offset.start === event.y)?.row ?? null;
      if (!target) return undefined;
      const changed = this.hovered !== target || !this.hover.isHovering(this);
      this.hover.claim(this);
      this.hovered = target;
      return { handled: true, render: changed };
    }
    if (event.type !== 'click' || event.button !== 'left') return undefined;
    if (event.y === 0 || !this.expanded) {
      this.toggleExpand();
      return { handled: true, render: true };
    }
    const hit = this.rowOffsets.find((offset) => event.y >= offset.start && event.y < offset.end);
    if (!hit) return undefined;
    hit.row.toggleExpand();
    return { handled: true, render: true };
  }

  invalidate(): void {
    for (const entry of this.entries) entry.row.invalidate();
  }

  render(width: number): string[] {
    const theme = getToolTheme();
    const lines = [this.headline(width, theme)];
    this.rowOffsets = [];
    if (this.expanded) {
      const rowWidth = Math.max(width - ROW_INDENT.length, 10);
      for (const entry of this.entries) {
        const rowLines = entry.row.render(rowWidth);
        this.rowOffsets.push({ start: lines.length, end: lines.length + rowLines.length, row: entry.row });
        rowLines.forEach((line, index) => {
          lines.push(ROW_INDENT + (index === 0 && this.hovered === entry.row ? chalk.underline(line) : line));
        });
      }
    }
    return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
  }

  // -----------------------------------------------------------------------
  // Internal
  // -----------------------------------------------------------------------

  private headline(width: number, theme: ToolTheme): string {
    const muted = chalk.hex(theme.muted);
    const parts = tallyParts(this.entries.map((entry) => entry.tally));

    if (this.isOpen) {
      const latest = this.entries[this.entries.length - 1];
      const action = latest ? describeAction(latest.toolName, latest.args, latest.running) : 'Working';
      const glyph = chalk.hex(theme.accent)(ACTIVE_GLYPH);
      const tally = this.formatTally(parts, theme, false);
      // The tally gets what a short action leaves, and at least half the
      // line; a long action gives way first.
      const roomBesideAction = width - 3 - 4 - visibleWidth(action);
      const tallyWidth = Math.min(visibleWidth(tally), Math.max(Math.floor(width * 0.5), roomBesideAction));
      const actionWidth = Math.max(width - 3 - (tallyWidth > 0 ? tallyWidth + 4 : 0), 10);
      const left = `${glyph}  ${this.underlineIfHovered(truncateToWidth(action, actionWidth))}`;
      if (!tally) return left;
      const right = truncateToWidth(tally, tallyWidth);
      const gap = Math.max(width - visibleWidth(left) - visibleWidth(right), 2);
      return left + ' '.repeat(gap) + right;
    }

    const dot = chalk.hex(theme.statusSuccess)(DOT);
    const summary = this.formatTally(parts, theme, true);
    const elapsed = (this.closedAt ?? this.now()) - this.startedAt;
    const duration = elapsed >= NOTABLE_ELAPSED_MS ? `  ${muted(formatDuration(elapsed))}` : '';
    return `${dot}  ${this.underlineIfHovered(summary)}${duration}`;
  }

  private underlineIfHovered(text: string): string {
    return this.hovered === 'headline' ? chalk.underline(text) : text;
  }

  /**
   * "read 7 files, ran 4 commands (2 failed), changed 2 files +40 -12".
   * Settled, it reads as a sentence: plain text, capitalized.
   */
  private formatTally(parts: readonly TallyPart[], theme: ToolTheme, settled: boolean): string {
    const muted = chalk.hex(theme.muted);
    const text = settled ? (s: string) => s : muted;
    const rendered = parts.map((part, index) => {
      const words = settled && index === 0 ? part.text.charAt(0).toUpperCase() + part.text.slice(1) : part.text;
      let out = text(words);
      if (part.additions || part.removals) {
        const counts: string[] = [];
        if (part.additions) counts.push(chalk.hex(theme.diffAdd)(`+${part.additions}`));
        if (part.removals) counts.push(chalk.hex(theme.diffRemove)(`-${part.removals}`));
        out += ` ${counts.join(' ')}`;
      }
      if (part.failed > 0) out += ` ${chalk.hex(theme.error)(`(${part.failed} failed)`)}`;
      return out;
    });
    return rendered.join(text(', '));
  }
}
