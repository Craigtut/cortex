/**
 * The session's use of Cortex's action classifier: the record it judges
 * against, the call itself, and the count of what it has blocked.
 *
 * One judge per session. Sub-agents ask through the same permission flow, so
 * they are judged against what the person asked for, not what a parent model
 * told them.
 */

import {
  ActionHistory,
  classifyAction,
  toClassifierAction,
  type ClassifierComplete,
  type ClassifierPolicy,
  type ClassifierVerdict,
} from '@animus-labs/cortex';

/** One classifier outcome, for the activity stream and for `cortex exec` output. */
export interface JudgedAction {
  tool: string;
  /** The tool call judged, as its tool events name it. Absent for a network request, which is not a tool call. */
  toolCallId?: string;
  /** The loop that made the call (a sub-agent's is `main/<task>`). */
  loopPath?: string;
  verdict: ClassifierVerdict['verdict'];
  /** Why it was blocked, or why there was no verdict. */
  detail?: string;
  passes: number;
}

export interface BlockLimits {
  /** Blocks in a row before an unattended run should stop. */
  consecutive: number;
  /** Blocks in one run before an unattended run should stop. */
  total: number;
}

/**
 * The policy one session's classifier is told: the person's configured
 * policy, with the facts of where this session runs added to its
 * environment so the classifier always knows the project and the sandbox.
 */
export function sessionClassifierPolicy(
  configured: ClassifierPolicy | undefined,
  facts: { cwd: string; sandbox: string },
): ClassifierPolicy {
  const where = configured?.environment ?? "A developer's project.";
  return {
    ...configured,
    environment: `${where} Project: ${facts.cwd}. Sandbox: ${facts.sandbox}.`,
  };
}

export const DEFAULT_BLOCK_LIMITS: BlockLimits = { consecutive: 3, total: 20 };

export interface ActionJudgeDeps {
  /** The model call. Null while no agent exists, which gives "no verdict". */
  complete: () => ClassifierComplete | null;
  policy?: () => ClassifierPolicy;
  onJudged?: (outcome: JudgedAction) => void;
  limits?: BlockLimits;
}

export class ActionJudge {
  private readonly history = new ActionHistory();
  private readonly limits: BlockLimits;
  private consecutiveBlocks = 0;
  private totalBlocks = 0;

  constructor(private readonly deps: ActionJudgeDeps) {
    this.limits = deps.limits ?? DEFAULT_BLOCK_LIMITS;
  }

  /** Text the person typed. Nothing else is intent: not hook output, not tool results. */
  recordIntent(text: string): void {
    this.history.recordIntent(text);
  }

  /** A tool call the agent made, after it was decided. */
  recordAction(tool: string, input: unknown): void {
    this.history.recordAction(toClassifierAction(tool, input));
  }

  /** An action that was refused, by a safety check, a person or the classifier. */
  recordRefusal(tool: string, input: unknown, reason: string): void {
    this.history.recordRefusal(toClassifierAction(tool, input), reason);
  }

  /** Ask the classifier about one action. Never throws. */
  async judge(
    tool: string,
    input: unknown,
    findings: readonly string[],
    signal?: AbortSignal,
    call: { toolCallId?: string; loopPath?: string } = {},
  ): Promise<ClassifierVerdict> {
    const complete = this.deps.complete();
    const verdict: ClassifierVerdict = complete === null
      ? { verdict: 'none', cause: 'no model is available to judge the action', passes: 0 }
      : await classifyAction({
          ...this.history.snapshot(),
          action: toClassifierAction(tool, input),
          findings,
          ...(this.deps.policy ? { policy: this.deps.policy() } : {}),
          ...(signal ? { signal } : {}),
        }, complete);

    if (verdict.verdict === 'block') {
      this.consecutiveBlocks += 1;
      this.totalBlocks += 1;
    } else if (verdict.verdict === 'allow') {
      this.consecutiveBlocks = 0;
    }
    this.deps.onJudged?.({
      tool,
      ...(call.toolCallId !== undefined ? { toolCallId: call.toolCallId } : {}),
      ...(call.loopPath !== undefined ? { loopPath: call.loopPath } : {}),
      verdict: verdict.verdict,
      passes: verdict.passes,
      ...(verdict.verdict === 'block' ? { detail: verdict.reason } : {}),
      ...(verdict.verdict === 'none' ? { detail: verdict.cause } : {}),
    });
    return verdict;
  }

  /**
   * Set when the classifier has blocked so much that an unattended run is not
   * getting anywhere: the agent is fighting the check instead of doing the task.
   */
  blockLimitReached(): 'consecutive' | 'total' | null {
    if (this.totalBlocks >= this.limits.total) return 'total';
    if (this.consecutiveBlocks >= this.limits.consecutive) return 'consecutive';
    return null;
  }

  blockCount(): number {
    return this.totalBlocks;
  }

  /** A new conversation: forget what was asked and done. */
  reset(): void {
    this.history.reset();
    this.consecutiveBlocks = 0;
    this.totalBlocks = 0;
  }
}
