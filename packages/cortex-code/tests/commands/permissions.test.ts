import { describe, expect, it, vi } from 'vitest';
import type { SelectList } from '@earendil-works/pi-tui';
import { BYPASS_CONFIRMATION, createPermissionsCommand } from '../../src/commands/permissions.js';
import { getCommand, registerBuiltinCommands, retiredCommandHint, type CommandSession } from '../../src/commands/index.js';
import type { PermissionMode } from '../../src/permissions/mode.js';

function setup(mode: PermissionMode, refusal: string | null = null) {
  let overlay: { activeChild: SelectList } | null = null;
  const app = {
    tui: { showOverlay: vi.fn((component) => { overlay = component; return { hide: vi.fn() }; }) },
    transcript: { addNotification: vi.fn() },
    focusEditor: vi.fn(),
  };
  let current = mode;
  const session = {
    getApp: () => app,
    getPermissionMode: () => current,
    setPermissionMode: vi.fn((next: PermissionMode) => { current = next; }),
  } as unknown as CommandSession & { setPermissionMode: ReturnType<typeof vi.fn> };
  const bypassRefusal = vi.fn(async () => refusal);
  const command = createPermissionsCommand({ bypassRefusal });
  return { app, session, command, bypassRefusal, list: () => overlay!.activeChild, overlayShown: () => overlay !== null };
}

describe('/permissions', () => {
  it('with no argument shows the current mode and what each mode does, changing nothing', async () => {
    const t = setup('auto');
    await t.command.handler(t.session, []);
    expect(t.session.setPermissionMode).not.toHaveBeenCalled();
    const [title, body] = t.app.transcript.addNotification.mock.calls[0]!;
    expect(title).toBe('Permissions');
    expect(body).toContain('Permission mode: auto');
    expect(body).toMatch(/> auto\s+A safety classifier/);
    expect(body).toMatch(/ {2}ask\s+You approve/);
    expect(body).toContain('bypass');
    expect(body).toContain('Shift+Tab');
  });

  it('switches to ask and auto at once, without a confirmation', async () => {
    const t = setup('auto');
    await t.command.handler(t.session, ['ask']);
    expect(t.session.setPermissionMode).toHaveBeenLastCalledWith('ask');
    await t.command.handler(t.session, ['auto']);
    expect(t.session.setPermissionMode).toHaveBeenLastCalledWith('auto');
    expect(t.overlayShown()).toBe(false);
  });

  it('asks for confirmation before bypass, saying what it turns off and what still holds', async () => {
    const t = setup('ask');
    const done = t.command.handler(t.session, ['bypass']);
    await vi.waitFor(() => expect(t.overlayShown()).toBe(true));
    expect(t.session.setPermissionMode).not.toHaveBeenCalled();
    for (const words of ['without asking', 'floor', 'git hooks', 'leaves the sandbox', 'deleting', 'project']) {
      expect(BYPASS_CONFIRMATION).toContain(words);
    }

    t.list().onSelect?.({ value: 'confirm', label: 'Bypass permissions' });
    await done;
    expect(t.session.setPermissionMode).toHaveBeenCalledWith('bypass');
  });

  it('stays in the current mode when the bypass confirmation is cancelled', async () => {
    const t = setup('auto');
    const done = t.command.handler(t.session, ['bypass']);
    await vi.waitFor(() => expect(t.overlayShown()).toBe(true));
    t.list().onCancel?.();
    await done;
    expect(t.session.setPermissionMode).not.toHaveBeenCalled();
  });

  it('refuses bypass as root outside a container, before any confirmation', async () => {
    const t = setup('auto', 'Refusing to bypass permissions as root outside a container.');
    await t.command.handler(t.session, ['bypass']);
    expect(t.bypassRefusal).toHaveBeenCalledOnce();
    expect(t.overlayShown()).toBe(false);
    expect(t.session.setPermissionMode).not.toHaveBeenCalled();
    expect(t.app.transcript.addNotification).toHaveBeenCalledWith('Permissions', expect.stringContaining('root'));
  });

  it('rejects an unknown mode', async () => {
    const t = setup('auto');
    await t.command.handler(t.session, ['yes']);
    expect(t.session.setPermissionMode).not.toHaveBeenCalled();
    expect(t.app.transcript.addNotification).toHaveBeenCalledWith('Permissions', expect.stringContaining('Unknown mode'));
  });
});

describe('the retired yolo command', () => {
  it('is gone, and typing it points at /permissions bypass', () => {
    registerBuiltinCommands();
    expect(getCommand('permissions')).toBeDefined();
    expect(getCommand('yolo')).toBeUndefined();
    expect(retiredCommandHint('yolo')).toContain('/permissions bypass');
    expect(retiredCommandHint('permissions')).toBeUndefined();
    expect(retiredCommandHint('toString')).toBeUndefined();
  });
});
