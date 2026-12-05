import { describe, expect, it, vi } from 'vitest';
import { SettingsPanel, type SettingsTab } from '../../src/tui/settings-panel.js';

const plain = (s: string) => s;
const theme = {
  list: { label: plain, value: plain, description: plain, cursor: '> ', hint: plain },
  activeTab: (s: string) => `[${s}]`,
  inactiveTab: (s: string) => ` ${s} `,
  separator: plain,
};

function tabs(onChange = vi.fn()): SettingsTab[] {
  return [
    { id: 'a', label: 'Alpha', items: [{ id: 'a1', label: 'A one', currentValue: 'x', values: ['x', 'y'] }], onChange },
    { id: 'b', label: 'Beta', items: [{ id: 'b1', label: 'B one', currentValue: 'p', values: ['p', 'q'] }], onChange },
  ];
}

const click = (x: number, y: number) => ({
  type: 'click' as const, button: 'left' as const, x, y, screenX: x, screenY: y, width: 60, height: 10,
  shift: false, alt: false, ctrl: false,
});

describe('SettingsPanel', () => {
  it('shows the active tab in the header and its list below', () => {
    const lines = new SettingsPanel(tabs(), theme, vi.fn()).render(60).join('\n');
    expect(lines).toContain('[Alpha]');
    expect(lines).toContain('A one');
    expect(lines).not.toContain('B one');
  });

  it('switches tabs with Tab, Right, Shift+Tab and Left, wrapping around', () => {
    const panel = new SettingsPanel(tabs(), theme, vi.fn());
    panel.handleInput('\t');
    expect(panel.activeTabId).toBe('b');
    panel.handleInput('\x1b[C');
    expect(panel.activeTabId).toBe('a');
    panel.handleInput('\x1b[Z');
    expect(panel.activeTabId).toBe('b');
    panel.handleInput('\x1b[D');
    expect(panel.activeTabId).toBe('a');
  });

  it('sends other keys to the active tab\'s list', () => {
    const onChange = vi.fn();
    const panel = new SettingsPanel(tabs(onChange), theme, vi.fn());
    panel.handleInput('\t');
    panel.handleInput('\r');
    expect(onChange).toHaveBeenCalledWith('b1', 'q');
  });

  it('selects a tab when its label is clicked', () => {
    const panel = new SettingsPanel(tabs(), theme, vi.fn());
    // Header is "[Alpha]   Beta " : Beta starts at column 10.
    panel.handleMouse(click(11, 0));
    expect(panel.activeTabId).toBe('b');
    panel.handleMouse(click(1, 0));
    expect(panel.activeTabId).toBe('a');
  });

  it('keeps the same height on every tab', () => {
    const t = tabs();
    t[1]!.items[0]!.description = 'a long description that wraps onto more than one line at this width';
    const panel = new SettingsPanel(t, theme, vi.fn());
    const first = panel.render(30).length;
    panel.handleInput('\t');
    expect(panel.render(30).length).toBe(first);
  });
});

