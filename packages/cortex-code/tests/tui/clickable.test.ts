import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';
import { Container, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { StatusBar, type StatusBarState } from '../../src/tui/status.js';
import { HoverTracker } from '../../src/tui/pointer-hover.js';
import { createChatLayout } from '../../src/tui/screen/chat-layout.js';
import { Notice, commandInAction } from '../../src/tui/notice.js';
import { WorkBlock, type WorkRow } from '../../src/tui/renderers/work-block.js';

// The underline is the hover; the test terminal is not a TTY, so ask chalk for color.
let savedLevel: typeof chalk.level;
beforeAll(() => { savedLevel = chalk.level; chalk.level = 1; });
afterAll(() => { chalk.level = savedLevel; });

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
const UNDERLINE = '\u001b[4m';

const mouse = (type: TuiMouseEvent['type'], x: number, y = 0): TuiMouseEvent => ({
  type, button: type === 'move' ? 'none' : 'left', x, y, screenX: x, screenY: y, width: 200, height: 1,
  shift: false, alt: false, ctrl: false,
});

function footer(state: Partial<StatusBarState> = {}) {
  const hover = new HoverTracker(vi.fn(), vi.fn());
  const bar = new StatusBar();
  const commands: string[] = [];
  bar.onCommand = (command) => commands.push(command);
  bar.setHoverTracker(hover);
  bar.setState({
    provider: 'anthropic', model: 'claude-opus-5-5', gitBranch: 'main', effortLevel: 'high', permissionMode: 'bypass',
    sandboxRung: 'workspace', sandboxEnforcement: 'enforced', contextTokenCount: 1_000, contextTokenLimit: 200_000,
    ...state,
  });
  const render = () => bar.render(200)[0]!;
  const line = stripAnsi(render());
  /** Column of the first character of `text` in the plain line (precondition: it is shown). */
  const at = (text: string) => {
    const index = line.indexOf(text);
    expect(index, `"${text}" in footer`).toBeGreaterThanOrEqual(0);
    return index;
  };
  const click = (text: string) => {
    bar.handleMouse(mouse('click', at(text)));
    return commands.at(-1);
  };
  return { bar, hover, commands, render, line, at, click };
}

describe('footer clicks', () => {
  it('opens the menu behind each setting it shows', () => {
    const f = footer({ agentMode: 'duplex' });
    expect(f.click('bypass')).toBe('/permissions');
    expect(f.click('E:High')).toBe('/effort');
    expect(f.click('sandbox: workspace')).toBe('/sandbox');
    expect(f.click('anthropic/claude-opus-5-5')).toBe('/model');
    expect(f.click('1.0k/200k tokens')).toBe('/context-window');
    expect(f.click('mem 0')).toBe('/memory');
    expect(f.click('duplex')).toBe('/settings general');
  });

  it('leaves plain text unclickable, for selection', () => {
    const f = footer();
    expect(f.bar.handleMouse(mouse('click', f.at('main') + 1))).toBeUndefined();
    expect(f.bar.handleMouse(mouse('click', f.at(' | ')))).toBeUndefined();
    expect(f.commands).toEqual([]);
  });

  it('sends an expired login to /login, and the degraded mark to /status', () => {
    expect(footer({ credentialAlert: { kind: 'expired', provider: 'anthropic' } }).click('login expired')).toBe('/login');
    expect(footer({ resolutionDegraded: true }).click('†')).toBe('/status');
  });

  it('is inert without a command runner (inline mode)', () => {
    const f = footer();
    f.bar.onCommand = null;
    expect(f.bar.handleMouse(mouse('click', f.at('E:High') + 1))).toBeUndefined();
  });

  it('underlines the hovered piece only, until the pointer moves off', () => {
    const f = footer();
    expect(f.render()).not.toContain(UNDERLINE);
    expect(f.bar.handleMouse(mouse('move', f.at('E:High') + 1))).toEqual({ handled: true, render: true });
    const hovered = f.render();
    expect(hovered).toContain(`${UNDERLINE}`);
    // The underline wraps the effort badge, not the model.
    expect(stripAnsi(hovered.slice(hovered.indexOf(UNDERLINE)))).toMatch(/^E:High/);
    f.hover.release();
    expect(f.render()).not.toContain(UNDERLINE);
  });
});

describe('hover tracker', () => {
  it('asks for a pointer cursor while something is hovered, and hands hover between owners', () => {
    const render = vi.fn();
    const write = vi.fn();
    const hover = new HoverTracker(render, write);
    const a = { endHover: vi.fn() };
    const b = { endHover: vi.fn() };
    hover.claim(a);
    hover.claim(b);
    expect(a.endHover).toHaveBeenCalledTimes(1);
    expect(write.mock.calls.map(([data]) => data)).toEqual(['\x1b]22;pointer\x07']);
    hover.release();
    expect(b.endHover).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(write.mock.calls.at(-1)![0]).toBe('\x1b]22;default\x07');
    hover.release();
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('is cleared by a move nothing claimed, at the fullscreen root', () => {
    const hover = new HoverTracker(vi.fn());
    const owner = { endHover: vi.fn() };
    hover.claim(owner);
    const regions = { transcript: new Container(), activity: new Container(), status: new Container(), prompt: new Container(), editor: new Container(), footer: new Container() };
    const layout = createChatLayout(regions, 'auto', hover);
    expect(layout.fullscreen.handleMouse!(mouse('move', 3, 3))).toBeUndefined();
    expect(owner.endHover).toHaveBeenCalled();
    expect(hover.isHovering(owner)).toBe(false);
  });
});

describe('notice actions', () => {
  it('finds the command an action names', () => {
    expect(commandInAction('run /login to reconnect')).toBe('/login');
    expect(commandInAction('/login')).toBe('/login');
    expect(commandInAction('see https://x.dev/a/b')).toBeNull();
    expect(commandInAction(undefined)).toBeNull();
  });

  it("runs the action's command on click and underlines it on hover", () => {
    const run = vi.fn();
    const notice = new Notice({ severity: 'error', title: 'anthropic login expired', action: 'run /login to reconnect' }, { onCommand: run, hover: new HoverTracker(vi.fn()) });
    expect(notice.render(100).join('')).not.toContain(UNDERLINE);
    notice.handleMouse(mouse('move', 5));
    expect(notice.render(100).join('')).toContain(UNDERLINE);
    notice.handleMouse(mouse('click', 5));
    expect(run).toHaveBeenCalledWith('/login');
  });

  it('is not clickable without a command in its action', () => {
    const notice = new Notice({ severity: 'warning', title: 'Memory model failing', detail: 'x' }, { onCommand: vi.fn() });
    expect(notice.handleMouse(mouse('click', 5))).toBeUndefined();
  });
});

describe('work block hover', () => {
  function row(): WorkRow {
    let expanded = false;
    return {
      start: vi.fn(), streamUpdate: vi.fn(), complete: vi.fn(), fail: vi.fn(), dispose: vi.fn(), invalidate: vi.fn(),
      toggleExpand: () => { expanded = !expanded; },
      get isExpanded() { return expanded; },
      toolStatus: 'success',
      render: () => (expanded ? ['●  Ran ls', '   a.ts'] : ['●  Ran ls']),
    };
  }

  it('underlines the line a click would toggle: the headline, then a call header', () => {
    const hover = new HoverTracker(vi.fn());
    const block = new WorkBlock(row, () => 0, hover);
    block.startToolCall('1', 'Bash', { command: 'ls' });
    block.startToolCall('2', 'Bash', { command: 'ls' });
    block.handleMouse(mouse('move', 4, 0));
    expect(block.render(80)[0]).toContain(UNDERLINE);

    block.toggleExpand();
    block.render(80);
    block.handleMouse(mouse('move', 4, 2));
    const lines = block.render(80);
    expect(lines[0]).not.toContain(UNDERLINE);
    expect(lines[2]).toContain(UNDERLINE);
    expect(lines[1]).not.toContain(UNDERLINE);
  });
});
