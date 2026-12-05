/**
 * A pi-tui Terminal that records what is written instead of drawing it, so
 * tests can run the real screens (TuiMainScreen, TuiAltScreen) end to end.
 */

import type { Terminal } from '@earendil-works/pi-tui';

export class FakeTerminal implements Terminal {
  /** Every write, in order. */
  readonly writes: string[] = [];
  starts = 0;
  stops = 0;
  title = '';
  private onInput: ((data: string) => void) | null = null;

  constructor(public columns = 80, public rows = 20) {}

  get kittyProtocolActive(): boolean {
    return false;
  }

  start(onInput: (data: string) => void): void {
    this.starts += 1;
    this.onInput = onInput;
  }

  stop(): void {
    this.stops += 1;
    this.onInput = null;
  }

  /** Deliver keyboard or mouse input as the terminal would. */
  type(data: string): void {
    this.onInput?.(data);
  }

  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }

  /** Everything written since `from`, with escape sequences removed. */
  plainOutput(from = 0): string {
    // eslint-disable-next-line no-control-regex
    return this.writes.slice(from).join('').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b_[^\x07\x1b]*(\x07|\x1b\\)|\x1b[=>]/g, '');
  }

  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(title: string): void {
    this.title = title;
  }
  setProgress(): void {}
  setProgramStatus(): void {}
}
