import {
  ProcessTerminal,
  Container,
  Spacer,
  type Terminal,
  type TUI,
} from '@earendil-works/pi-tui';
import { CustomEditor, type CustomEditorCallbacks } from './editor.js';
import { StatusBar, type StatusBarState } from './status.js';
import { TranscriptManager } from './transcript.js';
import { PermissionPromptComponent, type InlinePromptComponent, type PermissionResult } from './permissions.js';
import { NetworkPromptComponent } from './network-prompt.js';
import { ElicitationPromptComponent } from './elicitation-prompt.js';
import { StatusSpinner } from './spinner.js';
import { editorTheme } from './theme.js';
import { TuiHost, type ApplyDisplayResult } from './screen/tui-host.js';
import { HoverTracker } from './pointer-hover.js';
import type { DisplayMode, DisplaySettings } from '../config/display-settings.js';
import type { FreezeDiagnostics } from '../diagnostics/freeze.js';
import type { McpElicitationRequest, McpElicitationResult, NetworkAccessRequest } from '@animus-labs/cortex';
import type { NetworkPromptChoice } from '../permissions/network.js';

export interface AppCallbacks {
  /** Called when user submits a message or slash command. */
  onSubmit: (text: string) => void;
  /** Called when user requests abort (Escape or Ctrl+C with empty editor). */
  onAbort: () => void;
  /** Called when user double-presses Ctrl+C to exit. */
  onExit: () => void;
  /** Called on Shift+Tab: switch between the ask and auto permission modes. */
  onTogglePermissionMode?: () => void;
}

export interface AppOptions {
  /** Display settings the session starts with. /settings changes them live. */
  display: DisplaySettings;
  diagnostics?: FreezeDiagnostics | undefined;
  /** The terminal to draw on. Defaults to the process's own; tests pass a fake. */
  terminal?: Terminal;
}

/**
 * Top-level TUI application: builds the chat's components once and hands
 * them to TuiHost, which places them for the current display mode.
 *
 * Regions, top to bottom: transcript, activity, status spinner, prompt,
 * editor, footer. Inline mode stacks them in the terminal's scrollback;
 * fullscreen scrolls the transcript and pins the rest beneath it.
 */
export class App {
  /** Follows the live screen across display-mode switches. */
  readonly tui: TUI;
  readonly terminal: Terminal;
  readonly chatContainer: Container;
  readonly activityContainer: Container;
  readonly statusContainer: Container;
  readonly promptContainer: Container;
  readonly editor: CustomEditor;
  readonly statusBar: StatusBar;
  readonly transcript: TranscriptManager;

  private readonly host: TuiHost;
  private statusIndicator: StatusSpinner | null = null;
  private statusSpacer: Spacer | null = null;
  private shuttingDown = false;
  private stopped = false;
  private readonly diagnostics: FreezeDiagnostics | undefined;
  private readonly cwd: string;

  constructor(callbacks: AppCallbacks, cwd: string, options: AppOptions) {
    this.cwd = cwd;
    this.diagnostics = options.diagnostics;
    this.terminal = options.terminal ?? new ProcessTerminal();
    // Fullscreen's clickable parts share one hover; inline mode sends no mouse events.
    const hover = new HoverTracker(() => this.tui.requestRender(), (data) => this.terminal.write(data));
    this.host = new TuiHost({
      terminal: this.terminal,
      settings: options.display,
      diagnostics: options.diagnostics,
      hover,
    });
    this.tui = this.host.tui;

    this.chatContainer = new Container();
    this.activityContainer = new Container();
    this.statusContainer = new Container();
    this.promptContainer = new Container();
    this.statusBar = new StatusBar();
    this.statusBar.setHoverTracker(hover);
    // A footer click runs the command that opens that setting, as if typed.
    this.statusBar.onCommand = (command) => callbacks.onSubmit(command);

    const editorCallbacks: CustomEditorCallbacks = {
      onSubmit: callbacks.onSubmit,
      onAbort: callbacks.onAbort,
      onExit: callbacks.onExit,
      onExitHint: () => this.statusBar.showHint('Press Ctrl+C again to exit', 500),
      onToggleExpand: () => this.transcript.toggleExpand(),
      onToggleExpandAll: () => this.transcript.toggleExpandAll(),
      onSubAgentInput: (data) => this.transcript.subAgents.handleInput(data),
      onInputActivity: (kind) => this.diagnostics?.recordKeypress(kind),
      ...(callbacks.onTogglePermissionMode ? { onTogglePermissionMode: callbacks.onTogglePermissionMode } : {}),
    };
    this.editor = new CustomEditor(this.tui, editorTheme, editorCallbacks, cwd);

    this.host.mount({
      transcript: this.chatContainer,
      activity: this.activityContainer,
      status: this.statusContainer,
      prompt: this.promptContainer,
      editor: this.editor,
      footer: this.statusBar,
    });

    // Wire TUI to status bar for pulse animation
    this.statusBar.setTui(this.tui);
    this.tui.setFocus(this.editor);

    this.transcript = new TranscriptManager(
      this.chatContainer,
      this.tui,
      this.activityContainer,
      this.diagnostics,
      () => !this.editor.activePermissionPrompt && !this.tui.hasOverlay(),
    );
    this.transcript.setHoverTracker(hover);
    this.transcript.onRunCommand = (command) => callbacks.onSubmit(command);
  }

  /** Start the TUI event loop. */
  start(): void {
    this.diagnostics?.start();
    this.host.start();
  }

  /** Freeze interactive input and show the exit state while resources close. */
  beginShutdown(): void {
    if (this.shuttingDown || this.stopped) return;
    this.shuttingDown = true;
    this.transcript.subAgents.closeDetails();
    this.tui.addInputListener(() => ({ consume: true }));
    this.tui.setFocus(null);
    this.hideStatusSpinner();
    this.statusBar.showShutdown();
    this.tui.renderNow();
  }

  /**
   * Stop the TUI and clean up. Idempotent: safe to call from a signal handler,
   * an uncaughtException/unhandledRejection handler, and the normal shutdown
   * path without double-tearing-down. Stopping the screen is what restores the
   * terminal out of raw mode (on every platform), so this must run on any exit
   * path. The screen stops before the transcript is cleared: fullscreen prints
   * the transcript to the main screen as it exits.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.transcript.subAgents.closeDetails();
    this.hideStatusSpinner();
    this.statusBar.destroy();
    this.diagnostics?.stop();
    this.host.stop();
    this.transcript.clear();
  }

  get displayMode(): DisplayMode {
    return this.host.mode;
  }

  getDisplaySettings(): DisplaySettings {
    return this.host.getSettings();
  }

  /** Apply display settings live. Switching modes is refused while a dialog is open. */
  applyDisplaySettings(settings: DisplaySettings): ApplyDisplayResult {
    const result = this.host.apply(settings);
    if (result.applied) this.focusEditor();
    return result;
  }

  /** Clear the transcript (e.g. /clear). */
  clearTranscript(): void {
    this.transcript.clear();
    this.host.onTranscriptReplaced();
    this.tui.requestRender();
  }

  /** Update the footer status bar. */
  updateStatus(state: Partial<StatusBarState>): void {
    this.statusBar.setState(state);
  }

  /** Show a loading spinner in the status area (during agent execution). */
  showStatusSpinner(message: string): void {
    if (this.shuttingDown || this.stopped) return;
    this.hideStatusSpinner();
    // Breathing room above the spinner
    this.statusSpacer = new Spacer(1);
    this.statusContainer.addChild(this.statusSpacer);
    // Keep the top-level spinner low-frequency. Tool and subagent rows animate
    // through their own shared low-frequency ticker.
    this.statusIndicator = new StatusSpinner(this.tui, message);
    this.statusContainer.addChild(this.statusIndicator);
    this.tui.requestRender();
  }

  /** Hide the status spinner. */
  hideStatusSpinner(): void {
    this.removeWorkingTagSubtitle();
    if (this.statusSpacer) {
      this.statusContainer.removeChild(this.statusSpacer);
      this.statusSpacer = null;
    }
    if (this.statusIndicator) {
      this.statusIndicator.stop();
      this.statusContainer.removeChild(this.statusIndicator);
      this.statusIndicator = null;
      this.tui.requestRender();
    }
  }

  /**
   * Show an inline permission prompt and wait for the user's decision.
   * Only one prompt should be active at a time; the session layer
   * serializes concurrent requests and re-checks rules between them.
   */
  showPermissionPrompt(
    toolName: string,
    toolArgs: unknown,
    externalDecision?: Promise<'allow' | 'deny'>,
    reasons: { notes?: readonly string[]; onceOnly?: boolean } = {},
  ): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      let settled = false;
      let prompt!: PermissionPromptComponent;
      const finish = (result: PermissionResult) => {
        if (settled) return;
        settled = true;
        this.hidePrompt(prompt);
        resolve(result);
      };

      prompt = new PermissionPromptComponent(toolName, toolArgs, this.cwd, finish, reasons);
      this.showPrompt(prompt);

      // An external process (e.g. a companion app) can answer the request
      // out-of-band. The first of the inline prompt or the external decision
      // wins; the settle guard cleans up the prompt either way.
      externalDecision?.then((decision) => finish({ decision })).catch(() => {});
    });
  }

  /**
   * Show the unified network access prompt (shared by sandboxed shell egress
   * and WebFetch) and wait for the user's choice. The session layer serializes
   * these with tool permission prompts through the same lock.
   */
  showNetworkPrompt(
    req: NetworkAccessRequest,
    externalDecision?: Promise<'allow' | 'deny'>,
  ): Promise<NetworkPromptChoice> {
    return new Promise<NetworkPromptChoice>((resolve) => {
      let settled = false;
      let prompt!: NetworkPromptComponent;
      const finish = (choice: NetworkPromptChoice) => {
        if (settled) return;
        settled = true;
        this.hidePrompt(prompt);
        resolve(choice);
      };

      prompt = new NetworkPromptComponent(req, finish);
      this.showPrompt(prompt);

      // An out-of-band decision (companion app) can answer first. It carries
      // no scope, so an external allow is applied to this request only.
      externalDecision?.then((decision) => finish(decision === 'allow' ? 'once' : 'deny')).catch(() => {});
    });
  }

  /**
   * Show an MCP elicitation prompt (a server asking for input mid tool call)
   * and wait for the answer. The session layer queues it behind any other
   * prompt. Dismissed with `cancel` when the request's signal aborts.
   */
  showElicitationPrompt(request: McpElicitationRequest): Promise<McpElicitationResult> {
    return new Promise<McpElicitationResult>((resolve) => {
      let settled = false;
      let prompt!: ElicitationPromptComponent;
      const onAbort = (): void => finish({ action: 'cancel' });
      const finish = (result: McpElicitationResult) => {
        if (settled) return;
        settled = true;
        request.signal.removeEventListener('abort', onAbort);
        this.hidePrompt(prompt);
        resolve(result);
      };

      prompt = new ElicitationPromptComponent(request, finish);
      this.showPrompt(prompt);
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Re-focus the editor (e.g., after abort or permission prompt). */
  focusEditor(): void {
    if (this.shuttingDown || this.stopped || this.transcript.subAgents.inspecting) return;
    this.tui.setFocus(this.editor);
  }

  /** Clear the editor text. */
  clearEditor(): void {
    this.editor.setText('');
  }

  /** Refresh slash command autocomplete (e.g., after skills discovered). */
  refreshCommands(cwd: string): void {
    this.editor.refreshCommands(cwd);
  }

  /** Trace the next coalesced render for targeted freeze diagnostics. */
  traceNextRender(reason: string): void {
    this.host.traceNextRender(reason);
  }

  // ---------------------------------------------------------------------------
  // Working tag queue (rendered inline on the spinner line at reading pace)
  // ---------------------------------------------------------------------------

  /** Enqueue a completed working tag message for display at reading pace. */
  enqueueWorkingTagText(text: string): void {
    this.statusIndicator?.enqueueWorkingText(text);
  }

  /** Immediately clear the working tag queue and display. */
  removeWorkingTagSubtitle(): void {
    this.statusIndicator?.clearWorkingQueue();
  }

  /**
   * Show an inline prompt in the prompt region, just above the editor. It
   * takes the editor's keystrokes until it settles. In fullscreen the region
   * is pinned, so the prompt is visible even while the transcript is scrolled.
   */
  private showPrompt(prompt: InlinePromptComponent): void {
    this.transcript.subAgents.closeDetails();
    this.transcript.closeWorkBlock();
    this.promptContainer.addChild(prompt);
    this.editor.activePermissionPrompt = prompt;
    this.diagnostics?.recordTranscriptMutation('permission_prompt_added');
    this.tui.requestRender();
  }

  private hidePrompt(prompt: InlinePromptComponent): void {
    this.promptContainer.removeChild(prompt);
    if (this.editor.activePermissionPrompt === prompt) {
      this.editor.activePermissionPrompt = null;
    }
    this.diagnostics?.recordTranscriptMutation('permission_prompt_removed');
    this.tui.requestRender();
  }
}
