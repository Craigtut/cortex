import { stripWorkingTags } from '@animus-labs/cortex';
import {
  matchesKey, truncateToWidth, visibleWidth,
  type Component, type Container, type OverlayHandle, type TUI,
  type TuiMouseEvent, type TuiMouseEventResult,
} from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { NO_HOVER, type HoverTracker } from './pointer-hover.js';
import { sanitizeTerminalLine, sanitizeTerminalText } from './renderers/sanitize-terminal.js';
import { ScrollableViewer } from './scrollable-viewer.js';
import { colors } from './theme.js';

const OUTCOME_LABEL: Readonly<Record<string, string | undefined>> = {
  completed: 'Completed', failed: 'Failed', timed_out: 'Timed out', cancelled: 'Cancelled',
};

export interface SubAgentToolActivity {
  name: string;
  status: 'pending' | 'success' | 'error';
  summary?: string;
}

interface TaskActivity {
  id: string;
  assignment: string;
  label: string;
  background: boolean;
  tools: Map<string, SubAgentToolActivity>;
  update?: string;
  outcome?: { status: string; text: string };
}

/** Owns live task activity and its list in the dock. The transcript owns settled rows. */
export class SubAgentPanel implements Component {
  private readonly tasks = new Map<string, TaskActivity>();
  private expanded = false;
  private keyboardTask: string | undefined;
  private firstRow = 0;
  private hitRows: Array<{ id: string; width: number }> = [];
  private hoveredId: string | undefined;
  private hover: HoverTracker = NO_HOVER;
  private detail: { task: TaskActivity; viewer: ScrollableViewer; handle: OverlayHandle } | undefined;

  constructor(
    private readonly tui: TUI,
    private readonly dock: Container | undefined,
    private readonly canInspect: () => boolean,
  ) {}

  setHoverTracker(hover: HoverTracker): void {
    this.hover = hover;
  }

  start(id: string, instructions: string, background: boolean): void {
    if (this.tasks.size === 0) this.dock?.addChild(this);
    const assignment = sanitizeTerminalText(instructions).trim();
    const firstLine = assignment.split('\n', 1)[0] ?? '';
    this.tasks.set(id, {
      id, assignment, background,
      label: sanitizeTerminalLine(firstLine).trim() || 'Assignment unavailable',
      tools: new Map(),
    });
  }

  setTool(path: string, callId: string, activity: SubAgentToolActivity): {
    taskId: string;
    toolCalls: SubAgentToolActivity[];
  } | undefined {
    const task = this.tasks.get(path.split('/', 1)[0]!);
    if (!task) return;
    const key = `${path}/${callId}`;
    task.tools.set(key, { ...task.tools.get(key), ...activity });
    this.refreshDetails(task);
    return { taskId: task.id, toolCalls: [...task.tools.values()] };
  }

  noteResponse(path: string, text: string): boolean {
    const task = this.tasks.get(path);
    if (!task) return false;
    const update = this.cleanResponse(text);
    if (!update || update === task.update) return false;
    task.update = update;
    this.refreshDetails(task);
    return true;
  }

  finish(id: string, status: string, result: string): void {
    const task = this.tasks.get(id);
    if (!task) return;
    if (this.detail?.task === task) {
      task.outcome = { status, text: this.cleanResponse(result) };
      this.refreshDetails(task);
    }
    this.tasks.delete(id);
    if (this.keyboardTask === id) this.keyboardTask = this.tasks.keys().next().value;
    if (this.hoveredId === id) this.resetHover();
    if (this.tasks.size === 0) this.resetList();
  }

  get inspecting(): boolean {
    return this.detail !== undefined;
  }

  closeDetails(): void {
    const detail = this.detail;
    this.detail = undefined;
    detail?.handle.hide();
  }

  clear(): void {
    this.closeDetails();
    this.tasks.clear();
    this.resetList();
  }

  private resetList(): void {
    this.dock?.removeChild(this);
    this.expanded = false;
    this.keyboardTask = undefined;
    this.firstRow = 0;
    this.hitRows = [];
    this.resetHover();
  }

  private resetHover(): void {
    this.hover.forget(this);
    this.endHover();
  }

  endHover(): void {
    this.hoveredId = undefined;
  }

  invalidate(): void {
    this.hitRows = [];
  }

  handleInput(data: string): boolean {
    if (!this.tasks.size) return false;
    if (matchesKey(data, 'ctrl+g')) {
      this.expanded = !this.keyboardTask;
      this.keyboardTask = this.expanded ? this.tasks.keys().next().value : undefined;
      return true;
    }
    if (!this.keyboardTask) return false;
    if (matchesKey(data, 'escape')) {
      this.expanded = false;
      this.keyboardTask = undefined;
      return true;
    }
    if (matchesKey(data, 'up') || matchesKey(data, 'down')) {
      const ids = [...this.tasks.keys()];
      const next = ids.indexOf(this.keyboardTask) + (matchesKey(data, 'up') ? -1 : 1);
      this.keyboardTask = ids[Math.max(0, Math.min(next, ids.length - 1))];
      return true;
    }
    if (matchesKey(data, 'enter')) {
      this.openDetails(this.keyboardTask);
      return true;
    }
    this.keyboardTask = undefined;
    return false;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const row = this.hitRows[event.y];
    if (!row || event.x < 0 || event.x >= row.width) return;
    if (event.type === 'move') {
      const changed = this.hoveredId !== row.id;
      this.hoveredId = row.id;
      this.hover.claim(this);
      return { handled: true, render: changed };
    }
    if (event.type === 'click' && event.button === 'left') {
      if (event.y === 0) {
        this.expanded = !this.expanded;
        this.keyboardTask = undefined;
      } else {
        this.openDetails(row.id);
      }
      return { handled: true, render: true };
    }
    if (event.type === 'wheel' && this.expanded && event.wheelDelta && this.tasks.size > this.visibleRows) {
      this.keyboardTask = undefined;
      this.firstRow += event.wheelDelta;
      this.resetHover();
      return { handled: true, render: true };
    }
  }

  render(width: number): string[] {
    this.hitRows = [];
    const count = this.tasks.size;
    if (!count) return [];
    const text = `${this.expanded ? '▾' : '▸'} ${count} ${count === 1 ? 'subagent' : 'subagents'} running`;
    const hint = this.keyboardTask ? '↑↓ select · Enter open · Esc close' : 'Ctrl+G';
    const header = this.hitLine('', colors.primary(text) + colors.muted(`  ${hint}`), width);
    if (!this.expanded) return [header];

    const tasks = [...this.tasks.values()];
    const rows = this.visibleRows;
    const selection = tasks.findIndex((task) => task.id === this.keyboardTask);
    if (selection >= 0) {
      this.firstRow = Math.min(this.firstRow, selection);
      this.firstRow = Math.max(this.firstRow, selection - rows + 1);
    }
    this.firstRow = Math.max(0, Math.min(this.firstRow, count - rows));
    const lines = tasks.slice(this.firstRow, this.firstRow + rows).map((task) => {
      const marker = this.keyboardTask === task.id ? '›' : ' ';
      const shortId = sanitizeTerminalLine(task.id).slice(0, 8);
      const identity = colors.muted(`${marker} ${shortId}  `);
      const pending = [...task.tools.values()].find((tool) => tool.status === 'pending');
      const count = task.tools.size;
      const status = pending ? `${pending.name}…` : count ? `${count} ${count === 1 ? 'tool' : 'tools'}` : 'Working';
      const activity = truncateToWidth(`  · ${sanitizeTerminalLine(status)}`, Math.floor(width / 3));
      const label = truncateToWidth(task.label, Math.max(0, width - visibleWidth(identity + activity)));
      return this.hitLine(task.id, identity + label + colors.muted(activity), width);
    });
    if (count > rows) lines.push(colors.muted(truncateToWidth(
      `  ${this.firstRow + 1}-${this.firstRow + lines.length} of ${count} · scroll or Ctrl+G`, width,
    )));
    return [header, ...lines];
  }

  private get visibleRows(): number {
    return Math.max(1, Math.min(5, Math.floor(this.tui.terminal.rows / 4)));
  }

  private hitLine(id: string, line: string, width: number): string {
    const clipped = truncateToWidth(line, width);
    this.hitRows.push({ id, width: visibleWidth(clipped) });
    return this.hoveredId === id ? chalk.underline(clipped) : clipped;
  }

  private openDetails(id: string): void {
    if (!this.canInspect() || this.detail) return;
    const task = this.tasks.get(id);
    if (!task) return;
    this.resetHover();
    const viewer = new ScrollableViewer(
      `Subagent ${sanitizeTerminalLine(id)}`, this.detailText(task), () => this.closeDetails(),
      { wrap: true, terminalRows: () => this.tui.terminal.rows },
    );
    const handle = this.tui.showOverlay(viewer, { anchor: 'center', width: '90%', margin: 1 });
    this.detail = { task, viewer, handle };
  }

  private refreshDetails(task: TaskActivity): void {
    if (this.detail?.task === task) this.detail.viewer.setContent(this.detailText(task));
  }

  private detailText(task: TaskActivity): string {
    const status = task.outcome
      ? (OUTCOME_LABEL[task.outcome.status] ?? sanitizeTerminalLine(task.outcome.status))
      : task.background ? 'Running in background' : 'Running in foreground';
    const lines = [status, '', 'Assignment', task.assignment || 'Assignment unavailable'];
    if (task.outcome?.text) lines.push('', 'Result', task.outcome.text);
    else if (task.update) lines.push('', 'Latest message', task.update);
    lines.push('', 'Tool activity');
    const tools = [...task.tools.values()];
    if (!tools.length) lines.push('No tool calls yet.');
    for (const tool of tools) {
      const icon = { pending: '⋯', success: '✓', error: '✗' }[tool.status];
      lines.push(`${icon} ${sanitizeTerminalLine(tool.name)} ${sanitizeTerminalLine(tool.summary ?? '')}`.trimEnd());
    }
    return lines.join('\n').replace(/\t/g, '    ');
  }

  private cleanResponse(text: string): string {
    return sanitizeTerminalText(stripWorkingTags(text));
  }
}
