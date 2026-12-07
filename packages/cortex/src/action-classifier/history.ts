/**
 * The record an action classifier judges against: what a person asked for,
 * what the agent has done recently, and what has already been refused.
 *
 * The consumer feeds it, because only the consumer knows which text a person
 * wrote. Tool results, hook output and messages one model sends another are
 * never intent, even when they arrive in the user role.
 */

export interface ClassifierAction {
  /** Tool name, as the agent called it. */
  tool: string;
  /** The tool's arguments. Written by the agent: always treated as data. */
  input: unknown;
}

export interface ActionHistoryLimits {
  /** Most recent human messages kept, besides the first. Default 4. */
  recentIntent?: number;
  /** Most recent tool calls kept. Default 20. */
  recentActions?: number;
  /** Most recent refusals kept. Default 10. */
  refusals?: number;
}

export interface ActionHistorySnapshot {
  /** The first human message, then the most recent ones, oldest first. */
  intent: string[];
  recentActions: ClassifierAction[];
  priorRefusals: Array<{ action: ClassifierAction; reason: string }>;
}

export class ActionHistory {
  private first: string | null = null;
  private recent: string[] = [];
  private actions: ClassifierAction[] = [];
  private refusals: Array<{ action: ClassifierAction; reason: string }> = [];
  private readonly limits: Required<ActionHistoryLimits>;

  constructor(limits: ActionHistoryLimits = {}) {
    this.limits = {
      recentIntent: limits.recentIntent ?? 4,
      recentActions: limits.recentActions ?? 20,
      refusals: limits.refusals ?? 10,
    };
  }

  /** Record text a person wrote. The first message is kept for the whole session. */
  recordIntent(text: string): void {
    if (text.trim() === '') return;
    if (this.first === null) {
      this.first = text;
      return;
    }
    this.recent = [...this.recent, text].slice(-this.limits.recentIntent);
  }

  /** Record a tool call the agent made, whether or not it was allowed. */
  recordAction(action: ClassifierAction): void {
    this.actions = [...this.actions, action].slice(-this.limits.recentActions);
  }

  /** Record that an action was refused, by a safety check, a person or the classifier. */
  recordRefusal(action: ClassifierAction, reason: string): void {
    this.refusals = [...this.refusals, { action, reason }].slice(-this.limits.refusals);
  }

  snapshot(): ActionHistorySnapshot {
    return {
      intent: [...(this.first === null ? [] : [this.first]), ...this.recent],
      recentActions: [...this.actions],
      priorRefusals: [...this.refusals],
    };
  }

  /** Forget everything: a new session. */
  reset(): void {
    this.first = null;
    this.recent = [];
    this.actions = [];
    this.refusals = [];
  }
}

/**
 * A tool call as the classifier should see it. For Bash only the command is
 * kept: its description is the agent's own account of the command, and the
 * classifier must judge what runs, not what the agent says about it.
 */
export function toClassifierAction(tool: string, input: unknown): ClassifierAction {
  if (tool === 'Bash' && typeof input === 'object' && input !== null) {
    return { tool, input: { command: String((input as Record<string, unknown>)['command'] ?? '') } };
  }
  return { tool, input };
}
