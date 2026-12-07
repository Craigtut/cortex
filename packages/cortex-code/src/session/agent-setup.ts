/**
 * The agent's assembly, shared by every front end: the interactive session
 * and `cortex exec` build their agent through this one sequence, so the
 * agent a benchmark runs is the agent a user runs.
 *
 * Its inputs are the collaborators it configures, not a TUI. Each one
 * already handles a missing app (prompts are blocked or skipped), so what
 * differs between front ends is only whether a human can be asked.
 */

import {
  CortexAgent,
  type CortexAgentConfig,
  type CortexModel,
  type McpElicitationHandler,
  type ThinkingLevel,
} from '@animus-labs/cortex';
import type { CortexCodeConfig } from '../config/config.js';
import { discoverProjectContext } from '../discovery/context.js';
import type { HookEvent, HookHandler } from '../hooks/types.js';
import { log } from '../logger.js';
import type { Mode } from '../modes/types.js';
import type { PermissionBroker } from '../permissions/prompt-broker.js';
import type { AuthResolver } from '../providers/api-key-resolver.js';
import { buildAgentConfig } from './agent-config.js';
import type { ModelSelection } from './model-selection.js';
import type { SessionSandbox } from './sandbox-state.js';
import type { SessionStatusView } from './status-view.js';
import type { ProjectTrustGates } from './trust-gates.js';

export interface AgentSetupDeps {
  agentMode: NonNullable<CortexAgentConfig['mode']>;
  sessionId: string;
  model: CortexModel;
  cwd: string;
  mode: Mode;
  config: CortexCodeConfig;
  persistResult: NonNullable<CortexAgentConfig['persistResult']>;
  disableTools?: CortexAgentConfig['disableTools'];
  /** A cost ceiling for this run, in USD. Unset: uncapped (see buildAgentConfig). */
  maxCostUsd?: number | undefined;
  /** Applied after creation when set (`--utility-model`). */
  initialUtilityModelId?: string | undefined;

  sandbox: Pick<SessionSandbox, 'init' | 'getAgentOptions' | 'applyState'>;
  permissions: Pick<PermissionBroker, 'load' | 'resolvePermission' | 'resolveNetworkAccess'>;
  auth: Pick<AuthResolver, 'getAuth'>;
  models: Pick<ModelSelection, 'applyInitialUtilityModel' | 'reconcileEffort'>;
  status: Pick<SessionStatusView, 'refreshEnvironment'>;
  trust: Pick<ProjectTrustGates, 'connectMcpServers' | 'loadHooks' | 'registerSkills'>;
  /**
   * Answers MCP servers' requests for user input (session-services). Omit
   * when no one can answer (exec): servers are then told this client cannot
   * elicit and use their own fallbacks.
   */
  elicitation?: McpElicitationHandler;

  /**
   * Called the moment the agent exists, before anything configures it. The
   * host stores it here, because every collaborator reads the agent through
   * the host's getter, and wires whatever it observes the agent with.
   */
  onCreated: (agent: CortexAgent) => void;
}

export interface AgentSetupResult {
  agent: CortexAgent;
  /** Lifecycle hooks, or null when loading failed (the session runs without). */
  hookHandlers: Record<HookEvent, HookHandler[]> | null;
  /** The thinking level in force after reconciling against the model. */
  initialEffort: ThinkingLevel;
}

/**
 * The config handed to CortexAgent.create(). Separate from setUpAgent so
 * the assembled config is assertable without a sandbox or an agent. Reads
 * the sandbox options, so it is meaningful only after `sandbox.init()`.
 */
export function agentConfigFor(deps: Omit<AgentSetupDeps, 'onCreated' | 'models' | 'status' | 'trust' | 'elicitation'>): CortexAgentConfig {
  return buildAgentConfig({
    agentMode: deps.agentMode,
    sessionId: deps.sessionId,
    model: deps.model,
    cwd: deps.cwd,
    mode: deps.mode,
    config: deps.config,
    persistResult: deps.persistResult,
    disableTools: deps.disableTools,
    sandbox: deps.sandbox.getAgentOptions(),
    maxCostUsd: deps.maxCostUsd,
    resolvePermission: (toolName, toolArgs, context) =>
      deps.permissions.resolvePermission(toolName, toolArgs, context),
    resolveNetworkAccess: (req) => deps.permissions.resolveNetworkAccess(req),
    getAuth: (provider) => deps.auth.getAuth(provider),
  });
}

/** Assemble the agent, in order. */
export async function setUpAgent(deps: AgentSetupDeps): Promise<AgentSetupResult> {
  // Persisted permission rules and network grants decide what runs unasked.
  await deps.permissions.load();

  // The OS sandbox is resolved before the agent so its Bash spawns are
  // contained from the first tool call. Warn-and-continue when the host
  // cannot enforce: the status is surfaced and the agent still runs.
  await deps.sandbox.init();

  // Built-in tools are auto-registered by Cortex.
  const agent = await CortexAgent.create(agentConfigFor(deps));
  deps.onCreated(agent);
  // Before any MCP server connects: the elicitation capability is declared
  // in the handshake only when a handler is set.
  if (deps.elicitation) agent.setMcpElicitationHandler(deps.elicitation);
  deps.sandbox.applyState(agent.getSandboxState());

  if (deps.initialUtilityModelId) {
    await deps.models.applyInitialUtilityModel(deps.initialUtilityModelId);
  }

  // Context slots: the mode's system prompt and the project's own context.
  const projectContext = await discoverProjectContext(deps.cwd);
  const ctx = agent.getContextManager();
  ctx.setSlot('system-prompt', deps.mode.systemPrompt);
  if (projectContext) ctx.setSlot('project-context', projectContext);

  // The model's environment block (date, cwd, branch, model, sandbox rung).
  await deps.status.refreshEnvironment();

  // MCP servers, with trust-on-first-use for project-local configs.
  await deps.trust.connectMcpServers();

  // Lifecycle hooks from ~/.cortex/hooks.json and {cwd}/.cortex/hooks.json.
  // Non-fatal: a malformed config yields no hooks rather than blocking
  // startup. Project hooks pass the trust gate first, so a cloned repo
  // cannot run its hooks.json on the first turn.
  let hookHandlers: Record<HookEvent, HookHandler[]> | null;
  try {
    hookHandlers = await deps.trust.loadHooks();
  } catch (err) {
    log.warn('Hook loader failed; running without hooks', {
      error: err instanceof Error ? err.message : String(err),
    });
    hookHandlers = null;
  }

  // Skills. Global skills are user-authored and always registered. Project
  // skills run shell on load, so they pass the trust gate first: an
  // untrusted project's skills are not registered, so not model-invocable.
  await deps.trust.registerSkills();

  const { effective: initialEffort } = await deps.models.reconcileEffort();
  return { agent, hookHandlers, initialEffort };
}
