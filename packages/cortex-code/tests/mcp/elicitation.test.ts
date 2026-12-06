/**
 * The session's MCP elicitation handler: who gets asked, in what order, and
 * what goes back to the server. The prompt itself is faked here (its keys
 * are covered in tests/tui/elicitation-prompt.test.ts); the App's own abort
 * dismissal runs against the real App at the end.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { logWarnSpy } = vi.hoisted(() => ({ logWarnSpy: vi.fn() }));
vi.mock('../../src/logger.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: logWarnSpy },
}));

import type { McpElicitationRequest, McpElicitationResult } from '@animus-labs/cortex';
import { createElicitationHandler, type ElicitationApp } from '../../src/mcp/elicitation.js';
import { PromptLock } from '../../src/permissions/prompt-lock.js';
import { App } from '../../src/tui/app.js';
import { DEFAULT_DISPLAY_SETTINGS } from '../../src/config/display-settings.js';
import { FakeTerminal } from '../helpers/fake-terminal.js';

function formRequest(signal = new AbortController().signal, serverName = 'github'): McpElicitationRequest {
  return {
    mode: 'form',
    serverName,
    message: 'Which repo?',
    requestedSchema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] },
    signal,
  };
}

function urlRequest(url = 'https://auth.example.com/go', signal = new AbortController().signal): McpElicitationRequest {
  return { mode: 'url', serverName: 'pay', message: 'Sign in', url, elicitationId: 'e1', signal };
}

/** A fake app whose prompts the test answers by hand, in the order they were shown. */
function fakeApp() {
  const shown: Array<{ request: McpElicitationRequest; answer: (r: McpElicitationResult) => void }> = [];
  const notes: Array<[string, string]> = [];
  const app: ElicitationApp = {
    showElicitationPrompt: vi.fn((request: McpElicitationRequest) =>
      new Promise<McpElicitationResult>((resolve) => {
        shown.push({ request, answer: resolve });
        request.signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
      })),
    transcript: { addNotification: vi.fn((title: string, body: string) => { notes.push([title, body]); }) },
  };
  return { app, shown, notes };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => { logWarnSpy.mockClear(); });

describe('createElicitationHandler with no one to ask', () => {
  it('declines, logs a warning and reports it, never silently', async () => {
    const onUnattended = vi.fn();
    const handler = createElicitationHandler({ getApp: () => null, promptLock: new PromptLock(), onUnattended });
    const request = formRequest();

    await expect(handler(request)).resolves.toEqual({ action: 'decline' });
    expect(onUnattended).toHaveBeenCalledWith(request);
    expect(logWarnSpy).toHaveBeenCalledWith(expect.stringContaining('Declined an MCP elicitation'), expect.objectContaining({ serverName: 'github' }));
  });
});

describe('createElicitationHandler with the TUI', () => {
  it('returns the prompt answer: accept with content, decline, cancel', async () => {
    const { app, shown } = fakeApp();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock() });

    for (const answer of [
      { action: 'accept', content: { repo: 'a/b' } },
      { action: 'decline' },
      { action: 'cancel' },
    ] as McpElicitationResult[]) {
      const pending = handler(formRequest());
      await tick();
      shown.at(-1)!.answer(answer);
      await expect(pending).resolves.toEqual(answer);
    }
  });

  it('queues a second request until the first is answered', async () => {
    const { app, shown } = fakeApp();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock() });

    const first = handler(formRequest(undefined, 'one'));
    const second = handler(formRequest(undefined, 'two'));
    await tick();
    expect(shown.map(s => s.request.serverName)).toEqual(['one']);

    shown[0]!.answer({ action: 'decline' });
    await first;
    await tick();
    expect(shown.map(s => s.request.serverName)).toEqual(['one', 'two']);
    shown[1]!.answer({ action: 'accept', content: { repo: 'x' } });
    await expect(second).resolves.toEqual({ action: 'accept', content: { repo: 'x' } });
  });

  it('waits behind a tool or network prompt holding the shared lock', async () => {
    const { app, shown } = fakeApp();
    const lock = new PromptLock();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: lock });
    const releasePermission = await lock.acquire();

    const pending = handler(formRequest());
    await tick();
    expect(shown).toHaveLength(0);

    releasePermission();
    await tick();
    expect(shown).toHaveLength(1);
    shown[0]!.answer({ action: 'decline' });
    await expect(pending).resolves.toEqual({ action: 'decline' });
    expect(lock.isHeld).toBe(false);
  });

  it('cancels a queued request withdrawn before its turn, without ever showing it', async () => {
    const { app, shown } = fakeApp();
    const lock = new PromptLock();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: lock });
    const release = await lock.acquire();
    const controller = new AbortController();

    const pending = handler(formRequest(controller.signal));
    controller.abort();
    await expect(pending).resolves.toEqual({ action: 'cancel' });

    release();
    await tick();
    expect(shown).toHaveLength(0);
    expect(lock.isHeld).toBe(false);
  });

  it('cancels and notes it when the server withdraws a showing request, and frees the lock', async () => {
    const { app, shown, notes } = fakeApp();
    const lock = new PromptLock();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: lock });
    const controller = new AbortController();

    const pending = handler(formRequest(controller.signal));
    await tick();
    expect(shown).toHaveLength(1);
    controller.abort();

    await expect(pending).resolves.toEqual({ action: 'cancel' });
    expect(notes.some(([, body]) => body.includes('withdrew'))).toBe(true);
    expect(lock.isHeld).toBe(false);
  });

  it('declines a form with a required field it cannot render, saying why', async () => {
    const { app, shown, notes } = fakeApp();
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock() });
    const request: McpElicitationRequest = {
      ...formRequest(),
      requestedSchema: { type: 'object', properties: { nested: { type: 'object' } }, required: ['nested'] },
    } as McpElicitationRequest;

    await expect(handler(request)).resolves.toEqual({ action: 'decline' });
    expect(shown).toHaveLength(0);
    expect(notes[0]![1]).toContain('nested');
  });
});

describe('createElicitationHandler URL mode', () => {
  it('opens the URL only after the user chose to open it', async () => {
    const { app, shown } = fakeApp();
    const openUrl = vi.fn(async () => {});
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock(), openUrl });

    const pending = handler(urlRequest());
    await tick();
    expect(shown).toHaveLength(1);
    expect(openUrl).not.toHaveBeenCalled();

    shown[0]!.answer({ action: 'accept' });
    await expect(pending).resolves.toEqual({ action: 'accept' });
    expect(openUrl).toHaveBeenCalledWith('https://auth.example.com/go');
  });

  it('never opens the URL on decline or cancel', async () => {
    const { app, shown } = fakeApp();
    const openUrl = vi.fn(async () => {});
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock(), openUrl });

    for (const answer of [{ action: 'decline' }, { action: 'cancel' }] as McpElicitationResult[]) {
      const pending = handler(urlRequest());
      await tick();
      shown.at(-1)!.answer(answer);
      await expect(pending).resolves.toEqual(answer);
    }
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('shows the URL to copy when the browser fails to open, still accepting', async () => {
    const { app, shown, notes } = fakeApp();
    const openUrl = vi.fn(async () => { throw new Error('no opener'); });
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock(), openUrl });

    const pending = handler(urlRequest());
    await tick();
    shown[0]!.answer({ action: 'accept' });
    await expect(pending).resolves.toEqual({ action: 'accept' });
    expect(notes.at(-1)![1]).toContain('https://auth.example.com/go');
  });

  it('declines a URL that is not http(s) without asking or opening', async () => {
    const { app, shown } = fakeApp();
    const openUrl = vi.fn(async () => {});
    const handler = createElicitationHandler({ getApp: () => app, promptLock: new PromptLock(), openUrl });

    await expect(handler(urlRequest('file:///etc/passwd'))).resolves.toEqual({ action: 'decline' });
    expect(shown).toHaveLength(0);
    expect(openUrl).not.toHaveBeenCalled();
  });
});

describe('App.showElicitationPrompt', () => {
  const apps: App[] = [];
  afterEach(() => { for (const app of apps.splice(0)) app.stop(); });

  function newApp(): App {
    const app = new App({ onSubmit: () => {}, onAbort: () => {}, onExit: () => {} }, '/tmp/project', {
      display: DEFAULT_DISPLAY_SETTINGS,
      terminal: new FakeTerminal(100, 30),
    });
    apps.push(app);
    return app;
  }

  it('takes the editor keys while up, and resolves with what the user chose', async () => {
    const app = newApp();
    const result = app.showElicitationPrompt(urlRequest());
    expect(app.promptContainer.children).toHaveLength(1);
    expect(app.editor.activePermissionPrompt).toBe(app.promptContainer.children[0]);

    app.editor.handleInput('\x1b[B');
    app.editor.handleInput('\r');
    await expect(result).resolves.toEqual({ action: 'decline' });
    expect(app.promptContainer.children).toHaveLength(0);
    expect(app.editor.activePermissionPrompt).toBeNull();
  });

  it('dismisses the prompt with cancel when the signal aborts', async () => {
    const app = newApp();
    const controller = new AbortController();
    const result = app.showElicitationPrompt(formRequest(controller.signal));
    expect(app.promptContainer.children).toHaveLength(1);

    controller.abort();
    await expect(result).resolves.toEqual({ action: 'cancel' });
    expect(app.promptContainer.children).toHaveLength(0);
    expect(app.editor.activePermissionPrompt).toBeNull();
  });

  it('never shows a prompt for an already-aborted request', async () => {
    const app = newApp();
    const controller = new AbortController();
    controller.abort();
    await expect(app.showElicitationPrompt(formRequest(controller.signal))).resolves.toEqual({ action: 'cancel' });
    expect(app.promptContainer.children).toHaveLength(0);
  });
});
