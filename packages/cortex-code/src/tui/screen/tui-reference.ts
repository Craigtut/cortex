import type { TUI } from '@earendil-works/pi-tui';

/**
 * A TUI that always forwards to whichever screen is live.
 *
 * Components keep the TUI they were built with: the editor schedules renders
 * on it, spinners tick through it, commands open overlays on it. Switching
 * display modes replaces the screen underneath them, so they hold this
 * reference instead of a screen. Method calls resolve on the live screen at
 * call time, so a callback captured before a switch reaches the new screen.
 */
export function createTuiReference(getScreen: () => TUI): TUI {
  return new Proxy({} as TUI, {
    get: (_target, property) => {
      const screen = getScreen();
      const value: unknown = Reflect.get(screen, property, screen);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const current = getScreen();
        const method: unknown = Reflect.get(current, property, current);
        if (typeof method !== 'function') {
          throw new TypeError(`TUI property ${String(property)} is not callable`);
        }
        return Reflect.apply(method, current, args) as unknown;
      };
    },
    set: (_target, property, value) => Reflect.set(getScreen(), property, value),
    has: (_target, property) => Reflect.has(getScreen(), property),
    getPrototypeOf: () => Reflect.getPrototypeOf(getScreen()),
  });
}
