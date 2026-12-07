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

import type {
  CortexAgent,
  CortexAgentConfig,
  McpElicitationHandler,
  ProviderManager,
  SandboxRung,
  ThinkingLevel,
} from '@animus-labs/cortex';
import type { FileSessionActivityReporter } from '../activity/session-activity.js';
import type { CortexCodeConfig } from '../config/config.js';
import type { CredentialStore } from '../config/credentials.js';
import { FreezeDiagnostics } from '../diagnostics/freeze.js';
import { applyPreTurnHooks } from '../hooks/pre-turn.js';
import type { HookEvent, HookHandler } from '../hooks/types.js';
import { createElicitationHandler } from '../mcp/elicitation.js';
import { SessionFiles } from '../persistence/session-files.js';
import type { Mode } from '../modes/types.js';
import { resolvePermissionSettings } from '../config/permission-settings.js';
import { ActionJudge, sessionClassifierPolicy, type JudgedAction } from '../permissions/action-judge.js';
import type { PermissionMode } from '../permissions/mode.js';
import { PermissionBroker } from '../permissions/prompt-broker.js';
import { PromptLock } from '../permissions/prompt-lock.js';
import { workspaceSettingsPath } from '../permissions/rules.js';
import type { SessionCheckpoints } from '../persistence/session-checkpoints.js';
import type { TranscriptWriter } from '../persistence/transcript-writer.js';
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
  getPermissionMode: () => PermissionMode;
  /** Every classifier outcome, for a front end that records them. */
  onJudged?: (outcome: JudgedAction) => void;
  getTitleManager: () => TitleManager | null;
  getHookHandlers: () => Record<HookEvent, HookHandler[]> | null;
  /** The end-of-work UI, applied once per settled exchange. */
  onWorkSettled: () => void;
}

export interface SessionServices {
  files: SessionFiles;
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
  /** The action classifier and the record of what the person asked for. */
  judge: ActionJudge;
  /** Answers MCP servers' requests for user input. */
  elicitation: McpElicitationHandler;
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
  status = new SessionStatusView({
    cwd,
    modeName: options.mode.name,
    agentMode: options.agentMode,
    models,
    sandbox,
    getYoloMode: () => options.getPermissionMode() === 'bypass',
    getAgent,
    getApp,
  });
  const statusView = status;
  const files = new SessionFiles({
    cwd,
    cliVersion: options.cliVersion,
    isResume: options.isResume,
    sessionId: options.sessionId,
    agentMode: options.agentMode,
    getAgent,
    describe: () => ({
      mode: options.mode.name,
      provider: models.provider,
      model: models.modelId,
      cwd,
      contextTokenCount: statusView.contextTokens(),
    }),
  });
  // The classifier judges through the agent's utility model. Before an agent
  // exists there is nothing to ask, which the judge reports as "no verdict".
  const configuredPolicy = resolvePermissionSettings(options.config.permissions).classifierPolicy;
  const judge = new ActionJudge({
    complete: () => {
      const agent = getAgent();
      return agent ? (context, completeOptions) => agent.utilityComplete(context, completeOptions) : null;
    },
    policy: () => sessionClassifierPolicy(configuredPolicy, { cwd, sandbox: sandbox.getStatus()?.filesystem ?? 'off' }),
    ...(options.onJudged ? { onJudged: options.onJudged } : {}),
  });
  // One prompt on screen at a time: tool, network and MCP elicitation asks.
  const promptLock = new PromptLock();
  const permissions = new PermissionBroker({
    cwd,
    settingsPath,
    get activity() { return files.activity; },
    sandbox,
    getApp,
    getMode: options.getPermissionMode,
    judge,
    promptLock,
  });
  const elicitation = createElicitationHandler({
    getApp,
    promptLock,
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
    get activity() { return files.activity; },
    get transcriptWriter() { return files.transcriptWriter; },
    retry,
    status: statusView,
    work,
    recordIntent: text => judge.recordIntent(text),
    applyPreTurnHooks: (text) => applyPreTurnHooks(
      options.getHookHandlers()?.pre_turn ?? [],
      { sessionId: files.sessionId, cwd },
      text,
    ),
  });

  return {
    freezeDiagnostics,
    get activity() { return files.activity; },
    get transcriptWriter() { return files.transcriptWriter; },
    routing,
    models,
    auth,
    sandbox,
    permissions,
    judge,
    elicitation,
    status: statusView,
    files,
    get checkpoints() { return files.checkpoints; },
    work,
    trust,
    retry,
    turns,
  };
}
