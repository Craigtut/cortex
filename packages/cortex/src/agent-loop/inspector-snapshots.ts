/**
 * One loop's attach snapshot: the state a hub needs to make sense of the
 * live records that follow, read from the loop's parts when a hub attaches
 * or asks (never on a timer). Each domain is its own part, so one large
 * domain cannot crowd out the rest; large content travels as blobs.
 *
 * The loop's live records are the inspector bridge's (inspector-bridge.ts);
 * this module owns only what is read at attach.
 */

import type { ContextUsage } from '../context-account.js';
import type { BudgetGuard } from '../budget-guard.js';
import type { CompactionManager } from '../compaction/index.js';
import type { AgentContext } from '../context-manager.js';
import type { SnapshotPart, SnapshotProvider } from '../inspector/probe.js';
import type { BlobFn } from '../inspector/recorder.js';
import type {
  ContextSnapshot,
  QueuesSnapshot,
  RecordDataMap,
  SnapshotDomain,
  SubagentsSnapshot,
  UsageSnapshot,
} from '../inspector/protocol/records.js';
import type { McpClientManager } from '../mcp-client.js';
import type { SkillRegistry } from '../skill-registry.js';
import { replaySections } from '../system-transcript.js';
import type { DeadLetteredBackgroundResult, SessionUsage, SubAgentSnapshot } from '../types.js';

/** How many ended sub-agents the `subagents` snapshot keeps. */
const RECENT_SUBAGENTS = 20;

/** What the loop holds for delivery, as its parts expose it. */
export interface LoopQueuePorts {
  parked(): ReadonlyArray<{ id: string; content: string; timestamp: number; deliveryAttempts?: number; causeTag?: unknown }>;
  silent(): readonly string[];
  /** pi's next queued messages, or null when the agent cannot say. */
  piNext(): readonly unknown[] | null;
  background(): ReadonlyArray<{ kind: 'subagent' | 'bash'; taskId: string; deliveryAttempts?: number }>;
  deadLetters(): readonly DeadLetteredBackgroundResult[];
}

export interface LoopSnapshotPorts {
  loopPath(): string;
  compaction(): CompactionManager;
  contextWindow(): number;
  contextUsage(): ContextUsage;
  slots(): ReadonlyArray<{ name: string; content: string }>;
  ephemeral(): string | null;
  /** The live context as pi would hand it to transformContext. */
  liveContext(): AgentContext;
  budget: Pick<BudgetGuard, 'getTurnCount' | 'getTotalCost' | 'getMaxTurns' | 'getMaxCost' | 'isBreached'>;
  mcp(): Pick<McpClientManager, 'getConnectionStates' | 'getServerToolNames'>;
  skills: Pick<SkillRegistry, 'getAll'>;
  usage(): SessionUsage;
  subAgents(): readonly SubAgentSnapshot[];
  recentSubAgents: RecentSubAgents;
  queues: LoopQueuePorts;
  memoryState(blob: BlobFn): RecordDataMap['memory.state'];
}

type RecentEntry = SubagentsSnapshot['recent'][number];

/**
 * Sub-agents that ended, most recent last, capped. Fed by the spawner's
 * lists whether or not a hub is attached, so an attach sees what ran before
 * it; spawns are remembered only until they end.
 */
export class RecentSubAgents {
  private readonly backgrounds = new Map<string, boolean>();
  private readonly ended: RecentEntry[] = [];

  spawned(taskId: string, background: boolean): void {
    this.backgrounds.set(taskId, background);
  }

  end(taskId: string, loopPath: string, status: string, error?: string): void {
    const background = this.backgrounds.get(taskId);
    this.backgrounds.delete(taskId);
    this.ended.push({
      taskId,
      loopPath,
      ...(background !== undefined ? { background } : {}),
      status,
      endedAt: Date.now(),
      ...(error !== undefined ? { error } : {}),
    });
    if (this.ended.length > RECENT_SUBAGENTS) this.ended.splice(0, this.ended.length - RECENT_SUBAGENTS);
  }

  list(): RecentEntry[] {
    return [...this.ended];
  }
}

/** The loop's snapshot parts, for the domains asked (all when none named). */
export function loopSnapshotProvider(ports: LoopSnapshotPorts): SnapshotProvider {
  return (domains) => {
    const parts: SnapshotPart[] = [];
    const add = (domain: SnapshotDomain, build: SnapshotPart['build']): void => {
      if (!domains || domains.includes(domain)) parts.push({ domain, build });
    };
    add('skills', () => skillsSnapshot(ports));
    add('mcp', () => mcpSnapshot(ports));
    add('budget', () => budgetSnapshot(ports));
    add('usage', () => usageSnapshot(ports.usage()));
    add('memory', ports.memoryState);
    add('context', (blob) => contextSnapshot(ports, blob));
    add('subagents', (blob) => subagentsSnapshot(ports, blob));
    add('queues', (blob) => queuesSnapshot(ports.queues, blob));
    return parts;
  };
}

function skillsSnapshot(ports: LoopSnapshotPorts): unknown {
  return {
    available: ports.skills.getAll().map((skill) => ({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      modelInvocable: skill.modelInvocable,
    })),
  };
}

function mcpSnapshot(ports: LoopSnapshotPorts): unknown {
  const mcp = ports.mcp();
  return {
    servers: mcp.getConnectionStates().map((state) => ({
      serverName: state.serverName,
      connected: state.connected,
      reconnectAttempts: state.reconnectAttempts,
      tools: mcp.getServerToolNames(state.serverName),
    })),
  };
}

function budgetSnapshot(ports: LoopSnapshotPorts): unknown {
  return {
    turns: ports.budget.getTurnCount(),
    costUsd: ports.budget.getTotalCost(),
    maxTurns: ports.budget.getMaxTurns(),
    maxCostUsd: ports.budget.getMaxCost(),
    breached: ports.budget.isBreached(),
  };
}

function contextSnapshot(ports: LoopSnapshotPorts, blob: BlobFn): ContextSnapshot {
  const ephemeral = ports.ephemeral();
  const live = ports.liveContext();
  return {
    slots: ports.slots().map((slot) => ({ name: slot.name, content: blob({ text: slot.content }) })),
    ...(ephemeral ? { ephemeral: blob({ text: ephemeral }) } : {}),
    contextWindow: ports.contextWindow(),
    currentContextTokens: ports.contextUsage().tokens,
    messages: live.messages.map(blob),
    systemSections: [...replaySections(live.messages)].map(([name, content]) => ({ name, content: blob({ text: content }) })),
    toolNames: live.tools.map(toolName).filter((name): name is string => name !== null),
    ...(live.thinkingLevel ? { thinkingLevel: live.thinkingLevel } : {}),
  };
}

function subagentsSnapshot(ports: LoopSnapshotPorts, blob: BlobFn): SubagentsSnapshot {
  const loopPath = ports.loopPath();
  return {
    active: ports.subAgents().map((agent) => ({
      taskId: agent.taskId,
      loopPath: `${loopPath}/${agent.taskId}`,
      background: agent.background,
      status: agent.status,
      spawnedAt: agent.spawnedAt,
      instructions: blob({ text: agent.instructions }),
      toolCount: agent.toolCount,
      lastToolName: agent.lastToolName,
      turnsUsed: agent.turnsUsed,
      costUsd: agent.liveCostUsd,
    })),
    recent: ports.recentSubAgents.list(),
  };
}

function queuesSnapshot(queues: LoopQueuePorts, blob: BlobFn): QueuesSnapshot {
  const piNext = queues.piNext();
  return {
    parked: queues.parked().map((item) => ({
      deliveryId: item.id,
      content: blob({ text: item.content }),
      queuedAt: item.timestamp,
      ...(item.deliveryAttempts !== undefined ? { deliveryAttempts: item.deliveryAttempts } : {}),
      ...(item.causeTag !== undefined ? { causeTag: tagText(item.causeTag) } : {}),
    })),
    silent: queues.silent().map((content) => blob({ text: content })),
    piNext: piNext ? piNext.map(blob) : null,
    background: queues.background().map((item) => ({
      kind: item.kind,
      taskId: item.taskId,
      ...(item.deliveryAttempts !== undefined ? { deliveryAttempts: item.deliveryAttempts } : {}),
    })),
    deadLetters: queues.deadLetters().map((entry) => ({
      kind: entry.kind,
      taskId: entry.taskId,
      attempts: entry.attempts,
      lastError: entry.lastError,
      deadLetteredAt: entry.deadLetteredAt,
      message: blob({ text: entry.message }),
    })),
  };
}

function toolName(tool: unknown): string | null {
  const name = (tool as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : null;
}

/** A cause tag as text: strings as they are, anything else as JSON. */
export function tagText(tag: unknown): string {
  if (typeof tag === 'string') return tag;
  try {
    return JSON.stringify(tag) ?? String(tag);
  } catch {
    return String(tag);
  }
}

/** Cortex's session usage in the protocol's shape. */
export function usageSnapshot(usage: SessionUsage): UsageSnapshot {
  return {
    totalCostUsd: usage.totalCost,
    ...(usage.providerReportedCost !== undefined ? { providerReportedCostUsd: usage.providerReportedCost } : {}),
    turns: usage.totalTurns,
    tokens: { ...usage.tokens },
    byCategory: Object.fromEntries(Object.entries(usage.utility ?? {}).map(([category, bucket]) => [category, { calls: bucket.calls, costUsd: bucket.cost }])),
  };
}
