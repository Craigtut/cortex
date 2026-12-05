import { describe, expect, it, vi } from 'vitest';
import { copyWith, type ClipboardDeps } from '../../src/terminal/clipboard.js';

function deps(overrides: Partial<ClipboardDeps> = {}): ClipboardDeps & { writes: string[] } {
  const writes: string[] = [];
  return {
    platform: 'darwin',
    env: {},
    writeTerminal: (data) => writes.push(data),
    nativeSetText: undefined,
    runCommand: vi.fn(async () => false),
    writes,
    ...overrides,
  };
}

const osc52 = (text: string) => `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;

describe('copyWith', () => {
  it('uses the native helper first and writes nothing to the terminal', async () => {
    const nativeSetText = vi.fn(async () => {});
    const d = deps({ nativeSetText });
    expect(await copyWith('hello', d)).toBe(true);
    expect(nativeSetText).toHaveBeenCalledWith('hello');
    expect(d.runCommand).not.toHaveBeenCalled();
    expect(d.writes).toEqual([]);
  });

  it('falls back to the platform command when the native helper fails', async () => {
    const d = deps({ nativeSetText: vi.fn(async () => { throw new Error('no'); }), runCommand: vi.fn(async () => true) });
    expect(await copyWith('hello', d)).toBe(true);
    expect(d.runCommand).toHaveBeenCalledWith('pbcopy', [], 'hello');
    expect(d.writes).toEqual([]);
  });

  it('tries the Linux tools the display offers, in order', async () => {
    const runCommand = vi.fn(async (command: string) => command === 'xsel');
    const d = deps({ platform: 'linux', env: { WAYLAND_DISPLAY: 'w', DISPLAY: ':0' }, runCommand });
    expect(await copyWith('x', d)).toBe(true);
    expect(runCommand.mock.calls.map(([command]) => command)).toEqual(['wl-copy', 'xclip', 'xsel']);
  });

  it('falls back to OSC 52 when nothing local could copy', async () => {
    const d = deps({ platform: 'linux' });
    expect(await copyWith('hello', d)).toBe(true);
    expect(d.writes).toEqual([osc52('hello')]);
  });

  it('also sends OSC 52 in a remote session, so the client clipboard gets it', async () => {
    const d = deps({ env: { SSH_CONNECTION: '1 2 3 4' }, runCommand: vi.fn(async () => true) });
    expect(await copyWith('hello', d)).toBe(true);
    expect(d.runCommand).toHaveBeenCalled();
    expect(d.writes).toEqual([osc52('hello')]);
  });

  it('reports a selection too large for OSC 52 when nothing local copied it', async () => {
    const d = deps({ platform: 'linux' });
    expect(await copyWith('x'.repeat(200_000), d)).toBe('Selection too large to copy');
    expect(d.writes).toEqual([]);
  });
});
