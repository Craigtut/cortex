/**
 * A tabbed settings panel: a tab header over one pi-tui SettingsList per tab.
 *
 * Tab / Shift+Tab and Left / Right switch tabs; everything else goes to the
 * active list (Up/Down, Enter/Space to change, Escape to close). In
 * fullscreen, clicking a tab selects it and clicks below reach the list.
 */

import {
  SettingsList,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type SettingItem,
  type SettingsListTheme,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui';

export interface SettingsTab {
  id: string;
  label: string;
  items: SettingItem[];
  onChange: (itemId: string, value: string) => void;
}

export interface SettingsPanelTheme {
  list: SettingsListTheme;
  activeTab: (label: string) => string;
  inactiveTab: (label: string) => string;
  separator: (text: string) => string;
}

/** Rows above the active list: the tab header and a blank line. */
const HEADER_ROWS = 2;
const TAB_GAP = 3;

export class SettingsPanel implements Component, Focusable {
  focused = false;
  /** Keep PageUp/PageDown here rather than scrolling the transcript behind the dialog. */
  readonly capturesViewportInput = true;

  private readonly lists: SettingsList[];
  private active = 0;

  constructor(
    private readonly tabs: readonly SettingsTab[],
    private readonly theme: SettingsPanelTheme,
    onCancel: () => void,
  ) {
    const rows = Math.max(...tabs.map((tab) => tab.items.length), 1);
    this.lists = tabs.map((tab) => new SettingsList(tab.items, rows, theme.list, tab.onChange, onCancel));
  }

  get activeTabId(): string {
    return this.tabs[this.active]!.id;
  }

  selectTab(id: string): void {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index >= 0) this.active = index;
  }

  /** Show a new value for one item, e.g. after a change was refused. */
  updateValue(tabId: string, itemId: string, value: string): void {
    const index = this.tabs.findIndex((tab) => tab.id === tabId);
    this.lists[index]?.updateValue(itemId, value);
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'tab') || matchesKey(data, 'right')) {
      this.active = (this.active + 1) % this.tabs.length;
      return;
    }
    if (matchesKey(data, 'shift+tab') || matchesKey(data, 'left')) {
      this.active = (this.active - 1 + this.tabs.length) % this.tabs.length;
      return;
    }
    this.lists[this.active]!.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.y === 0) {
      if (event.type !== 'click' || event.button !== 'left') return { handled: true, render: false };
      const index = this.tabAt(event.x);
      if (index !== undefined) this.active = index;
      return { handled: true, render: true };
    }
    if (event.y < HEADER_ROWS) return undefined;
    return this.lists[this.active]!.handleMouse({ ...event, y: event.y - HEADER_ROWS, height: event.height - HEADER_ROWS });
  }

  invalidate(): void {
    for (const list of this.lists) list.invalidate();
  }

  render(width: number): string[] {
    const header = this.tabs.map((_, index) => this.tabLabel(index)).join(' '.repeat(TAB_GAP));
    const hint = this.theme.separator('  tab to switch');
    const headerLine = visibleWidth(header) + visibleWidth(hint) <= width ? header + hint : header;
    // Pad to the tallest tab so the dialog keeps its size (and its centered
    // position) when switching tabs whose descriptions wrap differently.
    const body = this.lists[this.active]!.render(width);
    const tallest = Math.max(...this.lists.map((list) => list.render(width).length));
    const padding = Array.from({ length: tallest - body.length }, () => '');
    return [truncateToWidth(headerLine, width), '', ...body, ...padding];
  }

  private tabLabel(index: number): string {
    const label = this.tabs[index]!.label;
    return index === this.active ? this.theme.activeTab(label) : this.theme.inactiveTab(label);
  }

  /** The tab whose label covers column x of the header, if any. */
  private tabAt(x: number): number | undefined {
    let start = 0;
    for (let index = 0; index < this.tabs.length; index++) {
      const labelWidth = visibleWidth(this.tabLabel(index));
      if (x >= start && x < start + labelWidth) return index;
      start += labelWidth + TAB_GAP;
    }
    return undefined;
  }
}
