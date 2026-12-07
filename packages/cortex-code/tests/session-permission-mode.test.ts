/**
 * The session's permission mode: what the broker decides with, what the
 * footer shows, Shift+Tab, and the hint for the retired /yolo command.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function currentHome(): string {
  const g = globalThis as { __sessionPermissionModeHome?: string };
  if (!g.__sessionPermissionModeHome) {
    g.__sessionPermissionModeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mode-home-'));
  }
  return g.__sessionPermissionModeHome;
}
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => currentHome() };
});

import { createFakeApp } from './helpers/fake-app.js';
import { makeSession } from './helpers/duplex-harness.js';

let cwd: string;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-mode-ws-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

interface ModeInternals {
  app: unknown;
  permissions: { getMode: () => string };
  turns: { submit: (text: string) => Promise<unknown> };
  handleInput: (text: string) => Promise<void>;
}

describe('Session permission mode', () => {
  it('starts in the mode it was given, and the broker decides with it', () => {
    const { session, internals } = makeSession(cwd, { permissionMode: 'ask' });
    const mode = internals as unknown as ModeInternals;
    expect(session.getPermissionMode()).toBe('ask');
    expect(mode.permissions.getMode()).toBe('ask');
  });

  it('shows a change in the footer and hands it to the broker at once', () => {
    const { session, internals } = makeSession(cwd, { permissionMode: 'auto' });
    const app = createFakeApp();
    internals.app = app;
    const mode = internals as unknown as ModeInternals;

    session.setPermissionMode('bypass');

    expect(app.statusState['permissionMode']).toBe('bypass');
    expect(mode.permissions.getMode()).toBe('bypass');
  });

  it('toggles between ask and auto, and out of bypass to ask, never into bypass', () => {
    const { session, internals } = makeSession(cwd, { permissionMode: 'auto' });
    const app = createFakeApp();
    internals.app = app;

    session.togglePermissionMode();
    expect(session.getPermissionMode()).toBe('ask');
    expect(app.statusState['permissionMode']).toBe('ask');
    session.togglePermissionMode();
    expect(session.getPermissionMode()).toBe('auto');

    session.setPermissionMode('bypass');
    session.togglePermissionMode();
    expect(session.getPermissionMode()).toBe('ask');
  });

  it('answers a typed /yolo with the hint, instead of sending it to the agent', async () => {
    const { internals } = makeSession(cwd);
    const app = createFakeApp();
    internals.app = app;
    const mode = internals as unknown as ModeInternals;
    const submit = vi.spyOn(mode.turns, 'submit').mockResolvedValue({ kind: 'completed' });

    // Precondition: an ordinary slash-looking prompt does reach the agent.
    await mode.handleInput('/not-a-command at all');
    expect(submit).toHaveBeenCalledTimes(1);

    await mode.handleInput('/yolo');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(app.transcript['addNotification']).toHaveBeenCalledWith('Unknown command', expect.stringContaining('/permissions bypass'));
  });

  it('forgets what the classifier was told and the folders reads were allowed from on a fresh conversation', () => {
    const { session, internals } = makeSession(cwd, { permissionMode: 'auto' });
    const fresh = internals as unknown as {
      judge: { reset: () => void };
      permissions: { resetSessionGrants: () => void };
    };
    const judgeReset = vi.spyOn(fresh.judge, 'reset');
    const grantsReset = vi.spyOn(fresh.permissions, 'resetSessionGrants');
    session.resetClassifier();
    expect(judgeReset).toHaveBeenCalledOnce();
    expect(grantsReset).toHaveBeenCalledOnce();
  });
});
