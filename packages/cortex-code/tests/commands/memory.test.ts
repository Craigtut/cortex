import { describe, expect, it, vi } from 'vitest';
import type { SelectList } from '@earendil-works/pi-tui';

const compactContext = vi.fn(async () => {});
vi.mock('../../src/commands/compact.js', () => ({ compactContext: (...args: unknown[]) => compactContext(...(args as [])) }));

const { memoryCommand, memoryTitle } = await import('../../src/commands/memory.js');

function setup(observations = 'Date: today\n* user prefers tabs') {
  const overlays: Array<{ innerComponent?: SelectList; render(width: number): string[] }> = [];
  const app = {
    tui: { showOverlay: vi.fn((component) => { overlays.push(component); return { hide: vi.fn() }; }) },
    focusEditor: vi.fn(),
    transcript: { addNotification: vi.fn() },
  };
  const memory = {
    hasObservations: () => observations !== '',
    getObservations: () => observations,
    getObservationTokenCount: () => 12_345,
    isObserverInFlight: () => true,
    isReflectorInFlight: () => false,
  };
  const session = { getApp: () => app, getAgent: () => ({ getCompactionManager: () => ({ memory }) }) };
  return { session: session as never, app, overlays };
}

describe('/memory', () => {
  it('titles the menu with what memory holds and what it is doing', () => {
    expect(memoryTitle({ getObservationTokenCount: () => 12_345, isObserverInFlight: () => true, isReflectorInFlight: () => false }))
      .toBe('Memory · 12.3k tokens · observing');
    expect(memoryTitle({ getObservationTokenCount: () => 0, isObserverInFlight: () => false, isReflectorInFlight: () => false }))
      .toBe('Memory · 0 tokens');
  });

  it('shows the observations in a viewer', async () => {
    const t = setup();
    const done = memoryCommand.handler(t.session, []);
    t.overlays[0]!.innerComponent!.onSelect?.({ value: 'view', label: 'View observations' });
    await done;
    expect(t.overlays).toHaveLength(2);
    expect(t.overlays[1]!.render(80).join('\n')).toContain('user prefers tabs');
  });

  it('says so instead of opening an empty viewer', async () => {
    const t = setup('');
    const done = memoryCommand.handler(t.session, []);
    t.overlays[0]!.innerComponent!.onSelect?.({ value: 'view', label: 'View observations' });
    await done;
    expect(t.overlays).toHaveLength(1);
    expect(t.app.transcript.addNotification).toHaveBeenCalledWith('Memory', expect.stringContaining('Nothing recorded yet'));
  });

  it('compacts on request', async () => {
    const t = setup();
    const done = memoryCommand.handler(t.session, []);
    t.overlays[0]!.innerComponent!.onSelect?.({ value: 'compact', label: 'Compact now' });
    await done;
    expect(compactContext).toHaveBeenCalledWith(t.session);
  });
});
