/**
 * `cortex exec`: the composition root for one headless run
 * (docs/cortex-code/exec-mode.md).
 *
 * Builds the same collaborators and the same agent as the interactive
 * session (session/session-services, session/agent-setup), with no app: a
 * call that would prompt is blocked and a trust gate is skipped. Submits
 * the prompt through the same turn path, waits for the session stream's
 * `settled` (in duplex, the relayed result, not the acknowledgment), saves
 * the session, and reports.
 */

import { writeFile } from 'node:fs/promises';
import {
  createSessionStream,
  TOOL_NAMES,
  type CortexAgent,
  type SettledEvent,
} from '@animus-labs/cortex';
import { resolveAgentMode } from '../config/config.js';
import { resolvePermissionSettings, type PermissionSettings } from '../config/permission-settings.js';
import { DEFAULT_BLOCK_LIMITS, type JudgedAction } from '../permissions/action-judge.js';
import { bypassRefusal } from '../permissions/bypass-guard.js';
import { BYPASS_START_WARNING, type PermissionMode } from '../permissions/mode.js';
import { execPermissionMode } from '../permissions/starting-mode.js';
import { log } from '../logger.js';
import { BUILD_MODE } from '../modes/build.js';
import type { Mode } from '../modes/types.js';
import { generateSessionId } from '../persistence/sessions.js';
import { setUpAgent } from '../session/agent-setup.js';
import { createSessionServices, type SessionServices } from '../session/session-services.js';
import { wireSessionRecords } from '../session/session-records.js';
import { readGitBranch } from '../session/status-view.js';
import type { TurnOutcome } from '../session/turn-runner.js';
import { execUsageText, parseExecArgs } from './args.js';
import { resolveLaunch, type ExecLaunch, type PromptSource } from './launch.js';
import {
  createJsonSink,
  createPlainSink,
  type ExecCompletedInfo,
  type ExecSink,
  type ExecStatus,
  type OutputStream,
} from './output.js';

export const EXIT = {
  completed: 0,
  failed: 1,
  usage: 2,
  /** Stopped because the action classifier blocked too much (see ActionJudge.blockLimitReached). */
  classifierBlockLimit: 3,
  sigint: 130,
  sigterm: 143,
} as const;

/** Where signals come from; process by default, a stub in tests. */
export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface ExecOptions {
  version: string;
  cwd: string;
  stdin: PromptSource;
  stdout: OutputStream;
  stderr: OutputStream;
  signals?: SignalSource;
  /** The mode (system prompt and slots). The build mode unless a test says otherwise. */
  mode?: Mode;
  /** How long to wait for work to settle after an abort before giving up on it. */
  abortGraceMs?: number;
  /** Null when bypass may start. The root check by default, a stub in tests. */
  bypassRefusal?: () => Promise<string | null>;
}

/** Run `cortex exec` with the arguments after `exec`. Resolves to the exit code. */
export async function runExec(argv: readonly string[], options: ExecOptions): Promise<number> {
  const parsed = parseExecArgs(argv);
  if (parsed.kind === 'help') {
    options.stdout.write(`${execUsageText(options.version)}\n`);
    return EXIT.completed;
  }
  if (parsed.kind === 'error') {
    options.stderr.write(`cortex exec: ${parsed.message}\nRun 'cortex exec --help' for usage.\n`);
    return EXIT.usage;
  }

  const notice = (message: string): void => { options.stderr.write(`${message}\n`); };
  const launched = await resolveLaunch(parsed.args, { cwd: options.cwd, stdin: options.stdin, notice });
  if (launched.kind === 'error') {
    options.stderr.write(`cortex exec: ${launched.message}\n`);
    return EXIT.usage;
  }
  return runLaunch(launched.launch, options);
}

/** Run an already-resolved launch. Resolves to the exit code. */
export function runLaunch(launch: ExecLaunch, options: ExecOptions): Promise<number> {
  return new ExecRun(launch, options).run();
}

class ExecRun {
  private agent: CortexAgent | null = null;
  private hookHandlers: Awaited<ReturnType<typeof setUpAgent>>['hookHandlers'] = null;
  private readonly services: SessionServices;
  private readonly sink: ExecSink;
  private readonly sessionId: string;
  private readonly agentMode: ReturnType<typeof resolveAgentMode>;
  private readonly startedAt = Date.now();
  private abortedBy: 'SIGINT' | 'SIGTERM' | null = null;
  /** Set when the classifier's block limit stopped the run. */
  private blockLimit: 'consecutive' | 'total' | null = null;
  private readonly permissionSettings: PermissionSettings;
  /**
   * Ask until setup has resolved the sandbox, which decides the default.
   * Nothing is asked for before then: the prompt has not been submitted.
   */
  private permissionMode: PermissionMode;
  /** Resolves when waiting for an aborted run to wind down should stop. */
  private readonly stopWaiting: Promise<void>;
  private releaseWait: () => void = () => {};

  constructor(private readonly launch: ExecLaunch, private readonly options: ExecOptions) {
    const { args } = launch;
    this.sessionId = launch.resumeSessionId ?? generateSessionId();
    this.agentMode = resolveAgentMode(args.duplex, launch.config.agentMode);
    this.stopWaiting = new Promise((resolve) => { this.releaseWait = resolve; });
    this.permissionSettings = resolvePermissionSettings(launch.config.permissions);
    this.permissionMode = args.permissionMode ?? 'ask';
    this.sink = args.json
      ? createJsonSink({ stdout: options.stdout, stderr: options.stderr })
      : createPlainSink({ stdout: options.stdout, stderr: options.stderr });
    this.services = createSessionServices({
      config: launch.config,
      agentMode: this.agentMode,
      mode: this.mode,
      provider: launch.provider,
      modelId: launch.modelId,
      initialEffort: launch.effort,
      providerManager: launch.providerManager,
      credentialStore: launch.credentialStore,
      cwd: launch.cwd,
      sessionId: this.sessionId,
      isResume: launch.resumeSessionId !== undefined,
      cliVersion: options.version,
      sandboxRungOverride: args.sandbox,
      getAgent: () => this.agent,
      // No one is here: prompts block, trust gates skip, nothing renders.
      getApp: () => null,
      getPermissionMode: () => this.permissionMode,
      onJudged: (outcome) => this.onJudged(outcome),
      getTitleManager: () => null,
      getHookHandlers: () => this.hookHandlers,
      onWorkSettled: () => {},
    });
  }

  private get mode(): Mode {
    return this.options.mode ?? BUILD_MODE;
  }

  async run(): Promise<number> {
    for (const warning of this.permissionSettings.warnings) this.sink.notice(`cortex exec: ${warning}`);
    if (this.launch.args.permissionMode === 'bypass') {
      const refusal = await (this.options.bypassRefusal ?? (() => bypassRefusal()))();
      if (refusal !== null) {
        this.sink.notice(`cortex exec: ${refusal}`);
        return EXIT.usage;
      }
      this.sink.notice(`cortex exec: ${BYPASS_START_WARNING}`);
    }
    const signals = this.options.signals ?? process;
    const onSigint = (): void => this.onSignal('SIGINT');
    const onSigterm = (): void => this.onSignal('SIGTERM');
    signals.on('SIGINT', onSigint);
    signals.on('SIGTERM', onSigterm);
    try {
      const agent = await this.setUp();
      if (!agent) return EXIT.usage;
      this.permissionMode = execPermissionMode(
        this.launch.args.permissionMode,
        this.permissionSettings.defaultMode,
        this.services.sandbox.getStatus(),
      );
      return await this.execute(agent);
    } finally {
      signals.off('SIGINT', onSigint);
      signals.off('SIGTERM', onSigterm);
      await this.agent?.destroy().catch(() => {});
    }
  }

  /** The agent, restored when resuming; null (after a notice) when setup failed. */
  private async setUp(): Promise<CortexAgent | null> {
    const { services, launch } = this;
    try {
      const loaded = launch.resumeSessionId === undefined ? null : await services.checkpoints.loadResumable(launch.resumeSessionId);
      if (launch.resumeSessionId !== undefined && !loaded) {
        this.sink.notice(`cortex exec: No saved session ${launch.resumeSessionId}.`);
        return null;
      }
      await services.activity.initialize(loaded !== null);
      const { agent, hookHandlers } = await setUpAgent({
        agentMode: this.agentMode,
        sessionId: this.sessionId,
        model: launch.model,
        cwd: launch.cwd,
        mode: this.mode,
        config: launch.config,
        persistResult: services.files.persistResult,
        disableTools: launch.args.noWebFetch ? [TOOL_NAMES.WebFetch] : undefined,
        maxCostUsd: launch.args.maxCostUsd,
        initialUtilityModelId: launch.utilityModelId,
        sandbox: services.sandbox,
        permissions: services.permissions,
        auth: services.auth,
        models: services.models,
        status: services.status,
        trust: services.trust,
        // No elicitation handler: exec cannot answer, so it does not declare
        // the capability, and servers use their own fallbacks.
        onCreated: (created) => {
          this.agent = created;
          wireSessionRecords(created, services);
        },
      });
      this.hookHandlers = hookHandlers;

      if (loaded) {
        await agent.restore(loaded.artifact);
        services.checkpoints.adoptCreatedAt(loaded.meta.createdAt);
      }

      await services.transcriptWriter.initialize({ gitBranch: await readGitBranch(launch.cwd) });
      // On disk before any work, so a crash mid-run leaves a listable,
      // resumable session (re-baselined after a restore, as resume does).
      await services.checkpoints.writeInitial();
      return agent;
    } catch (err) {
      log.error('Exec setup failed', { error: err instanceof Error ? err.message : String(err) });
      this.sink.notice(`cortex exec: setup failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async execute(agent: CortexAgent): Promise<number> {
    const { services, launch } = this;
    const sandboxStatus = services.sandbox.getStatus();
    this.sink.started({
      cliVersion: this.options.version,
      cwd: launch.cwd,
      sessionId: this.sessionId,
      resumed: launch.resumeSessionId !== undefined,
      permissions: this.permissionMode,
      sandbox: { rung: services.sandbox.getRung(), status: sandboxStatus ?? null },
      maxCostUsd: launch.args.maxCostUsd ?? null,
    });

    // Subscribed after setup and restore, so the first settled span is the
    // prompt's.
    const stream = createSessionStream(agent, {
      includeReasoning: launch.args.json && launch.args.includeReasoning,
      logger: log,
    });
    let settled: SettledEvent | null = null;
    let onSettled: (() => void) | null = null;
    const unsubscribe = stream.subscribe((event) => {
      this.sink.event(event);
      if (event.type === 'settled' && settled === null) {
        settled = event;
        onSettled?.();
      }
    });
    const settledSignal = new Promise<void>((resolve) => { onSettled = resolve; });

    // A signal during setup means the prompt never runs.
    let outcome: TurnOutcome = { kind: 'completed' };
    try {
      if (!this.abortedBy) {
        outcome = await services.turns.submit(launch.prompt);
        await this.waitForSettled(agent, settledSignal, () => settled !== null);
      }
    } finally {
      unsubscribe();
    }

    const finalSettled = settled as SettledEvent | null;
    const report = this.report(agent, outcome, finalSettled);
    if (launch.args.output !== undefined) {
      await writeFile(launch.args.output, report.finalReply === null ? '' : `${report.finalReply}\n`)
        .catch((err: unknown) => {
          this.sink.notice(`cortex exec: could not write ${launch.args.output}: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    await this.save(agent, report.exitCode);
    this.sink.completed(report);
    await this.sink.flush();
    return report.exitCode;
  }

  /**
   * Until the stream reports `settled`. If work goes quiet without one (a
   * prompt that failed before anything was logged opens no span), stop
   * waiting once it has stayed quiet briefly. After an abort the agent gets
   * a bounded time to wind down, and a second signal ends the wait at once.
   */
  private async waitForSettled(agent: CortexAgent, settledSignal: Promise<void>, hasSettled: () => boolean): Promise<void> {
    const quiet = async (): Promise<void> => {
      try {
        for (;;) {
          await agent.waitForWorkSettled();
          await delay(250);
          if (hasSettled() || agent.workSettled) return;
        }
      } catch {
        // A torn-down agent has nothing left to settle.
      }
    };
    await Promise.race([settledSignal, quiet(), this.stopWaiting]);
  }

  /**
   * Record the outcome, and stop the run once the classifier has blocked so
   * much that the agent is fighting the check rather than doing the task:
   * with no one to fall back to, carrying on only spends money.
   */
  private onJudged(outcome: JudgedAction): void {
    this.sink.classified(outcome);
    const limit = this.services.judge.blockLimitReached();
    if (limit === null || this.blockLimit !== null || this.abortedBy !== null) return;
    this.blockLimit = limit;
    this.sink.notice(`cortex exec: ${blockLimitMessage(limit, this.services.judge.blockCount())}, stopping`);
    void this.agent?.abort().catch(() => {});
    void delay(this.options.abortGraceMs ?? 5_000).then(() => this.releaseWait());
  }

  private onSignal(signal: 'SIGINT' | 'SIGTERM'): void {
    if (this.abortedBy) {
      this.releaseWait();
      return;
    }
    this.abortedBy = signal;
    this.sink.notice(`cortex exec: ${signal} received, stopping`);
    void this.agent?.abort().catch(() => {});
    void delay(this.options.abortGraceMs ?? 5_000).then(() => this.releaseWait());
  }

  private report(agent: CortexAgent, outcome: TurnOutcome, settled: SettledEvent | null): ExecCompletedInfo {
    const durationMs = Date.now() - this.startedAt;
    const finalReply = settled?.finalReply?.content ?? null;
    const usage = settled?.usage ?? null;
    const done = (status: ExecStatus, exitCode: number, error?: ExecCompletedInfo['error']): ExecCompletedInfo => ({
      status, exitCode, finalReply, durationMs, usage, ...(error ? { error } : {}),
    });

    if (this.abortedBy) return done('aborted', this.abortedBy === 'SIGINT' ? EXIT.sigint : EXIT.sigterm);
    if (this.blockLimit) {
      return done('blocked', EXIT.classifierBlockLimit, {
        category: 'classifier_block_limit',
        message: blockLimitMessage(this.blockLimit, this.services.judge.blockCount()),
      });
    }

    if (agent.getAggregateBudgetGuard()?.isBreached() || agent.getBudgetGuard().isBreached()) {
      return done('failed', EXIT.failed, {
        category: 'budget',
        message: `Cost limit of $${this.launch.args.maxCostUsd ?? '?'} reached`,
      });
    }
    // A fatal error counts even when the talker later explained it: for an
    // eval, "the provider gave up and the agent said so" is a failure.
    const fatal = settled?.fatalError;
    if (fatal) {
      const category = typeof fatal.data?.['category'] === 'string' ? fatal.data['category'] : 'unknown';
      return done('failed', EXIT.failed, { category, message: fatal.content });
    }
    if (outcome.kind === 'failed') {
      const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      return done('failed', EXIT.failed, { category: 'unknown', message });
    }
    if (outcome.kind === 'no_agent') {
      return done('failed', EXIT.failed, { category: 'unknown', message: 'The agent was not available' });
    }
    return done('completed', EXIT.completed);
  }

  /** The same save path as an interactive shutdown. */
  private async save(agent: CortexAgent, exitCode: number): Promise<void> {
    const { services } = this;
    try {
      await services.checkpoints.flush();
      await services.transcriptWriter.flush();
      await services.checkpoints.saveFinal(agent);
      await services.activity.recordDone({
        code: exitCode,
        signal: this.abortedBy,
        reason: this.abortedBy ? 'signal' : this.blockLimit ? 'classifier_block_limit' : 'exec_complete',
      });
      await services.activity.flush();
    } catch (err) {
      this.sink.notice(`cortex exec: saving the session failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function blockLimitMessage(limit: 'consecutive' | 'total', blocks: number): string {
  return limit === 'consecutive'
    ? `The safety classifier blocked ${DEFAULT_BLOCK_LIMITS.consecutive} actions in a row`
    : `The safety classifier blocked ${blocks} actions in this run`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}
