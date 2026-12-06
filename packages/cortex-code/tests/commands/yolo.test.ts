import { describe, expect, it, vi } from 'vitest';
import type { SelectList } from '@earendil-works/pi-tui';
import { yoloCommand } from '../../src/commands/yolo.js';
import type { CommandSession } from '../../src/commands/index.js';

function setup(yolo: boolean) {
  let overlay: { innerComponent: SelectList } | null = null;
  const app = {
    tui: { showOverlay: vi.fn((component) => { overlay = component; return { hide: vi.fn() }; }) },
    transcript: { addNotification: vi.fn() },
  };
  const session = {
    getApp: () => app,
    getYoloMode: () => yolo,
    setYoloMode: vi.fn(),
  } as unknown as CommandSession & { setYoloMode: ReturnType<typeof vi.fn> };
  return { app, session, list: () => overlay!.innerComponent };
}

describe('/yolo', () => {
  it('turns on after confirmation and leaves the footer to show it', async () => {
    const t = setup(false);
    await yoloCommand.handler(t.session, []);
    expect(t.session.setYoloMode).not.toHaveBeenCalled();

    t.list().onSelect?.({ value: 'enable', label: 'Enable YOLO mode' });

    expect(t.session.setYoloMode).toHaveBeenCalledWith(true);
    expect(t.app.transcript.addNotification).not.toHaveBeenCalled();
  });

  it('turns off without a transcript notice', async () => {
    const t = setup(true);
    await yoloCommand.handler(t.session, []);
    expect(t.session.setYoloMode).toHaveBeenCalledWith(false);
    expect(t.app.transcript.addNotification).not.toHaveBeenCalled();
  });
});
