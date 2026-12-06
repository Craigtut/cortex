/**
 * Which clickable thing the mouse is over, in fullscreen.
 *
 * pi-tui sends a `move` event only to the component under the pointer and
 * never says the pointer left, so a component cannot clear its own hover.
 * This is the shared owner: a component claims the hover when the pointer
 * moves over one of its clickable parts, and the chat layout's root reports
 * every move nothing claimed, which ends the hover wherever it was.
 *
 * While something is hovered the terminal is asked for a pointing-hand
 * cursor (OSC 22, which terminals without it ignore), and the component
 * underlines the part: the two together say "this is clickable".
 */

export interface HoverOwner {
  /** The pointer moved off: drop the highlight. Rendering is the tracker's job. */
  endHover(): void;
}

/** OSC 22: set the mouse pointer shape. Unsupported terminals ignore it. */
const POINTER_CURSOR = '\x1b]22;pointer\x07';
const DEFAULT_CURSOR = '\x1b]22;default\x07';

export class HoverTracker {
  private owner: HoverOwner | null = null;

  constructor(
    private readonly requestRender: () => void,
    private readonly writeTerminal: (data: string) => void = () => {},
  ) {}

  /** `owner` has the pointer over one of its clickable parts. */
  claim(owner: HoverOwner): void {
    if (this.owner === owner) return;
    if (this.owner) this.owner.endHover();
    else this.writeTerminal(POINTER_CURSOR);
    this.owner = owner;
  }

  /** The pointer is over nothing clickable. */
  release(): void {
    if (!this.owner) return;
    this.owner.endHover();
    this.owner = null;
    this.writeTerminal(DEFAULT_CURSOR);
    this.requestRender();
  }

  /** `owner` is going away (disposed, cleared): forget it without a render. */
  forget(owner: HoverOwner): void {
    if (this.owner !== owner) return;
    this.owner = null;
    this.writeTerminal(DEFAULT_CURSOR);
  }

  isHovering(owner: HoverOwner): boolean {
    return this.owner === owner;
  }
}

/** For components built without a tracker (inline mode, tests): hover never shows. */
export const NO_HOVER = new HoverTracker(() => {});
