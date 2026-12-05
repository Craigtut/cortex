/**
 * UI state that does not belong in the URL: follow mode, drawer open, and
 * which exchange cards are expanded. Selection and the loop filter live in
 * the URL (search params) so every view and entity has a deep link.
 */
import { create } from 'zustand';

interface UiState {
  follow: boolean;
  consoleOpen: boolean;
  expanded: Record<string, boolean>;
  setFollow(follow: boolean): void;
  toggleConsole(): void;
  toggleExpanded(id: string, open?: boolean): void;
}

export const useUi = create<UiState>((set) => ({
  follow: true,
  consoleOpen: false,
  expanded: {},
  setFollow: (follow) => set({ follow }),
  toggleConsole: () => set((s) => ({ consoleOpen: !s.consoleOpen })),
  toggleExpanded: (id, open) => set((s) => ({ expanded: { ...s.expanded, [id]: open ?? !s.expanded[id] } })),
}));
