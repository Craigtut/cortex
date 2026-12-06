import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripTerminalSequences, type TuiAltScreen } from '@earendil-works/pi-tui';
import { DEFAULT_DISPLAY_SETTINGS, type DisplayMode } from '../../src/config/display-settings.js';
import { App } from '../../src/tui/app.js';
import { FakeTerminal } from '../helpers/fake-terminal.js';

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

function openApp(mode: DisplayMode = 'fullscreen', columns = 100, rows = 28) {
  const terminal = new FakeTerminal(columns, rows);
  const onAbort = vi.fn();
  const onSubmit = vi.fn();
  const app = new App({ onAbort, onSubmit, onExit: vi.fn() }, '/tmp/project', {
    display: { ...DEFAULT_DISPLAY_SETTINGS, mode },
    terminal,
  });
  app.start();
  apps.push(app);

  const screen = () => {
    app.tui.renderNow();
    return (app.tui as TuiAltScreen).getScreenLines().map(stripTerminalSequences);
  };
  const click = (label: string) => {
    const lines = screen();
    const row = lines.findIndex((line) => line.includes(label));
    expect(row, label).toBeGreaterThanOrEqual(0);
    const col = lines[row]!.indexOf(label);
    terminal.type(`\x1b[<0;${col + 1};${row + 1}M`);
    terminal.type(`\x1b[<0;${col + 1};${row + 1}m`);
  };
  return { app, terminal, click, screen, onAbort, onSubmit };
}

describe('running subagents', () => {
  it('expands the fullscreen dock and keeps the chosen task live through completion', () => {
    const { app, click, screen, terminal } = openApp();
    app.transcript.startSubAgentCall('task-1', { instructions: 'Check the CLI', background: true });
    app.transcript.startSubAgentCall('task-2', {
      instructions: 'Trace the tool call\nLook for the exact event forwarding boundary.',
      background: true,
    });
    app.transcript.startSubAgentCall('task-3', { instructions: 'Review configuration', background: true });
    app.transcript.updateSubAgentToolCall('task-2', 'read-1', { name: 'Read', status: 'pending', summary: 'event-bridge.ts' });
    app.transcript.updateSubAgentToolCall('task-3', 'read-1', { name: 'Read', status: 'pending', summary: 'config.ts' });

    expect(screen().join('\n')).toContain('▸ 3 subagents running');
    click('3 subagents running');
    expect(screen().join('\n')).toContain('▾ 3 subagents running');
    expect(screen().find((line) => line.includes('Trace the tool call'))).toContain('Read…');
    click('Trace the tool call');

    const running = screen().join('\n');
    expect(running).toContain('Subagent task-2');
    expect(running).toContain('Look for the exact event forwarding boundary.');
    expect(running).toContain('⋯ Read event-bridge.ts');
    expect(running).not.toContain('config.ts');

    app.transcript.updateSubAgentToolCall('task-2', 'read-1', { name: 'Read', status: 'success' });
    app.transcript.noteSubAgentResponse('task-2', '<working>private</working>Found the event bridge.');
    const progress = screen().join('\n');
    expect(progress).toContain('✓ Read event-bridge.ts');
    expect(progress).toContain('Found the event bridge.');
    expect(progress).not.toContain('private');

    app.transcript.completeSubAgentCall('task-2', 'Forwarding traced.', 'completed', {});
    app.focusEditor(); // Settlement asks to focus the editor while the result is still open.
    const completed = screen().join('\n');
    expect(completed).toContain('Completed');
    expect(completed).toContain('Forwarding traced.');
    terminal.type('\x1b[<0;1;1M');
    terminal.type('\x1b[<0;1;1m');
    expect(app.tui.hasOverlay()).toBe(false);
    const back = screen().join('\n');
    expect(back).toContain('2 subagents running');
    expect(back).not.toContain('Trace the tool call');
    click('Review configuration');
    expect(screen().join('\n')).toContain('⋯ Read config.ts');
    app.clearTranscript();
    expect(app.tui.hasOverlay()).toBe(false);
    expect(app.activityContainer.render(100)).toEqual([]);
  });

  it('supports keyboard browsing in inline mode and preserves the draft', () => {
    const { app, terminal, onAbort, onSubmit } = openApp('inline', 65);
    terminal.type('draft');
    app.transcript.startSubAgentCall('task-1', { instructions: 'Read the schema' });
    app.transcript.startSubAgentCall('task-2', { instructions: 'Investigate whether the session can pick up changes without reconnecting.' });

    terminal.type('\x07'); // Ctrl+G
    terminal.type('\x1b[B');
    terminal.type('\r');
    app.tui.renderNow();
    expect(terminal.plainOutput()).toContain('Subagent task-2');
    expect(terminal.plainOutput()).toContain('without reconnecting.');
    expect(app.tui.hasOverlay()).toBe(true);
    terminal.type('\x1b');
    terminal.type('\x1b');
    expect(app.activityContainer.render(65)).toHaveLength(1);
    expect(app.editor.getText()).toBe('draft');
    expect(onAbort).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('gives an incoming permission prompt precedence over task details', async () => {
    const { app, click, terminal } = openApp();
    app.transcript.startSubAgentCall('task-1', { instructions: 'Run the tests' });
    click('1 subagent running');
    click('Run the tests');
    expect(app.tui.hasOverlay()).toBe(true);

    const response = app.showPermissionPrompt('Bash', { command: 'npm test' });
    expect(app.tui.hasOverlay()).toBe(false);
    click('Run the tests');
    expect(app.tui.hasOverlay()).toBe(false);
    terminal.type('\x1b');
    await expect(response).resolves.toMatchObject({ decision: 'deny' });
  });
});
