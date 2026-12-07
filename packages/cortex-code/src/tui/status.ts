import {
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  visibleWidth,
  truncateToWidth,
} from '@earendil-works/pi-tui';
import chalk from 'chalk';
import { colors } from './theme.js';
import { NO_HOVER, type HoverOwner, type HoverTracker } from './pointer-hover.js';
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from '../permissions/mode.js';

/**
 * A run of footer text. One with a `command` is clickable in fullscreen: a
 * click runs the slash command that opens that setting's menu, the same as
 * typing it.
 */
interface Piece {
  /** Pre-colored. */
  text: string;
  command?: string;
}

/** Where a clickable piece landed in the last render, in columns. */
interface Hotspot {
  start: number;
  end: number;
  command: string;
}

/** Concatenate pieces, recording where each clickable one landed. */
function place(pieces: readonly Piece[], startColumn: number, hotspots: Hotspot[]): string {
  let column = startColumn;
  let out = '';
  for (const piece of pieces) {
    const width = visibleWidth(piece.text);
    if (piece.command && width > 0) hotspots.push({ start: column, end: column + width, command: piece.command });
    out += piece.text;
    column += width;
  }
  return out;
}

/**
 * Trouble with the active provider's login, shown in place of (or after)
 * the model: an expired or missing login replaces it, because the model is
 * not usable; one ending soon is noted after it with a countdown.
 */
export type CredentialAlert =
  | { kind: 'expired' | 'missing'; provider: string }
  | { kind: 'expiring'; provider: string; expiresAt: number };

export interface StatusBarState {
  mode: string;
  /** Number of modes the agent can run as. The mode badge is hidden while <= 1. */
  modeCount: number;
  /**
   * The Cortex facade mode in force ('passthrough' | 'duplex'). Badged only
   * while duplex, because passthrough is what this CLI does unless asked
   * otherwise, and a badge for the default state is noise. The badge's job is
   * to let someone who passed `--duplex` (or set the config key months ago)
   * see that it took.
   */
  agentMode: string;
  provider: string;
  model: string;
  contextTokenCount: number;
  contextTokenLimit: number;
  gitBranch: string;
  permissionMode: PermissionMode;
  effortLevel: string;
  /** Token count of the observational memory slot. */
  observationTokenCount: number;
  /** Whether the observer is currently running in the background. */
  observerActive: boolean;
  /** Whether the reflector is currently running in the background. */
  reflectorActive: boolean;
  /**
   * Whether the session's resolution report carries a `degraded` note: the
   * consumer asked for something and is not getting it. Marks the model
   * segment, because what these notes are about is the configuration the
   * session actually resolved to, which is what that segment already shows.
   *
   * `info` notes deliberately do not set this. `duplex-cost-cap-unset` fires
   * on every default duplex session, so surfacing info here would leave the
   * marker permanently lit and mean nothing.
   */
  resolutionDegraded: boolean;
  /**
   * Active sandbox rung ('restricted' | 'workspace' | 'trusted' | 'off').
   * Empty string hides the badge (state not yet known).
   */
  sandboxRung: string;
  /** How completely the OS enforces the rung. Ignored while rung is 'off'. */
  sandboxEnforcement: 'enforced' | 'partial' | 'none';
  /** Login trouble for the active provider, or null when there is none to show. */
  credentialAlert: CredentialAlert | null;
}

// ---------------------------------------------------------------------------
// Pulse animation constants
// ---------------------------------------------------------------------------

/** Dot character for the observer activity indicator. */
const PULSE_CHAR = '\u25CF'; // ●

// Observer pulse: dark to bright blue
const OBSERVER_DARK  = { r: 0x1a, g: 0x1a, b: 0x3e };
const OBSERVER_BRIGHT = { r: 0x4d, g: 0x9e, b: 0xff };

// Reflector pulse: dark to bright violet/purple
const REFLECTOR_DARK  = { r: 0x2a, g: 0x1a, b: 0x3e };
const REFLECTOR_BRIGHT = { r: 0xb4, g: 0x7e, b: 0xff };

/** Full pulse cycle duration in ms. */
const PULSE_CYCLE_MS = 2400;

/** Animation frame interval in ms (~15 FPS, smooth enough for a color fade). */
const PULSE_FRAME_MS = 66;

/**
 * Ease-in-out sine: smooth acceleration and deceleration.
 * Returns 0..1 where 0 = dark, 1 = bright.
 */
function pulseEase(t: number): number {
  return (1 - Math.cos(t * 2 * Math.PI)) / 2;
}

// ---------------------------------------------------------------------------
// Mode + flag glyphs
// ---------------------------------------------------------------------------
//
// The mode and the bypass badge render as bold colored text with a leading
// icon, not a background block. The U+FE0E variation selector requests text
// (monochrome) presentation so the glyph honors the chalk color and stays
// single-width where the terminal obeys it.

/** Per-mode icon, keyed by mode name. Unknown modes fall back to a neutral mark. */
const MODE_ICONS: Record<string, string> = {
  build: '⚒︎', // ⚒ hammer and pick
};
const DEFAULT_MODE_ICON = '◆'; // ◆

/** Icon for the bypass permission mode. */
const BYPASS_ICON = '⚡︎'; // ⚡ high voltage

/**
 * The permission mode badge. Ask and auto are calm, a fact about the session;
 * bypass is loud, because almost nothing is being checked.
 */
function permissionModeBadge(mode: PermissionMode): string {
  if (mode === 'bypass') return colors.bold(colors.accent(`${BYPASS_ICON} bypass`));
  return colors.muted(`${mode} mode`);
}

/**
 * Marker for a degraded resolution note, appended to the model segment.
 *
 * A dagger, dim, and nothing else. These are not errors: the session works,
 * it is just not the session the config asked for, so the marker's whole job
 * is to raise the question and let `/status` answer it. A footnote mark is
 * exactly that convention, and it reads as "there is a note here" rather than
 * as a warning, which an amber or red glyph would not.
 */
const RESOLUTION_MARK = '†';

/**
 * Footer status bar with progressive reduction.
 * Picks the most detailed layout that fits the terminal width.
 */
export class StatusBar implements Component, HoverOwner {
  private state: StatusBarState = {
    mode: 'build',
    modeCount: 1,
    agentMode: 'passthrough',
    provider: '',
    model: '',
    contextTokenCount: 0,
    contextTokenLimit: 200_000,
    gitBranch: '',
    permissionMode: DEFAULT_PERMISSION_MODE,
    effortLevel: '',
    observationTokenCount: 0,
    observerActive: false,
    reflectorActive: false,
    resolutionDegraded: false,
    sandboxRung: '',
    sandboxEnforcement: 'none',
    credentialAlert: null,
  };

  /** Runs a footer piece's slash command. Unset (inline, tests): nothing is clickable. */
  onCommand: ((command: string) => void) | null = null;
  private hover: HoverTracker = NO_HOVER;
  /** The command of the hovered piece, underlined while the pointer is on it. */
  private hovered: string | null = null;
  private hotspots: Hotspot[] = [];

  private hintText: string | null = null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  // Pulse animation state
  private tui: TUI | null = null;
  private pulseTimer: ReturnType<typeof setInterval> | null = null;
  private pulseStartTime = 0;

  setState(state: Partial<StatusBarState>): void {
    if (this.shuttingDown) return;
    const wasProcessing = this.state.observerActive || this.state.reflectorActive;
    Object.assign(this.state, state);
    const isProcessing = this.state.observerActive || this.state.reflectorActive;

    // Start/stop pulse animation when background processing changes
    if (isProcessing && !wasProcessing) {
      this.startPulse();
    } else if (!isProcessing && wasProcessing) {
      this.stopPulse();
    }
  }

  /** Provide TUI reference for driving pulse animation renders. */
  setTui(tui: TUI): void {
    this.tui = tui;
  }

  setHoverTracker(hover: HoverTracker): void {
    this.hover = hover;
  }

  endHover(): void {
    this.hovered = null;
  }

  /**
   * Fullscreen mouse: a click on a clickable piece runs its command; moving
   * over one underlines it. Anything else falls through (text selection).
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.onCommand) return undefined;
    const hit = this.hotspots.find((spot) => event.x >= spot.start && event.x < spot.end);
    if (event.type === 'move') {
      if (!hit) return undefined;
      const changed = this.hovered !== hit.command || !this.hover.isHovering(this);
      this.hover.claim(this);
      this.hovered = hit.command;
      return { handled: true, render: changed };
    }
    if (event.type === 'click' && event.button === 'left' && hit) {
      this.onCommand(hit.command);
      return { handled: true };
    }
    return undefined;
  }

  /** Show a temporary hint in place of the model text. Auto-clears after durationMs. */
  showHint(text: string, durationMs: number): void {
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.hintText = text;
    this.hintTimer = setTimeout(() => {
      this.hintText = null;
      this.hintTimer = null;
    }, durationMs);
  }

  showShutdown(): void {
    this.shuttingDown = true;
    this.onCommand = null;
    this.destroy();
  }

  invalidate(): void {
    // No cache to clear
  }

  /** Clean up timers. */
  destroy(): void {
    this.stopPulse();
    if (this.hintTimer) {
      clearTimeout(this.hintTimer);
      this.hintTimer = null;
    }
  }

  render(width: number): string[] {
    if (this.shuttingDown) return [truncateToWidth('Shutting down…', width)];
    const s = this.state;

    // Build segments. Mode and bypass render as bold colored text with a leading
    // icon (no background block). The mode badge is hidden while only one mode
    // exists, since there is nothing to choose between.
    const modeIcon = MODE_ICONS[s.mode] ?? DEFAULT_MODE_ICON;
    const modeBadge = s.modeCount > 1 ? `${modeIcon} ${s.mode}` : '';
    const duplexBadge = s.agentMode === 'duplex' ? 'duplex' : '';
    const permissionBadge = permissionModeBadge(s.permissionMode);
    const squeezedPermissionBadge = s.permissionMode === 'bypass' ? permissionBadge : '';
    const effortBadge = s.effortLevel && s.effortLevel !== 'off'
      ? `E:${s.effortLevel.charAt(0).toUpperCase() + s.effortLevel.slice(1)}`
      : '';
    const sandboxBadge = this.buildSandboxBadge();
    const modelStr = this.hintText ?? (s.provider ? `${s.provider}/${s.model}` : s.model);
    // Suppressed while a hint is showing: the hint has replaced the model
    // text entirely, so a mark about the model would be pointing at nothing.
    const mark = s.resolutionDegraded && this.hintText === null;
    const fullModel = this.modelSegment(modelStr, mark, true);
    const shortModel = this.modelSegment(s.model, mark, false);
    const tokenStr = this.formatTokens(s.contextTokenCount, s.contextTokenLimit);
    const branchStr = s.gitBranch;
    const memStr = this.buildMemSegment();

    // Try layouts from most detailed to most minimal. The sandbox badge is the
    // honesty surface ("am I contained right now"), so it outlives the effort,
    // branch, and mem segments and is only dropped just before the minimal
    // layout on very narrow terminals. The duplex badge goes with the effort
    // badge: both describe how the session was configured, and neither is
    // worth the width once the terminal is squeezed. Ask and auto go with them
    // for the same reason; bypass stays until the minimal layout, like the
    // sandbox badge, because it says almost nothing is being checked.
    const layouts = [
      // Full: mode [duplex] [permissions] [effort] [sandbox] | provider/model    tokens  mem Xk ●    branch
      () => this.layoutFull(modeBadge, duplexBadge, permissionBadge, effortBadge, sandboxBadge, fullModel, tokenStr, memStr, branchStr, width),
      // No provider: mode [duplex] [permissions] [effort] [sandbox] | model    tokens  mem Xk ●    branch
      () => this.layoutFull(modeBadge, duplexBadge, permissionBadge, effortBadge, sandboxBadge, shortModel, tokenStr, memStr, branchStr, width),
      // No effort, duplex, ask or auto badge: mode [bypass] [sandbox] | model    tokens  mem Xk ●    branch
      () => this.layoutFull(modeBadge, '', squeezedPermissionBadge, '', sandboxBadge, shortModel, tokenStr, memStr, branchStr, width),
      // No branch: mode [bypass] [sandbox] | model    tokens  mem Xk ●
      () => this.layoutFull(modeBadge, '', squeezedPermissionBadge, '', sandboxBadge, shortModel, tokenStr, memStr, '', width),
      // No mem: mode [bypass] [sandbox] | model    tokens
      () => this.layoutFull(modeBadge, '', squeezedPermissionBadge, '', sandboxBadge, shortModel, tokenStr, '', '', width),
      // No sandbox: mode [bypass] | model    tokens
      () => this.layoutFull(modeBadge, '', squeezedPermissionBadge, '', '', shortModel, tokenStr, '', '', width),
      // Minimal: mode    tokens
      () => this.layoutMinimal(modeBadge, tokenStr, width),
    ];

    for (const layout of layouts) {
      this.hotspots = [];
      const result = layout();
      if (result !== null) return [result];
    }

    // Absolute fallback
    this.hotspots = [];
    return [truncateToWidth(modeBadge || tokenStr, width)];
  }

  /** A clickable piece, underlined while hovered. */
  private clickable(text: string, command: string): Piece {
    return { text: this.hovered === command ? chalk.underline(text) : text, command };
  }

  // -------------------------------------------------------------------------
  // Layout builders
  // -------------------------------------------------------------------------

  private layoutFull(
    modeBadge: string,
    duplexBadge: string,
    permissionBadge: string,
    effortBadge: string,
    sandboxBadge: string,
    /** Pre-colored model pieces ({@link modelSegment}). */
    modelSegment: Piece[],
    tokenStr: string,
    memStr: string,
    branchStr: string,
    width: number,
  ): string | null {
    const flags: Piece[] = [];
    if (modeBadge) flags.push({ text: colors.bold(colors.primary(modeBadge)) });
    // Muted, like the effort badge: a fact about the session, not a warning.
    if (duplexBadge) flags.push(this.clickable(colors.muted(duplexBadge), '/settings general'));
    if (permissionBadge) flags.push(this.clickable(permissionBadge, '/permissions')); // pre-colored (mode-dependent)
    if (effortBadge) flags.push(this.clickable(colors.muted(effortBadge), '/effort'));
    if (sandboxBadge) flags.push(this.clickable(sandboxBadge, '/sandbox')); // pre-colored (state-dependent)

    const leftPieces: Piece[] = [];
    flags.forEach((flag, index) => {
      if (index > 0) leftPieces.push({ text: '  ' });
      leftPieces.push(flag);
    });
    if (flags.length > 0) leftPieces.push({ text: colors.muted(' | ') });
    leftPieces.push(...modelSegment);

    const rightPieces: Piece[] = [this.clickable(this.colorizeTokens(tokenStr), '/context-window')];
    if (memStr) rightPieces.push({ text: colors.muted('  ') }, this.clickable(memStr, '/memory'));
    if (branchStr) rightPieces.push({ text: colors.muted('   ') + colors.muted(branchStr) });

    const leftWidth = leftPieces.reduce((sum, piece) => sum + visibleWidth(piece.text), 0);
    const rightWidth = rightPieces.reduce((sum, piece) => sum + visibleWidth(piece.text), 0);
    const totalNeeded = leftWidth + 4 + rightWidth; // 4 = minimum gap

    if (totalNeeded > width) return null;

    const gap = width - leftWidth - rightWidth;
    const left = place(leftPieces, 0, this.hotspots);
    const right = place(rightPieces, leftWidth + gap, this.hotspots);
    return left + ' '.repeat(gap) + right;
  }

  /**
   * The model text with its marks, or the login alert that replaces it. A
   * temporary hint still wins: it is about to clear, and the alert stays.
   */
  private modelSegment(modelText: string, mark: boolean, withProvider: boolean): Piece[] {
    const alert = this.state.credentialAlert;
    // A hint ("Press Ctrl+C again to exit") is not the model: not clickable.
    if (this.hintText !== null) return [{ text: colors.white(modelText) }];
    const model = this.clickable(colors.white(modelText), '/model');
    // The dagger asks "what is off?"; /status answers it.
    const dagger: Piece[] = mark ? [{ text: ' ' }, this.clickable(colors.muted(RESOLUTION_MARK), '/status')] : [];
    if (!alert) return [model, ...dagger];
    if (alert.kind === 'expiring') {
      return [model, ...dagger, { text: colors.accent(' · ') }, this.clickable(colors.accent(`login expires ${shortExpiresIn(alert.expiresAt - Date.now())}`), '/login')];
    }
    // The model is unusable until the login is fixed: the whole alert is the way to fix it.
    const what = alert.kind === 'expired' ? 'login expired' : 'not connected';
    return [this.clickable(colors.error(withProvider ? `${alert.provider} ${what}` : what) + colors.muted(' · ') + colors.accent('/login'), '/login')];
  }

  private layoutMinimal(modeBadge: string, tokenStr: string, width: number): string | null {
    const left = modeBadge ? colors.bold(colors.primary(modeBadge)) : '';
    const tokens = this.clickable(this.colorizeTokens(tokenStr), '/context-window');
    const right = tokens.text;
    const leftWidth = visibleWidth(left);
    const rightWidth = visibleWidth(right);
    const totalNeeded = leftWidth + 2 + rightWidth;

    if (totalNeeded > width) return null;

    const gap = width - leftWidth - rightWidth;
    place([tokens], leftWidth + gap, this.hotspots);
    return left + ' '.repeat(gap) + right;
  }

  // -------------------------------------------------------------------------
  // Sandbox badge
  // -------------------------------------------------------------------------

  /**
   * The always-visible containment indicator. Honest by construction:
   * - enforced contained rung   -> "sandbox: workspace" (calm, muted)
   * - partial OS enforcement    -> "sandbox: workspace (partial)" (warning)
   * - configured, not enforced  -> "sandbox: workspace (not enforced)" (error)
   * - off                       -> "sandbox: off" (loud, like the bypass badge)
   * Empty rung (state not yet reported) hides the badge.
   */
  private buildSandboxBadge(): string {
    const s = this.state;
    if (!s.sandboxRung) return '';
    if (s.sandboxRung === 'off') return colors.bold(colors.accent('sandbox: off'));
    const label = `sandbox: ${s.sandboxRung}`;
    switch (s.sandboxEnforcement) {
      case 'enforced':
        return colors.muted(label);
      case 'partial':
        return colors.accent(`${label} (partial)`);
      case 'none':
        return colors.error(`${label} (not enforced)`);
    }
  }

  // -------------------------------------------------------------------------
  // Observational memory segment
  // -------------------------------------------------------------------------

  private buildMemSegment(): string {
    const s = this.state;
    const countStr = s.observationTokenCount >= 1000
      ? `${(s.observationTokenCount / 1000).toFixed(1)}k`
      : String(s.observationTokenCount);

    const label = colors.muted(`mem ${countStr}`);
    const isProcessing = s.observerActive || s.reflectorActive;

    if (isProcessing) {
      const dot = this.renderPulseDot();
      return `${label} ${dot}`;
    }

    return label;
  }

  // -------------------------------------------------------------------------
  // Pulse animation
  // -------------------------------------------------------------------------

  private renderPulseDot(): string {
    // Reflector takes priority for color (it's the rarer, more notable event)
    const dark = this.state.reflectorActive ? REFLECTOR_DARK : OBSERVER_DARK;
    const bright = this.state.reflectorActive ? REFLECTOR_BRIGHT : OBSERVER_BRIGHT;

    const elapsed = Date.now() - this.pulseStartTime;
    const t = (elapsed % PULSE_CYCLE_MS) / PULSE_CYCLE_MS;
    const k = pulseEase(t);

    const r = Math.round(dark.r + (bright.r - dark.r) * k);
    const g = Math.round(dark.g + (bright.g - dark.g) * k);
    const b = Math.round(dark.b + (bright.b - dark.b) * k);

    return chalk.rgb(r, g, b)(PULSE_CHAR);
  }

  private startPulse(): void {
    if (this.pulseTimer) return;
    this.pulseStartTime = Date.now();
    this.pulseTimer = setInterval(() => {
      this.tui?.requestRender();
    }, PULSE_FRAME_MS);
  }

  private stopPulse(): void {
    if (this.pulseTimer) {
      clearInterval(this.pulseTimer);
      this.pulseTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Token formatting
  // -------------------------------------------------------------------------

  private formatTokens(count: number, limit: number): string {
    const countStr = count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
    const limitStr = limit >= 1000 ? `${(limit / 1000).toFixed(0)}k` : String(limit);
    return `${countStr}/${limitStr} tokens`;
  }

  private colorizeTokens(tokenStr: string): string {
    const ratio = this.state.contextTokenLimit > 0
      ? this.state.contextTokenCount / this.state.contextTokenLimit
      : 0;

    if (ratio >= 0.9) return colors.error(tokenStr);
    if (ratio >= 0.75) return colors.accent(tokenStr);
    if (ratio >= 0.5) return colors.accent(tokenStr);
    return colors.success(tokenStr);
  }
}

/** "in 5h", "in 40m", "now". */
function shortExpiresIn(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `in ${minutes}m`;
  return `in ${Math.floor(minutes / 60)}h`;
}
