/**
 * App against the real pi-tui screens and a fake terminal: the status
 * spinner, lifecycle, render recovery, inline prompts, and display settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectList, stripTerminalSequences, visibleWidth, type Component, type TuiAltScreen } from '@earendil-works/pi-tui';

const { logDebugSpy, logErrorSpy, logWarnSpy } = vi.hoisted(() => ({
  logDebugSpy: vi.fn(),
  logErrorSpy: vi.fn(),
  logWarnSpy: vi.fn(),
}));

vi.mock('../../src/logger.js', () => ({
  log: { debug: logDebugSpy, info: vi.fn(), error: logErrorSpy, warn: logWarnSpy },
}));

import { App, type AppCallbacks, type AppOptions } from '../../src/tui/app.js';
import { contextWindowCommand } from '../../src/commands/context-window.js';
import { settingsCommand } from '../../src/commands/settings.js';
import { DEFAULT_DISPLAY_SETTINGS, type DisplaySettings } from '../../src/config/display-settings.js';
import { OverlayBox } from '../../src/tui/overlay-box.js';
import { selectListTheme } from '../../src/tui/theme.js';
import { FakeTerminal } from '../helpers/fake-terminal.js';

const apps: App[] = [];

function newApp(
  display: Partial<DisplaySettings> = {},
  extra: Partial<AppOptions> = {},
  callbacks: Partial<AppCallbacks> = {},
): { app: App; terminal: FakeTerminal } {
  const terminal = new FakeTerminal(100, 30);
  const app = new App(
    { onSubmit: () => {}, onAbort: () => {}, onExit: () => {}, ...callbacks },
    '/tmp/project',
    { display: { ...DEFAULT_DISPLAY_SETTINGS, ...display }, terminal, ...extra },
  );
  apps.push(app);
  return { app, terminal };
}

function fakeDiagnostics() {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    recordKeypress: vi.fn(),
    recordRenderRequested: vi.fn(),
    recordRenderCompleted: vi.fn(),
    recordTranscriptMutation: vi.fn(),
  };
}

beforeEach(() => {
  logDebugSpy.mockClear();
  logErrorSpy.mockClear();
  logWarnSpy.mockClear();
});

afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
  vi.useRealTimers();
});

describe('App status spinner', () => {
  it('shows the spinner with breathing room in the status region', () => {
    const { app } = newApp();
    app.showStatusSpinner('Thinking...');
    expect(app.statusContainer.children).toHaveLength(2);
  });

  it('replaces the previous status indicator cleanly', () => {
    const { app } = newApp();
    app.showStatusSpinner('Thinking...');
    app.showStatusSpinner('Still thinking...');
    expect(app.statusContainer.children).toHaveLength(2);
  });

  it('keeps drawing while the spinner is up', async () => {
    vi.useFakeTimers();
    const { app, terminal } = newApp({ mode: 'inline' });
    app.start();
    app.showStatusSpinner('Thinking...');
    await vi.advanceTimersByTimeAsync(50);
    const before = terminal.writes.length;

    await vi.advanceTimersByTimeAsync(1_100);

    expect(terminal.writes.length).toBeGreaterThan(before);
  });
});

describe('App lifecycle', () => {
  it.each(['inline', 'fullscreen'] as const)('shows shutdown immediately and blocks input in %s mode', (mode) => {
    const onSubmit = vi.fn();
    const onAbort = vi.fn();
    const onExit = vi.fn(() => app.beginShutdown());
    const { app, terminal } = newApp({ mode }, {}, { onSubmit, onAbort, onExit });
    app.start();
    app.showStatusSpinner('Thinking…');
    terminal.type('\x03');
    const before = terminal.writes.length;
    terminal.type('\x03');

    const shutdownFrame = terminal.plainOutput(before);
    expect(shutdownFrame).toContain('Shutting down…');
    expect(shutdownFrame).not.toContain('Press Ctrl+C again to exit');
    expect(app.statusContainer.children).toHaveLength(0);

    app.showStatusSpinner('Working…');
    app.focusEditor();
    terminal.type('hello');
    terminal.type('\r');
    terminal.type('\x03');
    expect(app.editor.getText()).toBe('');
    expect(app.statusContainer.children).toHaveLength(0);
    expect(app.statusBar.render(100).join('')).toContain('Shutting down…');
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('starts and stops freeze diagnostics with the app', () => {
    const diagnostics = fakeDiagnostics();
    const { app } = newApp({}, { diagnostics: diagnostics as never });
    app.start();
    app.stop();
    expect(diagnostics.start).toHaveBeenCalledTimes(1);
    expect(diagnostics.stop).toHaveBeenCalledTimes(1);
  });

  it('is idempotent when stop is called more than once', () => {
    const diagnostics = fakeDiagnostics();
    const { app, terminal } = newApp({}, { diagnostics: diagnostics as never });
    app.start();
    app.stop();
    app.stop();
    app.stop();
    // A signal handler racing shutdown() cannot double-tear-down the terminal.
    expect(diagnostics.stop).toHaveBeenCalledTimes(1);
    expect(terminal.stops).toBe(1);
  });

  it('prints the conversation to the scrollback when fullscreen exits', () => {
    const { app, terminal } = newApp({ mode: 'fullscreen' });
    app.start();
    app.transcript.addNotification('Marker', 'conversation-marker');
    app.tui.renderNow();

    const before = terminal.writes.length;
    app.stop();

    expect(terminal.plainOutput(before)).toContain('conversation-marker');
  });
});

describe('App render recovery', () => {
  /** A component whose first render throws, as a broken renderer would. */
  function throwOnce(): Component {
    let thrown = false;
    return {
      render: () => {
        if (!thrown) {
          thrown = true;
          throw new Error('render boom');
        }
        return ['recovered-row'];
      },
      invalidate: () => {},
    };
  }

  it.each(['inline', 'fullscreen'] as const)('redraws after a failed %s frame instead of crashing', (mode) => {
    const diagnostics = fakeDiagnostics();
    const { app, terminal } = newApp({ mode }, { diagnostics: diagnostics as never });
    app.start();
    app.chatContainer.addChild(throwOnce());

    app.tui.renderNow();

    expect(logErrorSpy).toHaveBeenCalledWith('[TUI] render failed', expect.objectContaining({ message: 'render boom', mode }));
    expect(logWarnSpy).toHaveBeenCalledWith('[TUI] render recovered via forced redraw');
    expect(terminal.plainOutput()).toContain('recovered-row');
    expect(diagnostics.recordRenderCompleted).toHaveBeenCalled();
  });

  it('logs a traced render start and end for the next frame only', () => {
    const { app } = newApp();
    app.start();
    app.traceNextRender('tool-start:Write:tool-1');
    app.tui.renderNow();
    app.tui.renderNow();

    const starts = logDebugSpy.mock.calls.filter(([message]) => message === '[TUI] render start');
    expect(starts).toEqual([['[TUI] render start', { reasons: ['tool-start:Write:tool-1'] }]]);
    expect(logDebugSpy).toHaveBeenCalledWith('[TUI] render end', expect.objectContaining({
      reasons: ['tool-start:Write:tool-1'],
    }));
  });
});

describe('App inline prompts', () => {
  it('shows the prompt above the editor, not in the transcript', () => {
    const { app } = newApp();
    void app.showPermissionPrompt('Bash', { command: 'ls' });
    expect(app.promptContainer.children).toHaveLength(1);
    expect(app.chatContainer.children).toHaveLength(0);
    expect(app.editor.activePermissionPrompt).toBe(app.promptContainer.children[0]);
  });

  it('resolves from an external decision and tears down the prompt', async () => {
    const { app } = newApp();
    let resolveExternal!: (decision: 'allow' | 'deny') => void;
    const external = new Promise<'allow' | 'deny'>((resolve) => { resolveExternal = resolve; });

    const result = app.showPermissionPrompt('Bash', { command: 'ls' }, external);
    expect(app.promptContainer.children).toHaveLength(1);
    resolveExternal('deny');

    expect(await result).toEqual({ decision: 'deny' });
    expect(app.promptContainer.children).toHaveLength(0);
    expect(app.editor.activePermissionPrompt).toBeNull();
  });

  it('keeps the inline answer and ignores a late external decision', async () => {
    const { app } = newApp();
    let resolveExternal!: (decision: 'allow' | 'deny') => void;
    const external = new Promise<'allow' | 'deny'>((resolve) => { resolveExternal = resolve; });

    const result = app.showPermissionPrompt('Bash', { command: 'ls' }, external);
    // Enter on the first choice ("Allow"), routed through the editor as typed input.
    app.editor.handleInput('\r');
    expect(await result).toEqual({ decision: 'allow' });

    resolveExternal('deny');
    await Promise.resolve();
    expect(app.promptContainer.children).toHaveLength(0);
  });
});

describe('App display settings', () => {
  it('switches modes live and keeps the editor focused', () => {
    const { app } = newApp({ mode: 'fullscreen' });
    app.start();
    expect(app.displayMode).toBe('fullscreen');

    const result = app.applyDisplaySettings({ ...app.getDisplaySettings(), mode: 'inline' });

    expect(result).toEqual({ applied: true });
    expect(app.displayMode).toBe('inline');
    expect(app.tui.mode).toBe('regular');
    expect((app.tui as unknown as { getFocusedComponent(): unknown }).getFocusedComponent()).toBe(app.editor);
  });
});

describe('fullscreen overlay dismissal', () => {
  function click(app: App, terminal: FakeTerminal, label: string): void {
    app.tui.renderNow();
    const lines = (app.tui as TuiAltScreen).getScreenLines().map(stripTerminalSequences);
    const row = lines.findIndex((line) => line.includes(label));
    expect(row, label).toBeGreaterThanOrEqual(0);
    const line = lines[row]!;
    const column = visibleWidth(line.slice(0, line.indexOf(label)));
    terminal.type(`\x1b[<0;${column + 1};${row + 1}M`);
    terminal.type(`\x1b[<0;${column + 1};${row + 1}m`);
  }

  it('closes Settings without activating the footer beneath the click', async () => {
    const onSubmit = vi.fn();
    const { app, terminal } = newApp({ mode: 'fullscreen' }, {}, { onSubmit });
    app.start();
    app.editor.setText('unfinished draft');
    app.updateStatus({ effortLevel: 'high' });
    const update = vi.fn();
    await settingsCommand.handler({
      getApp: () => app,
      getDisplayPreferences: () => ({ get: () => DEFAULT_DISPLAY_SETTINGS, update }),
      getGeneralPreferences: () => ({
        get: () => ({ terminalTitle: 'dynamic', updateCheck: true, agentMode: 'passthrough' }),
        agentModeInForce: () => 'passthrough',
      }),
      getAgent: () => null,
      getProvider: () => 'anthropic',
      getModelId: () => 'test',
      getEffectiveEffort: () => 'high',
    } as never, []);

    click(app, terminal, 'Settings');
    expect(app.tui.hasOverlay()).toBe(true);
    terminal.type('\x1b[<0;1;1M');
    terminal.type('\x1b[<32;3;1M');
    terminal.type('\x1b[<0;3;1m');
    expect(app.tui.hasOverlay()).toBe(true);

    click(app, terminal, 'E:High');
    expect(app.tui.hasOverlay()).toBe(false);
    expect((app.tui as TuiAltScreen).getFocusedComponent()).toBe(app.editor);
    expect(app.editor.getText()).toBe('unfinished draft');
    expect(update).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    click(app, terminal, 'E:High');
    expect(onSubmit.mock.calls).toEqual([['/effort']]);
  });

  it('cancels only the topmost picker, even when the click lands on a picker behind it', async () => {
    const { app, terminal } = newApp({ mode: 'fullscreen' });
    app.start();
    const agent = {
      modelContextWindow: 200_000,
      effectiveContextWindow: 200_000,
      contextWindowLimit: null,
      setContextWindowLimit: vi.fn(),
    };
    const session = { getApp: () => app, getAgent: () => agent };
    await contextWindowCommand.handler(session as never, []);
    const firstPicker = (app.tui as TuiAltScreen).getFocusedComponent();
    const list = new SelectList([{ value: 'item', label: 'Item' }], 1, selectListTheme);
    const top = app.tui.showOverlay(new OverlayBox(list, 'Another picker'), { anchor: 'top-left', width: 24 });
    const cancelled = new Promise<void>((resolve) => {
      list.onCancel = () => {
        top.hide();
        resolve();
      };
    });

    click(app, terminal, '20k  (10%)');
    expect(top.getBounds()).toBeUndefined();
    await cancelled;
    expect(app.tui.hasOverlay()).toBe(true);
    expect((app.tui as TuiAltScreen).getFocusedComponent()).toBe(firstPicker);
    expect(agent.setContextWindowLimit).not.toHaveBeenCalled();

    click(app, terminal, '20k  (10%)');
    expect(agent.setContextWindowLimit.mock.calls).toEqual([[20_000]]);
    expect(app.tui.hasOverlay()).toBe(false);
  });

  it('dismisses a visible picker after the editor regains keyboard focus', async () => {
    const { app, terminal } = newApp({ mode: 'fullscreen' });
    app.start();
    const agent = { modelContextWindow: 200_000, contextWindowLimit: null, setContextWindowLimit: vi.fn() };
    await contextWindowCommand.handler({ getApp: () => app, getAgent: () => agent } as never, []);
    app.focusEditor();
    app.tui.renderNow();
    terminal.type('\x1b[<0;1;1M');
    terminal.type('\x1b[<0;1;1m');
    expect(app.tui.hasOverlay()).toBe(false);
    expect(agent.setContextWindowLimit).not.toHaveBeenCalled();
  });
});
