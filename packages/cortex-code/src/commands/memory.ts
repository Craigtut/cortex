import { SelectList, type SelectItem } from '@earendil-works/pi-tui';
import type { ObservationalMemory } from '@animus-labs/cortex';
import type { Command, CommandSession } from './index.js';
import { compactContext } from './compact.js';
import { selectListTheme } from '../tui/theme.js';
import { OverlayBox } from '../tui/overlay-box.js';
import { ScrollableViewer } from '../tui/scrollable-viewer.js';

/**
 * What observational memory holds, and the one thing to do with it: the
 * footer's "mem" count opens this. The title says how much is recorded and
 * whether the observer or reflector is running; the menu shows the
 * observations themselves, or compacts now.
 */
export const memoryCommand: Command = {
  name: 'memory',
  description: 'See what memory has recorded, or compact now',
  handler: async (session) => {
    const app = session.getApp();
    const memory = session.getAgent()?.getCompactionManager().memory;
    if (!app || !memory) return;

    const recorded = memory.hasObservations();
    const items: SelectItem[] = [
      {
        value: 'view',
        label: 'View observations',
        description: recorded ? 'What memory has recorded so far' : 'Nothing recorded yet',
      },
      { value: 'compact', label: 'Compact now', description: 'Move older messages into memory' },
    ];
    const list = new SelectList(items, items.length, selectListTheme);
    const handle = app.tui.showOverlay(new OverlayBox(list, memoryTitle(memory)), {
      anchor: 'center',
      width: '50%',
      maxHeight: 8,
    });

    const choice = await new Promise<string | null>((resolve) => {
      list.onSelect = (item) => resolve(item.value);
      list.onCancel = () => resolve(null);
    });
    handle.hide();
    app.focusEditor();

    if (choice === 'view') showObservations(session);
    if (choice === 'compact') await compactContext(session);
  },
};

/** "Memory · 12.3k tokens · observing". */
export function memoryTitle(memory: Pick<ObservationalMemory, 'getObservationTokenCount' | 'isObserverInFlight' | 'isReflectorInFlight'>): string {
  const tokens = memory.getObservationTokenCount();
  const size = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
  const activity = memory.isReflectorInFlight() ? ' · reflecting' : memory.isObserverInFlight() ? ' · observing' : '';
  return `Memory · ${size} tokens${activity}`;
}

function showObservations(session: Pick<CommandSession, 'getAgent' | 'getApp'>): void {
  const app = session.getApp();
  const memory = session.getAgent()?.getCompactionManager().memory;
  if (!app || !memory) return;
  if (!memory.hasObservations()) {
    app.transcript.addNotification('Memory', 'Nothing recorded yet. Memory starts recording as the context fills.');
    return;
  }
  const viewer = new ScrollableViewer(memoryTitle(memory), memory.getObservations(), () => {
    handle.hide();
    app.focusEditor();
  });
  const handle = app.tui.showOverlay(viewer, { anchor: 'center', width: '90%', maxHeight: '90%' });
}
