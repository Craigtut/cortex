/**
 * Session: the composition root for one interactive cortex-code session.
 *
 * Builds the CortexAgent and the TUI. The collaborators that each own one
 * part of a session are built by session/session-services, shared with
 * `cortex exec`:
 * - model, provider and effort selection (session/model-selection)
 * - the agent's getAuth credentials (providers/api-key-resolver)
 * - tool and network permission prompts (permissions/prompt-broker)
 * - MCP elicitation prompts (mcp/elicitation)
 * - the sandbox rung and status (session/sandbox-state)
 * - trust gates for project MCP servers, hooks and skills (session/trust-gates)
 * - busy state keyed on work settlement (session/work-tracker)
 * - turn submission (session/turn-runner)
 * - the agent's assembly, shared with `cortex exec` (session/agent-setup)
 * - durable records: checkpoints, transcript, activity (session/session-records)
 * - event routing to the TUI (session/agent-events)
 * - persistence and checkpoints (persistence/session-checkpoints)
 * - the footer and the model's environment block (session/status-view)
 *
 * What stays here is lifecycle (start, input dispatch, resume, abort,
 * shutdown) and the accessors slash commands use.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require('../package.json');

import {
  type CortexAgent,
  ProviderManager,
  type CortexModel,
  type CortexAgentConfig,
  type CortexAgentStateV2,
  type McpElicitationHandler,
  type ResolutionNote,
  type SandboxPolicy,
  type SandboxRung,
  type SandboxStatus,
  type ThinkingLevel,
} from '@animus-labs/cortex';
import type { ResumableSession } from './persistence/session-checkpoints.js';
import type { SessionFiles } from './persistence/session-files.js';
import { getCommand, registerBuiltinCommands, retiredCommandHint } from './commands/index.js';
import { resolveAgentMode, type CortexCodeConfig } from './config/config.js';
import { resolveDisplaySettings, type DisplayMode } from './config/display-settings.js';
import { UserConfigStore } from './config/user-config-store.js';
import { DisplayPreferences } from './session/display-preferences.js';
import { GeneralPreferences, resolveGeneralSettings } from './session/general-preferences.js';
import { CredentialHealth } from './session/credential-health.js';
import { CredentialStore } from './config/credentials.js';
import type { FreezeDiagnostics } from './diagnostics/freeze.js';
import type { HookEvent, HookHandler } from './hooks/types.js';
import { log } from './logger.js';
import { McpReloadScheduler } from './mcp/reload-scheduler.js';
import type { Mode } from './modes/types.js';
import type { ActionJudge } from './permissions/action-judge.js';
import { toggledPermissionMode, type PermissionMode } from './permissions/mode.js';
import type { PermissionBroker } from './permissions/prompt-broker.js';
import { generateSessionId } from './persistence/sessions.js';
import type { AuthResolver } from './providers/api-key-resolver.js';
import { agentConfigFor, setUpAgent, type AgentSetupDeps } from './session/agent-setup.js';
import { wireAgentEvents } from './session/agent-events.js';
import { AssistantStream } from './session/assistant-stream.js';
import type { LoopRouting } from './session/loop-routing.js';
import type { ModelSelection } from './session/model-selection.js';
import type { RetryStatusLine } from './session/retry-status.js';
import { CancellableCommands } from './session/cancellable-commands.js';
import type { SessionSandbox } from './session/sandbox-state.js';
import { createSessionServices } from './session/session-services.js';
import { wireSessionRecords } from './session/session-records.js';
import { readGitBranch, type SessionStatusView } from './session/status-view.js';
import type { ProjectTrustGates } from './session/trust-gates.js';
import type { TurnRunner } from './session/turn-runner.js';
import type { WorkTracker } from './session/work-tracker.js';
import { TitleManager } from './terminal/title-manager.js';
import { App, type AppCallbacks } from './tui/app.js';
import type { UpdateInfo } from './updates/checker.js';
import { UpdatePrompt } from './updates/update-prompt.js';

export interface SessionOptions {
  config: CortexCodeConfig;
  mode: Mode;
  model: CortexModel;
  provider: string;
  modelId: string;
  providerManager: ProviderManager;
  credentialStore: CredentialStore;
  cwd: string;
  /** The permission mode the session starts in. */
  permissionMode: PermissionMode;
  /** Sandbox rung for this launch only. */
  sandboxRungOverride?: SandboxRung | undefined;
  /**
   * The `--duplex` / `--no-duplex` flag, or undefined when neither was passed.
   * Undefined hands the decision to the `agentMode` config key.
   */
  duplex?: boolean | undefined;
  /**
   * The `--fullscreen` / `--inline` flag, or undefined when neither was
   * passed. Undefined hands the decision to the `display.mode` config key.
   */
  displayMode?: DisplayMode | undefined;
  initialEffort: ThinkingLevel;
  initialUtilityModelId?: string | undefined;
  resumeSessionId: string | undefined;
  /** Update availability resolved at startup, or null when up to date / disabled. */
  updateInfo?: UpdateInfo | null;
}

export class Session {
  // Created by start(). Collaborators read both through getters, never a
  // captured value, because they are built here in the constructor.
  private agent: CortexAgent | null = null;
  private app: App | null = null;
  private titleManager: TitleManager | null = null;
  private hookHandlers: Record<HookEvent, HookHandler[]> | null = null;

  private readonly config: CortexCodeConfig;
  /**
   * The Cortex facade mode, resolved once from the flag and config (see
   * `resolveAgentMode` for why passthrough is the default). Every
   * mode-dependent decision in this session reads this one value, and it is
   * never reassigned: the loops are assembled from it, so a change would leave
   * the routing describing an agent that does not exist.
   */
  private readonly agentMode: NonNullable<CortexAgentConfig['mode']>;
  private readonly mode: Mode;
  private readonly model: CortexModel;
  private readonly providerManager: ProviderManager;
  private readonly credentialStore: CredentialStore;
  private readonly cwd: string;
  private permissionMode: PermissionMode;
  private readonly initialUtilityModelId: string | undefined;
  private readonly updateInfo: UpdateInfo | null;
  private readonly files: SessionFiles;
  private get sessionId() { return this.files.sessionId; }
  private get activity() { return this.files.activity; }
  private get transcriptWriter() { return this.files.transcriptWriter; }
  private get checkpoints() { return this.files.checkpoints; }
  private resumePending: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private activeInputs = 0;
  private sessionAttached: boolean;
  /** True when this session was launched to resume a saved one. */
  private readonly isResume: boolean;

  private readonly freezeDiagnostics: FreezeDiagnostics;

  private readonly routing: LoopRouting;
  private readonly models: ModelSelection;
  private readonly auth: AuthResolver;
  private readonly sandbox: SessionSandbox;
  private readonly permissions: PermissionBroker;
  private readonly judge: ActionJudge;
  private readonly elicitation: McpElicitationHandler;
  private readonly status: SessionStatusView;
  private readonly work: WorkTracker;
  private readonly commands = new CancellableCommands();
  private readonly trust: ProjectTrustGates;
  private readonly mcpReload: McpReloadScheduler;
  private readonly turns: TurnRunner;
  private readonly updatePrompt: UpdatePrompt;
  private readonly retry: RetryStatusLine;
  private readonly stream = new AssistantStream(() => this.app);
  private readonly display: DisplayPreferences;
  private readonly general: GeneralPreferences;
  private readonly credentialHealth: CredentialHealth;

  constructor(options: SessionOptions) {
    this.config = options.config;
    this.agentMode = resolveAgentMode(options.duplex, options.config.agentMode);
    this.mode = options.mode;
    this.model = options.model;
    this.providerManager = options.providerManager;
    this.credentialStore = options.credentialStore;
    this.cwd = options.cwd;
    this.permissionMode = options.permissionMode;
    this.initialUtilityModelId = options.initialUtilityModelId;
    this.updateInfo = options.updateInfo ?? null;
    const sessionId = options.resumeSessionId ?? generateSessionId();
    this.isResume = options.resumeSessionId !== undefined;

    this.sessionAttached = !this.isResume;
    const getAgent = () => this.agent;
    const getApp = () => this.app;

    const userConfig = new UserConfigStore();
    this.display = new DisplayPreferences({
      initial: resolveDisplaySettings(options.config.display, options.displayMode),
      getApp,
      store: userConfig,
    });
    this.credentialHealth = new CredentialHealth({
      providerManager: options.providerManager,
      getProvider: () => this.models.provider,
      getApp,
    });
    this.general = new GeneralPreferences({
      initial: resolveGeneralSettings(options.config),
      agentModeInForce: this.agentMode,
      store: userConfig,
      getTitleManager: () => this.titleManager,
    });

    const services = createSessionServices({
      config: options.sandboxRungOverride && options.sandboxRungOverride !== 'off'
        ? { ...options.config, sandbox: { ...options.config.sandbox, enabled: true } }
        : options.config,
      sandboxRungOverride: options.sandboxRungOverride,
      agentMode: this.agentMode,
      mode: options.mode,
      provider: options.provider,
      modelId: options.modelId,
      initialEffort: options.initialEffort,
      providerManager: options.providerManager,
      credentialStore: options.credentialStore,
      cwd: options.cwd,
      sessionId,
      isResume: this.isResume,
      cliVersion: PKG_VERSION,
      getAgent,
      getApp,
      getPermissionMode: () => this.permissionMode,
      getTitleManager: () => this.titleManager,
      getHookHandlers: () => this.hookHandlers,
      onWorkSettled: () => this.applyWorkSettledUi(),
    });
    this.freezeDiagnostics = services.freezeDiagnostics;
    this.files = services.files;
    this.routing = services.routing;
    this.models = services.models;
    this.auth = services.auth;
    this.sandbox = services.sandbox;
    this.permissions = services.permissions;
    this.judge = services.judge;
    this.elicitation = services.elicitation;
    this.status = services.status;
    this.work = services.work;
    this.trust = services.trust;
    this.retry = services.retry;
    this.turns = services.turns;

    this.mcpReload = new McpReloadScheduler({
      cwd: options.cwd,
      getAgent,
      getApp,
      isBusy: () => this.work.isRunning,
      resolveProjectTrust: (cwd, servers) => this.trust.resolveProjectMcpTrust(cwd, servers.map(s => s.name)),
    });
    this.updatePrompt = new UpdatePrompt({
      getApp,
      get activity() { return services.files.activity; },
      flushTranscript: () => this.transcriptWriter.flush(),
    });
  }

  /** Start the session: start the TUI, assemble the agent, open the input loop. */
  async start(): Promise<void> {
    log.info('Session starting', { provider: this.models.provider, model: this.models.modelId, cwd: this.cwd });
    const saved = this.isResume ? await this.readSession(this.sessionId) : null;
    await this.activity.initialize(this.isResume);

    // Register commands
    registerBuiltinCommands();

    // Create TUI
    const callbacks: AppCallbacks = {
      onSubmit: (text) => this.handleInput(text),
      onAbort: () => this.abort(),
      onExit: () => this.shutdown(),
      onTogglePermissionMode: () => this.togglePermissionMode(),
    };
    this.app = new App(callbacks, this.cwd, {
      display: this.display.get(),
      diagnostics: this.freezeDiagnostics,
    });

    // The agent, through the assembly every front end shares. Its events are
    // wired the moment it exists, so nothing it does during setup (MCP
    // connections, skill registration) goes unobserved.
    const { hookHandlers, initialEffort } = await setUpAgent({
      ...this.setupInputs(),
      onCreated: (agent) => {
        this.agent = agent;
        this.startTitleManager();
        this.wireEvents();
        // Tell the user now, not on their first message, if the login is
        // dead. Background: a refresh may go to the network, and startup
        // does not wait.
        this.credentialHealth.start();
      },
    });
    this.hookHandlers = hookHandlers;

    // Watch ~/.cortex/mcp.json and {cwd}/.cortex/mcp.json for changes so we
    // can pick them up between turns without a restart.
    await this.mcpReload.start();

    // Refresh autocomplete now that skills are registered
    this.app.refreshCommands(this.cwd);

    // Show banner. The split-flap settle plays only for a fresh session; a
    // resumed session opens straight to the settled logo.
    const branch = await readGitBranch(this.cwd);
    // Settle the transcript header now that the git branch is known, before any
    // turn events can fire. session_meta is the first line of a fresh transcript.
    await this.transcriptWriter.initialize({ gitBranch: branch });
    const project = this.cwd.split('/').pop() ?? '';
    this.app.transcript.addBanner(PKG_VERSION, project, branch, this.updateInfo ?? undefined, {
      animate: !this.isResume,
    });

    // Update footer
    this.status.pushInitialFooter(branch, initialEffort);

    // Recommend (never apply) /sandbox off when already inside a container.
    void this.sandbox.surfaceContainerRecommendation();

    // Bind and restore the requested session before the editor accepts input.
    if (saved) await this.restoreSaved(this.sessionId, saved);
    else await this.checkpoints.writeInitial();

    // Start TUI event loop
    this.app.start();
    void this.activity.recordAwaitingInput();

    // Surface the interactive update prompt once the input loop is live, and
    // only when this version has not already been skipped. The subtle banner
    // line above remains regardless. Non-blocking so resume can proceed.
    if (this.updateInfo?.shouldPrompt) {
      void this.promptForUpdate(this.updateInfo);
    }
  }

  /**
   * Terminal title: name the tab after what the user is working on. Runs on
   * the utility model and is best-effort, so a failure never disrupts the
   * session. Must be created before wireEvents (onLoopComplete drives it).
   */
  private startTitleManager(): void {
    this.titleManager = new TitleManager({
      mode: this.general.get().terminalTitle,
      cwd: this.cwd,
      setTitle: (title) => this.app?.terminal.setTitle(title),
      complete: async (ctx) => (this.agent ? this.agent.utilityComplete(ctx) : null),
      onError: (err) => log.debug('Terminal title generation failed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    });
    this.titleManager.start();
  }

  /** Run a slash command's long work under a signal Esc aborts. */
  runCancellable<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.commands.run(work);
  }

  /** Show the interactive "update available" overlay (startup and /update). */
  promptForUpdate(info: UpdateInfo): Promise<void> {
    return this.updatePrompt.show(info);
  }

  /** Handle user input: a slash command, or a turn for the agent. */
  private async handleInput(text: string): Promise<void> {
    if (this.resumePending) await this.resumePending;
    if (this.shutdownPromise || !this.sessionAttached) return;
    this.activeInputs++;
    try {
      await this.dispatchInput(text);
    } finally {
      this.activeInputs--;
    }
  }

  private async dispatchInput(text: string): Promise<void> {
    // Check for slash commands
    if (text.startsWith('/')) {
      const parts = text.slice(1).split(/\s+/);
      const cmdName = parts[0];
      if (cmdName) {
        const cmd = getCommand(cmdName);
        if (cmd) {
          await this.activity.recordWorking();
          try {
            await cmd.handler(this, parts.slice(1).filter((p) => p.length > 0));
          } finally {
            if (!this.shutdownPromise) void this.activity.recordAwaitingInput();
          }
          return;
        }
        const hint = retiredCommandHint(cmdName);
        if (hint) {
          this.app?.transcript.addNotification('Unknown command', hint);
          return;
        }
      }
    }

    this.credentialHealth.onUserPrompt();
    await this.turns.submit(text);
  }

  /**
   * The end-of-work UI: everything the user reads as "the agent is done and
   * waiting for me". Fires once per settled exchange, not once per loop.
   */
  private applyWorkSettledUi(): void {
    this.app?.transcript.closeWorkBlock();
    if (this.shutdownPromise) return;
    this.app?.hideStatusSpinner();
    this.app?.focusEditor();
    void this.activity.recordAwaitingInput();
    // One completed exchange: advance the title cadence (regenerates every
    // N turns, idle here so it never competes with the main loop).
    this.titleManager?.onUserTurnComplete();
    // If the MCP config changed during the turn, apply it now. Doing this
    // here (vs mid-turn) avoids invalidating the tool snapshot that
    // pi-agent-core captured at prompt() entry.
    this.mcpReload.runIfPending();
  }

  /** The `/mcp-reload` entry point: same gating as a watcher-driven reload. */
  async triggerMcpReload(): Promise<void> {
    this.mcpReload.schedule('manual');
  }

  /** Wire the agent's events to the TUI, then to the durable records. */
  private wireEvents(): void {
    if (!this.agent || !this.app) return;
    const files = this.files;
    wireAgentEvents(this.agent, this.app, {
      routing: this.routing,
      stream: this.stream,
      retry: this.retry,
      work: this.work,
      status: this.status,
      turns: this.turns,
      get activity() { return files.activity; },
      freezeDiagnostics: this.freezeDiagnostics,
      credentials: this.credentialHealth,
    });
    // After the views, so a turn_end refreshes the displayed context size
    // before the crash checkpoint that records it.
    wireSessionRecords(this.agent, {
      routing: this.routing,
      get checkpoints() { return files.checkpoints; },
      get activity() { return files.activity; },
      get transcriptWriter() { return files.transcriptWriter; },
    });
  }

  /** Abnormal-exit teardown. Cortex owns its sandbox and temporary directory. */
  async disposeSandbox(): Promise<void> {
    await this.agent?.destroy();
  }

  /**
   * Resume a previous session.
   *
   * Composite (v2) saves are preferred; a session written before the
   * composite format existed still loads through the v1 pair, which the
   * facade upgrades transparently. Both go in through the one all-or-nothing
   * `restore()`, which subsumes the three separate loop-level restore calls
   * (history, observational state, usage): those could each land
   * independently and mid-run, while `restore()` applies them in order and
   * refuses outright while a loop is running, so a /resume typed during a
   * turn fails loudly instead of splicing history out from under it.
   */
  async resume(sessionId: string): Promise<void> {
    if (!this.agent || this.shutdownPromise || this.resumePending) return;
    this.resumePending = this.switchSession(sessionId).catch((error: unknown) => {
      this.app?.transcript.addNotification('Resume Failed', error instanceof Error ? error.message : String(error));
    });
    try {
      await this.resumePending;
    } finally {
      this.resumePending = null;
    }
  }

  private async readSession(sessionId: string) {
    const loaded = await this.checkpoints.loadResumable(sessionId);
    if (!loaded) throw new Error(`Session ${sessionId} not found.`);
    return loaded;
  }

  private async switchSession(sessionId: string): Promise<void> {
    if (this.activeInputs > 0 || (this.agent && !this.agent.workSettled)) {
      throw new Error('Wait for the current work to finish before resuming a session.');
    }
    if (this.sessionAttached && sessionId === this.sessionId) {
      await this.checkpoints.writeCurrent();
      await this.transcriptWriter.flush();
      const current = await this.readSession(sessionId);
      this.app?.clearTranscript();
      await this.replaySaved(current);
      return;
    }
    const loaded = await this.readSession(sessionId);
    const previous = this.sessionAttached ? await this.checkpoints.writeCurrent() : null;
    await this.transcriptWriter.flush();
    await this.restoreSaved(sessionId, loaded, previous);
  }

  private async restoreSaved(
    sessionId: string,
    loaded: ResumableSession,
    previous: CortexAgentStateV2 | null = null,
  ): Promise<void> {
    if (!this.agent) return;
    const switching = this.sessionId !== sessionId;
    const previousActivity = this.activity;
    try {
      await this.agent.restore(loaded.artifact);
    } catch (error) {
      // A legacy payload can fail inside a loop's hydration after it replaced history.
      if (previous && this.agent.workSettled) await this.agent.restore(previous);
      throw error;
    }
    if (switching) {
      this.files.select(sessionId);
      this.agent.setSessionId(sessionId);
    }
    this.checkpoints.adoptCreatedAt(loaded.meta.createdAt);
    this.sessionAttached = true;
    if (switching) {
      await previousActivity.recordDone({ code: 0, signal: null, reason: 'session_switched' });
      await this.activity.initialize(true);
      await this.transcriptWriter.initialize({ gitBranch: await readGitBranch(this.cwd) });
      this.resetTitle();
      this.resetClassifier();
      this.retry.clearFailure();
      this.app?.clearTranscript();
    }
    this.status.refreshObservationalMemory();
    this.status.refreshContextUsage();
    await this.replaySaved(loaded);
    await this.checkpoints.writeInitial();
    if (switching) await this.activity.recordAwaitingInput();
  }

  private async replaySaved(loaded: ResumableSession): Promise<void> {
    if (!this.app) return;
    const { replaySavedTranscript } = await import('./persistence/transcript-replay.js');
    this.app.transcript.addNotification('Session Resumed', 'Restored the previous conversation.');
    try {
      await replaySavedTranscript(loaded.meta, loaded.artifact, this.app.transcript);
    } catch (error) {
      this.app.transcript.addNotification('Transcript replay incomplete', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Abort the current agent loop without destroying.
   *
   * Skipped once teardown has begun: the editor discards the promise this
   * returns (Ctrl+C is fire-and-forget), so anything that rejects in here
   * rejects unhandled. CortexAgent.abort() is itself a no-op after destroy,
   * but abort() during shutdown still has nothing to cancel and its activity
   * record would land after the "done" record, so skip the whole body.
   *
   * The `isRunning` gate is what makes Ctrl+C work at all, which is why that
   * flag is keyed on the facade's settlement predicate and not on any single
   * loop's completion.
   */
  async abort(): Promise<void> {
    if (this.shutdownPromise) return;
    this.freezeDiagnostics.recordAbortRequested('session.abort');
    this.commands.cancel(new Error('cancelled'));
    const tearingDown = this.agent?.state === 'destroying' || this.agent?.state === 'destroyed';
    if (this.agent && this.work.isRunning && !tearingDown) {
      await this.agent.abort();
      if (this.shutdownPromise) return;
      void this.activity.recordError({
        category: 'cancelled',
        severity: 'recoverable',
        originalMessage: 'Agent loop cancelled by user',
      });
    }
    this.work.markIdle();
    this.app?.hideStatusSpinner();
    this.app?.focusEditor();
    void this.activity.recordAwaitingInput();
  }

  /** Graceful shutdown: save, destroy agent, stop TUI. */
  shutdown(): Promise<void> {
    return this.shutdownPromise ??= this.finishShutdown();
  }

  private async finishShutdown(): Promise<void> {
    const startedAt = performance.now();
    this.app?.beginShutdown();
    this.retry.stopTicker();
    await this.resumePending?.catch(() => {});

    // Tear down MCP config watcher first so a late filesystem event cannot
    // schedule work against the agent we're about to destroy.
    await this.mcpReload.stop();
    const saveStartedAt = performance.now();

    // Flush pending saves and write one last checkpoint before destroying the agent.
    await this.checkpoints.flush();
    await this.transcriptWriter.flush();
    if (this.agent) await this.checkpoints.saveFinal(this.agent);
    const destroyStartedAt = performance.now();

    if (this.agent) {
      await this.agent.destroy();
      this.agent = null;
    }
    const finishStartedAt = performance.now();

    // Reset the terminal title before tearing down the TUI.
    this.titleManager?.dispose();
    this.credentialHealth.dispose();

    await this.activity.recordDone({ code: 0, signal: null, reason: 'normal_shutdown' });
    await this.activity.flush();
    this.app?.stop();
    log.debug('Session shutdown timings', {
      prepareMs: Math.round(saveStartedAt - startedAt),
      saveMs: Math.round(destroyStartedAt - saveStartedAt),
      destroyAgentMs: Math.round(finishStartedAt - destroyStartedAt),
      finishMs: Math.round(performance.now() - finishStartedAt),
    });
    process.exit(0);
  }

  /**
   * Restore the terminal out of raw mode. Called from crash/signal paths in the
   * entry point before the process exits so a fatal error never leaves the
   * user's terminal wedged. App.stop() is idempotent, so this is safe to call
   * alongside a normal shutdown().
   */
  restoreTerminal(): void {
    this.app?.stop();
  }

  async recordFatalActivityError(error: unknown): Promise<void> {
    if (!this.sessionAttached) return;
    await this.activity.recordError(error instanceof Error ? error : String(error), true);
    await this.activity.flush();
  }

  async recordSignalActivityError(signal: NodeJS.Signals): Promise<void> {
    await this.activity.recordError({
      category: 'cancelled',
      severity: 'recoverable',
      originalMessage: `Process terminated by ${signal}`,
    }, true);
    await this.activity.flush();
  }

  /** What the shared agent assembly needs from this session. */
  private setupInputs(): Omit<AgentSetupDeps, 'onCreated'> {
    return {
      agentMode: this.agentMode,
      sessionId: this.sessionId,
      model: this.model,
      cwd: this.cwd,
      mode: this.mode,
      config: this.config,
      persistResult: this.files.persistResult,
      initialUtilityModelId: this.initialUtilityModelId,
      sandbox: this.sandbox,
      permissions: this.permissions,
      auth: this.auth,
      models: this.models,
      status: this.status,
      trust: this.trust,
      elicitation: this.elicitation,
    };
  }

  /**
   * The config handed to CortexAgent.create(), so the mode is assertable
   * without standing up a TUI and a sandbox.
   */
  private buildAgentConfig(): CortexAgentConfig {
    return agentConfigFor(this.setupInputs());
  }

  // -------------------------------------------------------------------------
  // Public accessors for command handlers
  // -------------------------------------------------------------------------

  getAgent(): CortexAgent | null { return this.agent; }
  getApp(): App | null { return this.app; }
  getDisplayPreferences(): DisplayPreferences { return this.display; }
  getGeneralPreferences(): GeneralPreferences { return this.general; }

  /** What the assembly resolved to where it differs from the config. Read live. */
  getResolutionReport(): ResolutionNote[] { return this.status.resolutionReport(); }
  getPermissionMode(): PermissionMode { return this.permissionMode; }
  /** The facade mode in force, resolved at construction. See {@link agentMode}. */
  getAgentMode(): NonNullable<CortexAgentConfig['mode']> { return this.agentMode; }
  /**
   * Change the permission mode. A person's action only: the callers are the
   * /permissions command and Shift+Tab, never a tool.
   */
  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
    this.app?.updateStatus({ permissionMode: mode });
    void this.status.refreshEnvironment();
  }
  /** Shift+Tab: between ask and auto, never into bypass. */
  togglePermissionMode(): void { this.setPermissionMode(toggledPermissionMode(this.permissionMode)); }
  getPreferredEffort(): ThinkingLevel { return this.models.getPreferredEffort(); }
  getEffectiveEffort(): ThinkingLevel { return this.models.getEffectiveEffort(); }
  setPreferredEffort(level: ThinkingLevel): Promise<void> { return this.models.setPreferredEffort(level); }

  /** Reset the terminal title on a fresh-start signal (e.g. /clear). */
  resetTitle(): void { this.titleManager?.reset(); }
  /** A fresh conversation: the classifier forgets what was asked and done, and the folders reads were allowed from. */
  resetClassifier(): void {
    this.judge.reset();
    this.permissions.resetSessionGrants();
  }
  getSandboxRung(): SandboxRung { return this.sandbox.getRung(); }
  getSandboxStatus(): SandboxStatus | undefined { return this.sandbox.getStatus(); }
  getSandboxPolicy(): SandboxPolicy | undefined { return this.sandbox.getPolicy(); }
  isSandboxConfigEnabled(): boolean { return this.sandbox.isConfigEnabled(); }
  /**
   * Change the trust rung. A HUMAN action only: the sole caller is the
   * /sandbox slash command, never a tool, so an agent cannot widen its own
   * containment.
   */
  setSandboxRung(rung: SandboxRung): Promise<{ changed: boolean; reason?: string }> {
    return this.sandbox.setRung(rung);
  }
  /** Domain grants for transparency surfaces (/sandbox status). */
  getNetworkGrantInfo(): { persisted: readonly string[]; session: readonly string[] } {
    return this.permissions.getNetworkGrantInfo();
  }
  getProviderManager(): ProviderManager { return this.providerManager; }
  getCredentialStore(): CredentialStore { return this.credentialStore; }
  getProvider(): string { return this.models.provider; }
  getModelId(): string { return this.models.modelId; }
  getCwd(): string { return this.cwd; }

  setUtilityModel(modelId: string): Promise<void> { return this.models.setUtilityModel(modelId); }
  resetUtilityModel(): Promise<void> { return this.models.resetUtilityModel(); }
  switchModel(modelId: string): Promise<void> { return this.models.switchModel(modelId); }
  /** Switch provider (and /login, which always ends here), then check the new login. */
  async switchProvider(provider: string, modelId: string): Promise<void> {
    await this.models.switchProvider(provider, modelId);
    void this.credentialHealth.check();
  }
}
