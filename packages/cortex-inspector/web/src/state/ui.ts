/**
 * UI state that does not belong in the URL: follow mode, the console drawer
 * and its text filter, the command palette, and which exchange cards are
 * expanded. Selection and the loop filter live in the URL (search params) so
 * every view and entity has a deep link.
 */
import { create } from 'zustand';

interface UiState {
  follow: boolean;
  consoleOpen: boolean;
  consoleFilter: string;
  paletteOpen: boolean;
  expanded: Record<string, boolean>;
  setFollow(follow: boolean): void;
  toggleConsole(): void;
  /** Open the console showing lines that contain `text`. */
  showConsole(text: string): void;
  setConsoleFilter(text: string): void;
  setPalette(open: boolean): void;
  toggleExpanded(id: string, open?: boolean): void;
}

export const useUi = create<UiState>((set) => ({
  follow: true,
  consoleOpen: false,
  consoleFilter: '',
  paletteOpen: false,
  expanded: {},
  setFollow: (follow) => set({ follow }),
  toggleConsole: () => set((s) => ({ consoleOpen: !s.consoleOpen })),
  showConsole: (text) => set({ consoleOpen: true, consoleFilter: text }),
  setConsoleFilter: (consoleFilter) => set({ consoleFilter }),
  setPalette: (paletteOpen) => set({ paletteOpen }),
  toggleExpanded: (id, open) => set((s) => ({ expanded: { ...s.expanded, [id]: open ?? !s.expanded[id] } })),
}));
