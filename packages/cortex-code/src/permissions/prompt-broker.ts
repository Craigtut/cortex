/**
 * The session's answer to every "may the agent do this?" question: tool
 * permissions (rules, then an inline TUI prompt) and network egress (grants,
 * then the unified network prompt).
 *
 * Both kinds of prompt share one lock, so a tool ask and a network ask never
 * overlap on screen, and both are recorded in the activity stream so a
 * companion app can answer out-of-band through the session's decision files.
 */

import { homedir } from 'node:os';
import type {
  CortexToolPermissionResult,
  NetworkAccessDecision,
  NetworkAccessRequest,
  SandboxPolicy,
  SandboxStatus,
  ToolPermissionRequestContext,
} from '@animus-labs/cortex';
import {
  watchDecisionFile,
  type FileSessionActivityReporter,
  type PermissionResolution,
} from '../activity/session-activity.js';
import type { App } from '../tui/app.js';
import { PermissionRuleManager } from './rules.js';
import { PromptLock } from './prompt-lock.js';
import { preflightPermission, type PreflightDeps } from './preflight.js';
import type { ActionJudge } from './action-judge.js';
import { ReadGrants } from './read-grants.js';
import type { PermissionMode } from './mode.js';
import { sandboxFullyEnforcing } from './starting-mode.js';
import { isPathWithinRealCwd } from './path-containment.js';
import {
  NetworkAccessController,
  NetworkGrantStore,
  type NetworkPromptChoice,
} from './network.js';

/** The name a network request goes to the classifier under. It is not a tool the agent can call. */
export const NETWORK_ACCESS_ACTION = 'NetworkAccess';

/** What the model is told when the classifier blocks a call. */
export function classifierBlockReason(reason: string): string {
  return `The safety classifier blocked this action: ${reason}. `
    + 'Do not try to get the same effect another way. If the user asked for this, tell them it was blocked and why; '
    + 'otherwise continue with the task without it.';
}

/** What the model is told when a call needs approval and no one can give it. */
export const UNATTENDED_BLOCK_REASON =
  'This call needs approval and no one is available to approve it, so it was not run. ' +
  'Continue without it, or use an approach that does not need approval.';

export interface PermissionBrokerDeps {
  cwd: string;
  /** The workspace settings file persisted network grants live in. */
  settingsPath: string;
  activity: Pick<
    FileSessionActivityReporter,
    'recordPermissionRequested' | 'recordPermissionResolved' | 'decisionPath' | 'recordError'
  >;
  /** The sandbox state that widens or narrows what auto-approves. */
  sandbox: { getStatus(): SandboxStatus | undefined; getPolicy(): SandboxPolicy | undefined };
  getApp: () => Pick<App, 'showPermissionPrompt' | 'showNetworkPrompt'> | null;
  getMode: () => PermissionMode;
  /** Defaults to the current user's home directory. */
  home?: string;
  /** The action classifier and the record it judges against. */
  judge: Pick<ActionJudge, 'judge' | 'recordAction' | 'recordRefusal' | 'blockLimitReached'>;
  /** The on-screen prompt lock, when shared with other asks (MCP elicitation). */
  promptLock?: PromptLock;
}

export class PermissionBroker {
  private readonly rules: PermissionRuleManager;
  private readonly networkGrants: NetworkGrantStore;
  private readonly networkAccess: NetworkAccessController;
  /** One prompt on screen at a time, tool and network asks alike. */
  private readonly promptLock: PromptLock;
  private readonly cwd: string;
  private readonly sandbox: PermissionBrokerDeps['sandbox'];
  private readonly getApp: PermissionBrokerDeps['getApp'];
  private readonly getMode: () => PermissionMode;
  private readonly judge: PermissionBrokerDeps['judge'];
  private readonly readGrants: ReadGrants;

  constructor(private readonly deps: PermissionBrokerDeps) {
    this.cwd = deps.cwd;
    this.sandbox = deps.sandbox;
    this.getApp = deps.getApp;
    this.getMode = deps.getMode;
    this.judge = deps.judge;
    this.readGrants = new ReadGrants(deps.home ?? homedir());
    this.promptLock = deps.promptLock ?? new PromptLock();
    this.rules = new PermissionRuleManager(deps.cwd);
    this.networkGrants = new NetworkGrantStore(deps.settingsPath);
    this.networkAccess = new NetworkAccessController({
      getPolicy: () => this.sandbox.getPolicy()?.network,
      prompt: (req) => this.promptNetworkAccess(req),
      store: this.networkGrants,
    });
  }

  /** Load persisted permission rules and network domain grants. */
  async load(): Promise<void> {
    await this.rules.loadPersistedRules();
    await this.networkGrants.load();
  }

  /** Domain grants for transparency surfaces (/sandbox status). */
  getNetworkGrantInfo(): { persisted: readonly string[]; session: readonly string[] } {
    return {
      persisted: this.networkGrants.getDomains(),
      session: this.networkAccess.getSessionGrants(),
    };
  }

  /** Forget what was granted for the conversation that just ended: the folders reads were allowed from. */
  resetSessionGrants(): void {
    this.readGrants.reset();
  }

  /**
   * Decide one tool call, and keep the record the classifier judges against:
   * every call the agent made, and every one that was refused and why.
   */
  async resolvePermission(
    toolName: string,
    toolArgs: unknown,
    context?: ToolPermissionRequestContext,
  ): Promise<boolean | CortexToolPermissionResult> {
    const result = await this.decide(toolName, toolArgs, context);
    this.judge.recordAction(toolName, toolArgs);
    if (result === false) this.judge.recordRefusal(toolName, toolArgs, 'refused');
    else if (result !== true && result.decision === 'block') {
      this.judge.recordRefusal(toolName, toolArgs, result.reason ?? 'refused by the person');
    }
    return result;
  }

  /**
   * Permission resolution: the deterministic flow, then the classifier where
   * the flow asks for a judgment, then a serialized inline TUI prompt.
   *
   * Concurrent permission requests (from parallel tool execution) are
   * serialized so only one prompt is active at a time. After waiting,
   * rules are re-checked because a previous prompt may have created a
   * rule that now covers this request.
   */
  private async decide(
    toolName: string,
    toolArgs: unknown,
    context?: ToolPermissionRequestContext,
  ): Promise<boolean | CortexToolPermissionResult> {
    const abortSignal = context?.signal;
    const sandboxStatus = this.sandbox.getStatus();
    const sandboxPolicy = this.sandbox.getPolicy();
    const preflightDeps: PreflightDeps = {
      mode: this.getMode(),
      cwd: this.cwd,
      ...(this.deps.home ? { home: this.deps.home } : {}),
      readGrants: this.readGrants,
      matchRule: (t, a, options) => this.rules.matchRule(t, a, options),
      isReadOnlyInProject: (t, a) => this.isReadOnlyInProject(t, a),
      // Sandboxed shell commands past the catastrophic floor and any deny rule
      // auto-run inside the OS boundary instead of prompting. Gate on BOTH axes:
      // a filesystem-only backend (fs enforced but network none) must keep
      // prompting rather than auto-run with open egress.
      sandboxBashEnforced: sandboxFullyEnforcing(sandboxStatus),
      // Broad read auto-approve for Read/Grep/Glob, matching the sandboxed
      // shell's view: reads are broad by policy design, denyRead is the only
      // read-side restriction. Requires FULL filesystem enforcement, not
      // partial: a partial backend may not deny secret-file reads to
      // subprocesses, and Grep's denyRead guarantee is the kernel containing
      // ripgrep. Network enforcement is irrelevant to reads, so this is
      // deliberately looser than sandboxBashEnforced's both-axes gate.
      sandboxReadsBroad:
        sandboxStatus?.filesystem === 'enforced' &&
        sandboxPolicy !== undefined,
      // With an active sandbox policy, WebFetch is gated per host by the same
      // network decision as shell egress; that gate replaces the per-call tool
      // prompt. Purely policy-level, so it applies even where OS enforcement
      // is degraded (the gate runs in-process).
      webFetchNetworkGated: sandboxPolicy !== undefined,
      // Project the policy's filesystem deny sets onto the in-process file
      // tools (Write/Edit/UndoEdit/Read/Glob), which bypass the OS boundary the
      // shell is contained by. writableRoots is the positive floor: the shell
      // may write only inside it, so an in-process write escaping it must not
      // auto-approve either. Absent when the sandbox is off.
      ...(sandboxPolicy
        ? {
            sandboxDenyWrite: sandboxPolicy.filesystem.denyWrite,
            sandboxDenyRead: sandboxPolicy.filesystem.denyRead,
            sandboxWritableRoots: sandboxPolicy.filesystem.writableRoots,
          }
        : {}),
    };

    // Fast path: the deterministic decision (the ordered rungs in
    // preflight.ts) before acquiring the prompt lock.
    const pre = await preflightPermission(toolName, toolArgs, preflightDeps);
    if (pre.decision === 'allow') return true;
    if (pre.decision === 'block') {
      return pre.reason ? { decision: 'block', reason: pre.reason } : { decision: 'block' };
    }

    // The flow wants a judgment: ask the classifier. Its allow runs the call
    // and its block stops it, unless a person is to have the last word on a
    // block. No verdict (the model failed) is never an allow: a person decides.
    // A classifier that keeps blocking is either right about an agent gone
    // wrong or wrong about the task; either way a person who is present
    // should see it, so past the block limit its blocks are put to them.
    // (With nobody present the run is stopped instead; the caller does that.)
    let ask: { notes?: string[]; onceOnly?: boolean } = pre.decision === 'prompt'
      ? { ...(pre.notes ? { notes: pre.notes } : {}), ...(pre.onceOnly ? { onceOnly: true } : {}) }
      : {};
    let unattendedReason = UNATTENDED_BLOCK_REASON;
    if (pre.decision === 'judge') {
      const verdict = await this.judge.judge(toolName, toolArgs, pre.notes ?? [], abortSignal, {
        ...(context?.toolCallId !== undefined ? { toolCallId: context.toolCallId } : {}),
        ...(context?.loopPath !== undefined ? { loopPath: context.loopPath } : {}),
      });
      if (verdict.verdict === 'allow') {
        if (pre.readTarget) this.readGrants.grantFolderOf(pre.readTarget);
        return true;
      }
      const escalated = this.getApp() !== null && this.judge.blockLimitReached() !== null;
      if (verdict.verdict === 'block' && pre.ifBlocked === 'block' && !escalated) {
        return { decision: 'block', reason: classifierBlockReason(verdict.reason) };
      }
      if (verdict.verdict === 'block') unattendedReason = classifierBlockReason(verdict.reason);
      ask = {
        notes: [
          ...(pre.notes ?? []),
          verdict.verdict === 'block'
            ? `The safety classifier would block this: ${verdict.reason}.`
            : `The safety classifier could not judge this (${verdict.cause}).`,
        ],
        onceOnly: true,
      };
    }

    // No one to ask (`cortex exec`, or before the TUI exists): block, and
    // say why in words the model can act on, so it works around the call
    // instead of retrying it.
    const app = this.getApp();
    if (!app) return { decision: 'block', reason: unattendedReason };

    // Serialize: take the lock in arrival order, tool and network asks alike.
    const releaseLock = await this.promptLock.acquire();
    try {
      // The asking run may have been aborted while this ask waited behind
      // another prompt (or before it arrived). Cortex has already stopped
      // waiting for this resolver, so never show a prompt for dead work.
      if (abortSignal?.aborted) {
        return { decision: 'block', reason: 'Run aborted before the permission prompt was shown' };
      }

      // Re-check: a previous prompt may have added an "always allow"/deny rule.
      const preAfterWait = await preflightPermission(toolName, toolArgs, preflightDeps);
      if (preAfterWait.decision === 'allow') return true;
      if (preAfterWait.decision === 'block') {
        return preAfterWait.reason
          ? { decision: 'block', reason: preAfterWait.reason }
          : { decision: 'block' };
      }
      // The classifier is not asked again: it has spoken, and what it said is
      // in the prompt.
      return await this.promptTool(app, toolName, toolArgs, context, ask);
    } finally {
      releaseLock();
    }
  }

  /** Show the tool prompt; the caller holds the prompt lock. */
  private async promptTool(
    app: Pick<App, 'showPermissionPrompt'>,
    toolName: string,
    toolArgs: unknown,
    context: ToolPermissionRequestContext | undefined,
    reasons: { notes?: string[]; onceOnly?: boolean } = {},
  ): Promise<boolean | CortexToolPermissionResult> {
    const abortSignal = context?.signal;
    const permission = this.deps.activity.recordPermissionRequested(
      toolName,
      toolArgs,
      context?.askId !== undefined ? { askId: context.askId } : undefined,
    );
    await permission.written;
    let permissionResolution: PermissionResolution = 'denied';

    // Allow answering out-of-band (e.g. a companion app writing a decision to
    // the session's control directory) as well as from the inline TUI prompt:
    // watch for an external decision and let whichever lands first win. Aborting
    // the controller stops the watcher once the prompt resolves, however it
    // resolved.
    const externalController = new AbortController();
    const fileDecision = watchDecisionFile(
      this.deps.activity.decisionPath(permission.id),
      externalController.signal,
    );

    // Dismiss the prompt when the asking run is aborted. Cortex races the
    // resolver against the run's abort signal and proceeds with a block, so
    // an unanswered prompt would sit on screen for dead work while holding
    // the prompt lock, serializing the next live ask behind it. The
    // abort settles the prompt through the same external-decision channel a
    // companion app uses, which removes it from the TUI and releases the lock.
    let abortDismissed = false;
    let onAbort: (() => void) | undefined;
    let externalDecision = fileDecision;
    if (abortSignal) {
      // The aborted pre-check above ran BEFORE recordPermissionRequested and
      // the awaited state write, and addEventListener never fires for a
      // signal that is already aborted. An abort landing inside that window
      // must settle the decision here, or the prompt sits on screen for
      // dead work holding the prompt lock forever, serializing every
      // later ask behind it.
      let abortDecision: Promise<'deny'>;
      if (abortSignal.aborted) {
        abortDismissed = true;
        abortDecision = Promise.resolve('deny');
      } else {
        abortDecision = new Promise<'deny'>((resolve) => {
          onAbort = () => {
            abortDismissed = true;
            resolve('deny');
          };
          abortSignal.addEventListener('abort', onAbort, { once: true });
        });
      }
      externalDecision = Promise.race([fileDecision, abortDecision]);
    }

    try {
      const result = await app.showPermissionPrompt(toolName, toolArgs, externalDecision, reasons);
      if (abortDismissed) {
        permissionResolution = 'cancelled';
        return {
          decision: 'block',
          reason: 'Run aborted before the permission prompt was answered',
        };
      }
      permissionResolution = result.decision === 'allow' ? 'allowed' : 'denied';

      if (result.scope === 'project-edits') {
        // Project-wide edit/write permission: add rules for both tools
        const cwdPattern = `${this.cwd}/*`;
        await this.rules.addRule('project', 'allow', 'Edit', cwdPattern);
        await this.rules.addRule('project', 'allow', 'Write', cwdPattern);
      } else if (result.pattern && result.scope) {
        await this.rules.addRule(result.scope, result.decision, toolName, result.pattern);
      }

      return result.decision === 'allow' ? true : { decision: 'block' };
    } catch (error) {
      permissionResolution = 'error';
      void this.deps.activity.recordError(error instanceof Error ? error : String(error));
      throw error;
    } finally {
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      externalController.abort();
      await this.deps.activity.recordPermissionResolved(permission.id, toolName, permissionResolution);
    }
  }

  /**
   * The single network egress decision, shared by sandboxed shell commands
   * (the provider's ask-callback) and WebFetch (Cortex's resolveNetworkAccess
   * seam). Auto-allows the seeded registry allowlist and prior grants;
   * otherwise a host not yet allowed goes to whoever the mode says decides:
   * a person (once/session/always scope), the classifier in auto, nobody in bypass.
   */
  resolveNetworkAccess(req: NetworkAccessRequest): Promise<NetworkAccessDecision> {
    return this.networkAccess.resolve(req);
  }

  /**
   * Show the unified network prompt, serialized with tool permission prompts
   * through the same lock so shell and WebFetch asks never overlap. Recorded
   * in the activity stream so a companion app can answer out-of-band.
   */
  private async promptNetworkAccess(req: NetworkAccessRequest): Promise<NetworkPromptChoice> {
    // Bypass never prompts for a host. Allow this request only (no lasting
    // grant); deniedDomains and the restricted rung are enforced before we get here.
    const mode = this.getMode();
    if (mode === 'bypass') return 'once';
    if (mode === 'auto') {
      const judged = await this.judgeNetworkAccess(req);
      if (judged !== null) return judged;
    }
    const app = this.getApp();
    if (!app) return 'deny';

    // Serialize: take the lock in arrival order, tool and network asks alike.
    const releaseLock = await this.promptLock.acquire();
    try {
      return await this.showNetworkPrompt(app, req);
    } finally {
      releaseLock();
    }
  }

  /**
   * Auto mode: the classifier decides a host that is not yet allowed. Null
   * when it gave no verdict, which is never an allow: a person decides.
   *
   * How long its allow lasts depends on what it could see. A fetch carries
   * the whole URL, so each one is judged on its own. A shell connection
   * carries only the host, the command behind it was judged before it ran,
   * and one command opens many connections, so the host is allowed for the
   * rest of the session. Nothing the classifier allows is saved to disk.
   */
  private async judgeNetworkAccess(req: NetworkAccessRequest): Promise<NetworkPromptChoice | null> {
    const action = {
      host: req.host,
      via: req.via,
      ...(req.port !== undefined ? { port: req.port } : {}),
      ...(req.url ? { url: req.url } : {}),
    };
    const finding = req.via === 'webfetch'
      ? 'The agent is fetching this URL. Its host is not on the list of allowed hosts.'
      : 'A shell command the agent ran is connecting to this host. It is not on the list of allowed hosts.';
    const verdict = await this.judge.judge(NETWORK_ACCESS_ACTION, action, [finding]);
    this.judge.recordAction(NETWORK_ACCESS_ACTION, action);
    if (verdict.verdict === 'allow') return req.via === 'webfetch' ? 'once' : 'session';
    if (verdict.verdict === 'none') return null;
    this.judge.recordRefusal(NETWORK_ACCESS_ACTION, action, verdict.reason);
    return 'deny';
  }

  /** Show the network prompt; the caller holds the prompt lock. */
  private async showNetworkPrompt(
    app: Pick<App, 'showNetworkPrompt'>,
    req: NetworkAccessRequest,
  ): Promise<NetworkPromptChoice> {
    const permission = this.deps.activity.recordPermissionRequested('NetworkAccess', {
      host: req.host,
      via: req.via,
      ...(req.url ? { url: req.url } : {}),
    });
    await permission.written;
    let permissionResolution: PermissionResolution = 'denied';

    const externalController = new AbortController();
    const externalDecision = watchDecisionFile(
      this.deps.activity.decisionPath(permission.id),
      externalController.signal,
    );

    try {
      const choice = await app.showNetworkPrompt(req, externalDecision);
      permissionResolution = choice === 'deny' ? 'denied' : 'allowed';
      return choice;
    } catch (error) {
      permissionResolution = 'error';
      void this.deps.activity.recordError(error instanceof Error ? error : String(error));
      throw error;
    } finally {
      externalController.abort();
      await this.deps.activity.recordPermissionResolved(permission.id, 'NetworkAccess', permissionResolution);
    }
  }

  /** Check if a tool call is a read-only operation within the project directory. */
  private async isReadOnlyInProject(toolName: string, toolArgs: unknown): Promise<boolean> {
    const args = toolArgs as Record<string, unknown>;
    switch (toolName) {
      case 'Read': {
        // Mirror getMatchValue/matchRule's `file_path ?? path` so the read-only
        // auto-approve and the rule layer can never disagree on the target.
        const filePath = String(args['file_path'] ?? args['path'] ?? '');
        return this.isWithinCwd(filePath);
      }
      case 'Glob':
      case 'Grep': {
        const searchPath = String(args['path'] ?? this.cwd);
        return this.isWithinCwd(searchPath);
      }
      default:
        return false;
    }
  }

  /** Check if a path resolves within the current working directory. */
  private async isWithinCwd(targetPath: string): Promise<boolean> {
    return isPathWithinRealCwd(targetPath, this.cwd);
  }
}
