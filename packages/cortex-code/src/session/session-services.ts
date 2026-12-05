/**
 * The collaborators every Cortex Code session runs on, built in one place
 * for every front end. The interactive session and `cortex exec` both build
 * theirs here, so the parts that decide what the agent may do and what is
 * kept of it (permissions, sandbox, models, checkpoints, transcript) cannot
 * drift between the agent a user runs and the agent a benchmark runs.
 *
 * Each collaborator reads the agent and the app through getters and
 * handles a missing app, so a headless front end passes `() => null`.
 */

import type { CortexAgent, CortexAgentConfig, ProviderManager, SandboxRung, ThinkingLevel } from '@animus-labs/cortex';
import { FileSessionActivityReporter } from '../activity/session-activity.js';
import type { CortexCodeConfig } from '../config/config.js';
import type { CredentialStore } from '../config/credentials.js';
import { FreezeDiagnostics } from '../diagnostics/freeze.js';
import { applyPreTurnHooks } from '../hooks/pre-turn.js';
import type { HookEvent, HookHandler } from '../hooks/types.js';
import { log } from '../logger.js';
import type { Mode } from '../modes/types.js';
import { PermissionBroker } from '../permissions/prompt-broker.js';
import { workspaceSettingsPath } from '../permissions/rules.js';
import { SessionCheckpoints } from '../persistence/session-checkpoints.js';
import { TranscriptWriter } from '../persistence/transcript-writer.js';
import { AuthResolver } from '../providers/api-key-resolver.js';
import type { TitleManager } from '../terminal/title-manager.js';
import type { App } from '../tui/app.js';
import { LoopRouting } from './loop-routing.js';
import { ModelSelection } from './model-selection.js';
import { RetryStatusLine } from './retry-status.js';
import { SessionSandbox } from './sandbox-state.js';
import { SessionStatusView } from './status-view.js';
import { ProjectTrustGates } from './trust-gates.js';
import { TurnRunner } from './turn-runner.js';
import { WorkTracker } from './work-tracker.js';

export interface SessionServicesOptions {
  config: CortexCodeConfig;
  agentMode: NonNullable<CortexAgentConfig['mode']>;
  mode: Mode;
  provider: string;
  modelId: string;
  initialEffort: ThinkingLevel;
  providerManager: ProviderManager;
  credentialStore: CredentialStore;
  cwd: string;
  sessionId: string;
  /** True when the session was launched to resume a saved one. */
  isResume: boolean;
  cliVersion: string;
  /** See SessionSandboxDeps.rungOverride. */
  sandboxRungOverride?: SandboxRung | undefined;

  getAgent: () => CortexAgent | null;
  getApp: () => App | null;
  getYoloMode: () => boolean;
  getTitleManager: () => TitleManager | null;
  getHookHandlers: () => Record<HookEvent, HookHandler[]> | null;
  /** The end-of-work UI, applied once per settled exchange. */
  onWorkSettled: () => void;
}

export interface SessionServices {
  freezeDiagnostics: FreezeDiagnostics;
  activity: FileSessionActivityReporter;
  /**
   * Durable append-only conversation log, separate from the lossy state
   * snapshot. Read by sibling apps to summarize where a session left off.
   */
  transcriptWriter: TranscriptWriter;
  routing: LoopRouting;
  models: ModelSelection;
  auth: AuthResolver;
  sandbox: SessionSandbox;
  permissions: PermissionBroker;
  status: SessionStatusView;
  checkpoints: SessionCheckpoints;
  work: WorkTracker;
  trust: ProjectTrustGates;
  retry: RetryStatusLine;
  turns: TurnRunner;
}

export function createSessionServices(options: SessionServicesOptions): SessionServices {
  const { getAgent, getApp, cwd } = options;
  const settingsPath = workspaceSettingsPath(cwd);

  const freezeDiagnostics = new FreezeDiagnostics(options.config.diagnostics?.freeze);
  const activity = new FileSessionActivityReporter(options.sessionId, cwd, {
    onWriteError: (error) => {
      log.warn('Session activity write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
  const transcriptWriter = new TranscriptWriter(options.sessionId, cwd, {
    cliVersion: options.cliVersion,
    provider: options.provider,
    model: options.modelId,
    resume: options.isResume,
    onWriteError: (error) => {
      log.warn('Session transcript write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const routing = new LoopRouting(options.agentMode);
  const models = new ModelSelection({
    provider: options.provider,
    modelId: options.modelId,
    initialEffort: options.initialEffort,
    config: options.config,
    providerManager: options.providerManager,
    credentialStore: options.credentialStore,
    getAgent,
    getApp,
  });
  const auth = new AuthResolver(options.credentialStore, options.providerManager);
  // Declared before the sandbox so its rung-change callback can reach it.
  let status: SessionStatusView | null = null;
  const sandbox = new SessionSandbox({
    config: options.config,
    cwd,
    settingsPath,
    getAgent,
    getApp,
    onRungChanged: async () => { await status?.refreshEnvironment(); },
    rungOverride: options.sandboxRungOverride,
  });
  const permissions = new PermissionBroker({
    cwd,
    settingsPath,
    activity,
    sandbox,
    getApp,
    getYoloMode: options.getYoloMode,
  });
  status = new SessionStatusView({
    cwd,
    modeName: options.mode.name,
    agentMode: options.agentMode,
    models,
    sandbox,
    getYoloMode: options.getYoloMode,
    getAgent,
    getApp,
  });
  const statusView = status;
  const checkpoints = new SessionCheckpoints({
    sessionId: options.sessionId,
    agentMode: options.agentMode,
    getAgent,
    describe: () => ({
      mode: options.mode.name,
      provider: models.provider,
      model: models.modelId,
      cwd,
      contextTokenCount: statusView.displayedContextTokens(),
    }),
  });
  const work = new WorkTracker({
    getAgent,
    freezeDiagnostics,
    onSettled: options.onWorkSettled,
  });
  const trust = new ProjectTrustGates(cwd, getAgent, getApp);
  const retry = new RetryStatusLine(getApp);
  const turns = new TurnRunner({
    getAgent,
    getApp,
    getTitleManager: options.getTitleManager,
    activity,
    transcriptWriter,
    retry,
    status: statusView,
    work,
    applyPreTurnHooks: (text) => applyPreTurnHooks(
      options.getHookHandlers()?.pre_turn ?? [],
      { sessionId: options.sessionId, cwd },
      text,
    ),
  });

  return {
    freezeDiagnostics,
    activity,
    transcriptWriter,
    routing,
    models,
    auth,
    sandbox,
    permissions,
    status: statusView,
    checkpoints,
    work,
    trust,
    retry,
    turns,
  };
}
