/**
 * App against the real pi-tui screens and a fake terminal: the status
 * spinner, lifecycle, render recovery, inline prompts, and display settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Component } from '@earendil-works/pi-tui';

const { logDebugSpy, logErrorSpy, logWarnSpy } = vi.hoisted(() => ({
  logDebugSpy: vi.fn(),
  logErrorSpy: vi.fn(),
  logWarnSpy: vi.fn(),
}));

vi.mock('../../src/logger.js', () => ({
  log: { debug: logDebugSpy, info: vi.fn(), error: logErrorSpy, warn: logWarnSpy },
}));

import { App, type AppCallbacks, type AppOptions } from '../../src/tui/app.js';
import { DEFAULT_DISPLAY_SETTINGS, type DisplaySettings } from '../../src/config/display-settings.js';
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
