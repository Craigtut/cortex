/**
 * The loop's tool set: registered tools (built-ins, consumer tools, and
 * Cortex's own orchestration tools) plus MCP tools, adapted to pi's
 * execute signature with result persistence applied at the execution
 * boundary, and partitioned into loaded and deferred sets when deferred
 * loading is on (ToolSearch loads the deferred ones on demand).
 */

import { parametersForPi } from '../tool-schema.js';
import type { ContextManager } from '../context-manager.js';
import { processToolResult, type ResultPersistenceInfo } from '../tool-result-persistence.js';
import { assertValidCortexTool } from '../tool-contract.js';
import type { CortexTool } from '../tool-contract.js';
import { toolCallSubject } from '../tools/tool-call-subject.js';
import { TOOL_NAMES } from '../tools/tool-names.js';
import { cloneRuntimeAwareTool, CortexToolRuntime } from '../tools/runtime.js';
import { SUB_AGENT_TOOL_NAME } from '../tools/sub-agent.js';
import { DeferredToolRegistry } from '../tools/tool-search/registry.js';
import { LOAD_SKILL_TOOL_NAME } from '../skill-tool.js';
import type {
  AgentLoopConfig,
  CortexLogger,
  PersistResultFn,
  ToolCategory,
  ToolExecuteContext,
} from '../types.js';
import type { RegisteredTool } from './pi-agent.js';

export interface ToolRegistryPorts {
  mcpTools(): CortexTool[];
  /** Hand pi the adapted tool list. */
  writeAgentTools(tools: unknown[]): void;
  /** The tool set changed (the system prompt names the tools it has). */
  onToolsChanged(): void;
  /** The loop's refreshTools(), so a spy on it sees every re-sync. */
  refreshTools(): void;
  slots: Pick<ContextManager, 'getSlot' | 'setSlot'>;
  /** Whether the provider's prompt cache is cold (expired, unused, or never written). */
  cacheCold(): boolean;
  /** Whether a run is in flight. */
  isPrompting(): boolean;
  logger: CortexLogger;
  loopPath: string;
  /** Told when an oversized result was persisted or bookended (observability). */
  onResultPersistence?(info: ResultPersistenceInfo): void;
}

/** The microcompaction settings persistence is shared with. */
interface MicrocompactionSettings {
  persistResult?: PersistResultFn;
  toolCategories?: Record<string, ToolCategory>;
}

export class ToolRegistry {
  readonly runtime: CortexToolRuntime;
  readonly deferredRegistry = new DeferredToolRegistry();
  readonly deferredEnabled: boolean;
  private readonly deferMcp: boolean;
  private readonly deferredAlwaysLoad: ReadonlySet<string>;
  private readonly tools: RegisteredTool[] = [];
  private currentPiTools: unknown[] = [];

  // `persistResult` stamps this loop's path into metadata; the raw consumer
  // callback is what child loops inherit, so they stamp their own.
  private persistResult?: PersistResultFn;
  private persistResultRaw?: PersistResultFn;
  private toolCategories?: Record<string, ToolCategory>;
  private thresholds?: Record<string, number>;

  constructor(
    config: AgentLoopConfig,
    private readonly ports: ToolRegistryPorts,
  ) {
    this.runtime = new CortexToolRuntime(config.workingDirectory);
    this.deferredEnabled = config.deferredTools?.enabled ?? false;
    this.deferMcp = config.deferredTools?.deferMcp ?? true;
    this.deferredAlwaysLoad = new Set(config.deferredTools?.alwaysLoad ?? []);
  }

  /**
   * Adopt the loop's result-persistence settings. Top-level
   * config.persistResult wins over the compaction config's, and the stamped
   * callback is written back so compaction's reactive paths share it.
   */
  bindPersistence(config: AgentLoopConfig, microcompaction: MicrocompactionSettings): void {
    if (config.persistResult && microcompaction.persistResult
      && microcompaction.persistResult !== config.persistResult) {
      this.ports.logger.debug('top-level persistResult overrides compaction.microcompaction.persistResult');
    }
    const consumerPersistResult = config.persistResult ?? microcompaction.persistResult;
    if (consumerPersistResult) {
      this.persistResultRaw = consumerPersistResult;
      this.persistResult = (content, metadata) =>
        consumerPersistResult(content, { ...metadata, loopPath: this.ports.loopPath });
      microcompaction.persistResult = this.persistResult;
    }
    if (microcompaction.toolCategories) {
      this.toolCategories = microcompaction.toolCategories;
    }
    if (config.toolResultThresholds) {
      this.thresholds = config.toolResultThresholds;
    }
  }

  /** The consumer's unwrapped persistence callback, for child loops. */
  get rawPersistResult(): PersistResultFn | undefined {
    return this.persistResultRaw;
  }

  get resultThresholds(): Record<string, number> | undefined {
    return this.thresholds;
  }

  /** The registered tools (live; MCP tools excluded). */
  get registered(): RegisteredTool[] {
    return this.tools;
  }

  has(name: string): boolean {
    return this.tools.some((tool) => tool.name === name);
  }

  /** Normalize and register tools without re-syncing pi (construction). */
  register(tools: RegisteredTool[]): void {
    this.tools.push(...this.normalize(tools));
  }

  /** Register a tool this loop built for itself, as is (no re-sync). */
  registerInternal(tool: RegisteredTool): void {
    this.tools.push(tool);
  }

  /** Clone runtime-aware tools so this loop owns their state, and validate the contract. */
  normalize(tools: RegisteredTool[]): RegisteredTool[] {
    return tools.map((tool) => {
      const runtimeOwnedTool = cloneRuntimeAwareTool(tool, this.runtime) ?? tool;
      return assertValidCortexTool(runtimeOwnedTool);
    });
  }

  private applyPersistence(
    toolName: string,
    toolCallId: string,
    result: unknown,
  ): Promise<unknown> {
    return processToolResult(result, {
      toolName,
      toolCallId,
      persistResult: this.persistResult,
      toolCategories: this.toolCategories,
      thresholds: this.thresholds,
      ...(this.ports.onResultPersistence ? { onPersistence: (info: ResultPersistenceInfo) => this.ports.onResultPersistence!(info) } : {}),
    });
  }

  /**
   * Pi snapshots the tool list when prompt() starts. Any tool change during a
   * run (ToolSearch loading a deferred tool, an MCP server adding tools, a
   * consumer addTool) is copied into the run's live context so the next
   * request in the same run declares and can execute it.
   */
  syncActiveLoopTools(ctx: unknown): void {
    if (!ctx || typeof ctx !== 'object') return;
    const context = (ctx as { context?: { tools?: unknown[] } }).context;
    if (!context || !Array.isArray(context.tools)) return;
    context.tools = [...this.currentPiTools];
  }

  /**
   * Adapt registered plus MCP tools to pi's execute signature and hand them
   * to pi. With deferred tools on, only the loaded set goes to the API; the
   * deferred set is announced by name in the `_available_tools` slot.
   */
  refresh(): void {
    const mcpTools = this.ports.mcpTools();
    const candidateTools: CortexTool[] = [...this.tools, ...mcpTools];

    const { loaded, deferred } = this.deferredEnabled
      ? this.partitionDeferredTools(candidateTools)
      : { loaded: candidateTools, deferred: [] as CortexTool[] };

    if (this.deferredEnabled) {
      this.deferredRegistry.setDeferredPool(deferred);
      this.updateAvailableToolsSlot();
    }

    const allTools = loaded.map(tool => {
      const toolWithOptionalLabel = tool as unknown as { label?: unknown; name: string };
      const label = typeof toolWithOptionalLabel.label === 'string'
        ? toolWithOptionalLabel.label
        : tool.name;

      return {
        ...tool,
        ...parametersForPi(tool),
        label,
        execute: async (
          toolCallId: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: (partialResult: unknown) => void,
        ) => {
          const context: ToolExecuteContext = { toolCallId };
          if (signal) context.signal = signal;
          if (onUpdate) context.onUpdate = onUpdate;
          const toolStartMs = Date.now();
          const result = await tool.execute(params, context);
          this.ports.logger.debug('[Tool] executed', {
            name: tool.name,
            durationMs: Date.now() - toolStartMs,
            ...summarizeToolArgsForLog(tool.name, params),
          });
          if (result && typeof result === 'object' && 'content' in (result as Record<string, unknown>)) {
            const asObj = result as Record<string, unknown>;
            if (Array.isArray(asObj['content']) && asObj['content'].length > 0) {
              return await this.applyPersistence(tool.name, toolCallId, result);
            }
          }
          // Anything without a non-empty content array is wrapped as text.
          const wrapped = {
            content: [{ type: 'text', text: typeof result === 'string' ? result : String(result ?? '') }],
            details: {},
          };
          return await this.applyPersistence(tool.name, toolCallId, wrapped);
        },
      };
    });
    this.currentPiTools = allTools;
    this.ports.writeAgentTools(allTools);
    this.ports.onToolsChanged();
  }

  /**
   * Whether calls to this tool skip the consumer permission gate. Exemption
   * belongs to the tool object this loop registered, never to the call, and
   * MCP wrappers cannot self-exempt.
   */
  isPermissionExempt(toolName: string): boolean {
    if (toolName === SUB_AGENT_TOOL_NAME) return true;
    const tool = this.tools.find((t) => t.name === toolName);
    return tool !== undefined && tool.permissionExempt === true && tool.isMcp !== true;
  }

  /** Register or replace a tool by name, then re-sync pi. */
  add(tool: CortexTool): void {
    const normalized = this.normalize([tool]);
    if (normalized.length === 0) return;
    const existing = this.tools.findIndex(t => t.name === tool.name);
    if (existing >= 0) {
      this.tools[existing] = normalized[0]!;
    } else {
      this.tools.push(normalized[0]!);
    }
    this.ports.refreshTools();
  }

  /** Remove a tool by name, then re-sync pi. */
  remove(toolName: string): void {
    const idx = this.tools.findIndex(t => t.name === toolName);
    if (idx >= 0) {
      this.tools.splice(idx, 1);
      this.ports.refreshTools();
    }
  }

  private partitionDeferredTools(
    candidates: readonly CortexTool[],
  ): { loaded: CortexTool[]; deferred: CortexTool[] } {
    const discovered = this.deferredRegistry.getDiscovered();
    const loaded: CortexTool[] = [];
    const deferred: CortexTool[] = [];

    for (const tool of candidates) {
      if (this.shouldDeferTool(tool, discovered)) {
        deferred.push(tool);
      } else {
        loaded.push(tool);
      }
    }
    return { loaded, deferred };
  }

  private shouldDeferTool(tool: CortexTool, discovered: ReadonlySet<string>): boolean {
    if (tool.alwaysLoad === true) return false;
    if (this.deferredAlwaysLoad.has(tool.name)) return false;
    if (discovered.has(tool.name)) return false;
    if (tool.shouldDefer === true) return true;
    if (tool.isMcp === true && this.deferMcp) return true;
    return false;
  }

  /**
   * The `_available_tools` slot sits right after the system head, so
   * rewriting it costs nearly the whole cached prefix. While the cache is
   * warm a change leaves the slot alone and is announced by the
   * `tool_updates` injection after the cache boundary instead
   * ({@link renderToolUpdates}); the slot catches up at the next point where
   * the cache is lost anyway ({@link foldAvailableToolsSlot}). Never written
   * mid-run: pi's run works on its own copy of the messages.
   */
  private updateAvailableToolsSlot(): void {
    if (this.ports.slots.getSlot('_available_tools') === null
      || (!this.ports.isPrompting() && this.ports.cacheCold())) {
      this.foldAvailableToolsSlot();
    }
  }

  /**
   * Write the current deferred-tool names into the `_available_tools` slot,
   * retiring any pending `tool_updates` notice. Call only between runs (or
   * before a run snapshots its messages) and where the cached prefix is lost
   * anyway: an expired cache, a model switch, another slot changing. No-op
   * writes are skipped, so identical slot bytes keep the cache valid.
   */
  foldAvailableToolsSlot(): void {
    if (!this.deferredEnabled) return;
    const newContent = this.deferredRegistry.formatSlotContent();
    const current = this.ports.slots.getSlot('_available_tools');
    if (newContent !== current) {
      this.ports.slots.setSlot('_available_tools', newContent);
    }
  }

  /** Fold pending slot changes if the cache has expired (a run is about to start). */
  foldAvailableToolsSlotIfCold(): void {
    if (this.ports.cacheCold() && this.renderToolUpdates() !== null) {
      this.foldAvailableToolsSlot();
    }
  }

  /**
   * The `tool_updates` injection: deferred tools added or removed since the
   * `_available_tools` slot was last written, or null when it is current.
   * Read from the slot itself, so a restored or rewritten slot stays right.
   */
  renderToolUpdates(): string | null {
    if (!this.deferredEnabled) return null;
    const listed = listedInSlot(this.ports.slots.getSlot('_available_tools'));
    const current = this.deferredRegistry.getUndiscoveredNames();
    const currentSet = new Set(current);
    const discovered = this.deferredRegistry.getDiscovered();
    const added = current.filter((name) => !listed.has(name));
    // A listed tool that was loaded is not gone, only no longer deferred.
    const removed = [...listed].filter((name) => !currentSet.has(name) && !discovered.has(name)).sort();
    if (added.length === 0 && removed.length === 0) return null;
    const lines = ['# Tool Updates', ''];
    if (added.length > 0) {
      lines.push(
        'These tools became available after the Available Tools list was written. Use ToolSearch to load one before calling it.',
        '',
        ...added.map((name) => `- ${name}`),
      );
    }
    if (removed.length > 0) {
      if (added.length > 0) lines.push('');
      lines.push(
        'These tools from the Available Tools list are no longer available. Do not load or call them.',
        '',
        ...removed.map((name) => `- ${name}`),
      );
    }
    return lines.join('\n');
  }

  /** A child's inherited tools: requested (or all) non-built-in tools, never SubAgent or load_skill. */
  childInheritable(
    requestedTools?: string[],
  ): RegisteredTool[] {
    const parentTools = [...this.tools, ...this.ports.mcpTools()];
    // The child builds its own built-in instances.
    const builtInNames = new Set(Object.values(TOOL_NAMES));
    const excludedNames = new Set([
      SUB_AGENT_TOOL_NAME,
      LOAD_SKILL_TOOL_NAME,
      ...builtInNames,
    ]);

    let filteredTools: typeof parentTools;

    if (requestedTools && requestedTools.length > 0) {
      const requested = new Set(requestedTools);
      filteredTools = parentTools.filter(
        t => requested.has(t.name) && !excludedNames.has(t.name),
      );
    } else {
      filteredTools = parentTools.filter(t => !excludedNames.has(t.name));
    }

    return filteredTools;
  }
}

/** Tool names listed in `_available_tools` content (`DeferredToolRegistry.formatSlotContent`). */
function listedInSlot(content: string | null): Set<string> {
  const names = new Set<string>();
  for (const line of (content ?? '').split('\n')) {
    if (line.startsWith('- ')) names.add(line.slice(2));
  }
  return names;
}

/** Identifying tool-arg fields for logs (paths, commands, patterns), never content. */
function summarizeToolArgsForLog(name: string, params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object') return {};
  const subject = toolCallSubject(name, params);
  if ('command' in subject) return { command: String(subject.command ?? '').slice(0, 200) };
  if ('path' in subject) return { path: subject.path };
  if ('pattern' in subject) return { pattern: subject.pattern, path: subject.scope };
  if ('url' in subject) return { url: subject.url };
  if ('taskId' in subject) return { taskId: subject.taskId };
  return {};
}
