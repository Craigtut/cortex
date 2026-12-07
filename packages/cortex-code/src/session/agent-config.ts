/**
 * The CortexAgentConfig every Cortex Code front end hands to
 * CortexAgent.create() (see session/agent-setup).
 */

import type {
  CortexAgentConfig,
  CortexDiagnosticsConfig,
  CortexModel,
  PromptWatchdogDiagnosticsConfig,
  SandboxOptions,
} from '@animus-labs/cortex';
import type { CortexCodeConfig } from '../config/config.js';
import type { Mode } from '../modes/types.js';
import { log } from '../logger.js';

export interface AgentConfigInput {
  /**
   * Passed explicitly rather than left to the facade default, which is
   * duplex. See `resolveAgentMode` for why passthrough is this CLI's default.
   */
  agentMode: NonNullable<CortexAgentConfig['mode']>;
  sessionId: string;
  model: CortexModel;
  cwd: string;
  mode: Mode;
  config: CortexCodeConfig;
  persistResult: NonNullable<CortexAgentConfig['persistResult']>;
  disableTools?: CortexAgentConfig['disableTools'];
  sandbox: SandboxOptions | undefined;
  /**
   * A cost ceiling for this run, in USD, across every loop, sub-agent and
   * utility call. Unset by the interactive session (see buildAgentConfig);
   * `cortex exec --max-cost` sets it.
   */
  maxCostUsd?: number | undefined;
  resolvePermission: NonNullable<CortexAgentConfig['resolvePermission']>;
  /**
   * WebFetch's egress gate: the same decision function the sandbox egress
   * proxy consults for shell commands, so one grant covers both paths.
   */
  resolveNetworkAccess: NonNullable<CortexAgentConfig['resolveNetworkAccess']>;
  getAuth: NonNullable<CortexAgentConfig['getAuth']>;
}

export function buildAgentConfig(input: AgentConfigInput): CortexAgentConfig {
  const diagnostics = buildDiagnosticsConfig(input.config);
  return {
    // No cost ceiling unless the run asks for one (`cortex exec --max-cost`).
    // The interactive session never does, deliberately. Without it the facade's
    // aggregate guard is uncapped, so a duplex session (two resident loops,
    // sub-agents, lookups, doubled observational spend) has no session
    // ceiling. This CLI sets no `budgetGuard.maxCost` either, so a session cap
    // would be the only cost limit in the product, and it would hard-stop a
    // long coding session mid-task with no prior warning. Cost limits here
    // want a warning tier before a stop, which is a product decision rather
    // than a constant to pick. The absence is visible instead:
    // `duplex-cost-cap-unset` is in the resolution report `/status` prints.
    mode: input.agentMode,
    sessionId: input.sessionId,
    model: input.model,
    utilityModel: 'default',
    workingDirectory: input.cwd,
    initialBasePrompt: input.mode.systemPrompt,
    slots: input.mode.contextSlots,
    ...(input.disableTools ? { disableTools: input.disableTools } : {}),
    resolvePermission: input.resolvePermission,
    resolveNetworkAccess: input.resolveNetworkAccess,
    // The permission flow assesses each Bash command and decides who approves
    // what the assessment finds (permissions/preflight.ts).
    bash: { concernsGated: true },
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    getAuth: input.getAuth,
    ...costCeiling(input),
    contextWindowLimit: input.config.contextWindowLimit ?? null,
    persistResult: input.persistResult,
    logger: log,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

/**
 * The same ceiling in either mode. Duplex has its own aggregate key; in
 * passthrough the one loop's guard is made to span what that aggregate
 * spans: the whole run, sub-agents and utility spend included.
 */
function costCeiling(input: AgentConfigInput): Partial<CortexAgentConfig> {
  if (input.maxCostUsd === undefined) return {};
  if (input.agentMode === 'duplex') return { duplex: { maxTotalCost: input.maxCostUsd } };
  return {
    budgetGuard: {
      maxCost: input.maxCostUsd,
      scope: 'lifetime',
      includeChildUsage: true,
      includeUtilityUsage: true,
    },
  };
}

function buildDiagnosticsConfig(config: CortexCodeConfig): CortexDiagnosticsConfig | undefined {
  const freeze = config.diagnostics?.freeze;
  if (!freeze?.enabled) return undefined;
  const watchdog: PromptWatchdogDiagnosticsConfig = { enabled: true };
  if (freeze.promptWatchdogIntervalMs !== undefined) watchdog.heartbeatIntervalMs = freeze.promptWatchdogIntervalMs;
  if (freeze.abortWaitWarningMs !== undefined) watchdog.abortWaitWarningMs = freeze.abortWaitWarningMs;
  return { promptWatchdog: watchdog };
}
