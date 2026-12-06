import { SelectList, type SelectItem } from '@earendil-works/pi-tui';
import type { Command } from './index.js';
import { selectListTheme } from '../tui/theme.js';
import { OverlayBox } from '../tui/overlay-box.js';

export const contextWindowCommand: Command = {
  name: 'context-window',
  description: 'Adjust context window limit',
  handler: async (session) => {
    const agent = session.getAgent();
    const app = session.getApp();
    if (!agent || !app) return;

    const maxWindow = agent.modelContextWindow;
    const currentValue = agent.contextWindowLimit === null ? 'default' : String(agent.effectiveContextWindow);

    const items: SelectItem[] = [{ value: 'default', label: 'Default' }];
    for (let pct = 10; pct <= 100; pct += 10) {
      const tokens = Math.round((maxWindow * pct) / 100);
      const label = `${(tokens / 1000).toFixed(0)}k  (${pct}%)`;
      items.push({ value: String(tokens), label });
    }

    const currentIndex = items.findIndex(item => item.value === currentValue);
    const current = items[currentIndex];
    if (current) current.label += ' \u2190 current';
    const list = new SelectList(items, items.length, selectListTheme);
    if (current) list.setSelectedIndex(currentIndex);
    const overlayBox = new OverlayBox(list, 'Context Window Limit');
    const handle = app.tui.showOverlay(overlayBox, {
      anchor: 'center',
      width: '50%',
      maxHeight: 16,
    });

    list.onSelect = (item) => {
      const limit = item.value === 'default' ? null : Number(item.value);
      agent.setContextWindowLimit(limit);
      handle.hide();
      app.updateStatus({ contextTokenLimit: agent.effectiveContextWindow });
    };

    list.onCancel = () => {
      handle.hide();
    };
  },
};
