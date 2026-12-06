/**
 * A loop's identity in the inspector: which agent it belongs to, its role,
 * and the attribution scope its model calls carry.
 *
 * A facade or a parent loop adopts the loop right after creating it. A loop
 * nobody adopts is a standalone AgentLoop: it registers as its own agent the
 * first time it needs a scope (its first model call), honoring its own
 * `inspector` config. Registration is cheap and inert while no hub is
 * attached; see docs/inspector/architecture.md.
 */

import { inspectorProbe, type AgentHandle, type SnapshotProvider } from '../inspector/probe.js';
import type { InspectScope } from '../inspector/scope.js';
import type { CallPurpose, LoopRole, RecordDataMap, RecordKind } from '../inspector/protocol/records.js';
import type { BlobFn } from '../inspector/recorder.js';
import type { InspectorConfig } from '../types.js';
import type { ManifestDraft } from './manifest.js';

export interface LoopInspectionPorts {
  loopPath: string;
  /** The loop's own inspector config (standalone loops only; a facade strips it). */
  config: InspectorConfig | undefined;
  currentRunId(): string | undefined;
  model(): { modelId?: string; provider?: string; contextWindow?: number };
}

export class LoopInspection {
  private agent: AgentHandle | null = null;
  private ownsAgent = false;
  private disposed = false;
  private snapshot: SnapshotProvider | null = null;
  /** The call id of the current turn's request, once the tap assigned one. */
  private turnCall: string | undefined;
  private readonly noteTurnCall = (callId: string): void => {
    this.turnCall = callId;
  };

  constructor(private readonly ports: LoopInspectionPorts) {}

  /**
   * A new turn began: its request has no call id yet. Cleared on every
   * turn, recorded or not, so a turn whose request went out before the hub
   * attached never inherits an earlier turn's id.
   */
  beginTurn(): void {
    this.turnCall = undefined;
  }

  /** The call id of the current turn's request, if the tap recorded it. */
  turnCallId(): string | undefined {
    return this.turnCall;
  }

  /** The loop's own snapshot parts (context, memory), reported on attach. */
  setSnapshotProvider(provider: SnapshotProvider): void {
    this.snapshot = provider;
  }

  /** Join `agent` with `role`. Replaces a standalone registration if one was made. */
  adopt(agent: AgentHandle, role: LoopRole, parentLoopPath?: string): void {
    if (this.disposed) return;
    this.release();
    this.agent = agent;
    this.ownsAgent = false;
    const model = this.ports.model();
    agent.registerLoop({
      loopPath: this.ports.loopPath,
      role,
      ...(model.modelId ? { modelId: model.modelId } : {}),
      ...(model.provider ? { provider: model.provider } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(parentLoopPath ? { parentLoopPath } : {}),
    }, (domains) => this.snapshot?.(domains) ?? []);
  }

  /** The scope as it stands, without registering (safe inside logging). */
  peekScope(): { agentId: string | null; loopPath: string; runId?: string } {
    const runId = this.disposed ? undefined : this.ports.currentRunId();
    return { agentId: this.agent?.agentId ?? null, loopPath: this.ports.loopPath, ...(runId ? { runId } : {}) };
  }

  /** Emit a record in this loop's scope; nothing is built while the probe is inactive. */
  emit<K extends RecordKind>(kind: K, build: RecordDataMap[K] | ((blob: BlobFn) => RecordDataMap[K])): void {
    if (!inspectorProbe.active || this.disposed) return;
    inspectorProbe.emit(kind, this.recordScope(), build);
  }

  /** The record scope for this loop's non-call records. */
  recordScope(): { agentId: string | null; loopPath: string; runId?: string } {
    const runId = this.ports.currentRunId();
    return { agentId: this.handle()?.agentId ?? null, loopPath: this.ports.loopPath, ...(runId ? { runId } : {}) };
  }

  /** The agent this loop belongs to, registering standalone if nobody adopted it. */
  handle(): AgentHandle | null {
    if (this.disposed) return null;
    if (!this.agent) this.registerStandalone();
    return this.agent;
  }

  /** The scope for a model call made by this loop. */
  scope(purpose: CallPurpose, manifest?: ManifestDraft): InspectScope {
    const runId = this.ports.currentRunId();
    return {
      agentId: this.handle()?.agentId ?? null,
      loopPath: this.ports.loopPath,
      ...(runId ? { runId } : {}),
      purpose,
      ...(manifest ? { manifest } : {}),
      ...(purpose === 'turn' ? { onCallId: this.noteTurnCall } : {}),
    };
  }

  /** Unregister the loop (and its standalone agent). */
  dispose(): void {
    if (this.disposed) return;
    this.release();
    this.disposed = true;
  }

  private registerStandalone(): void {
    const config = this.ports.config;
    if (config?.enabled === false) inspectorProbe.disable();
    if (config?.redact) inspectorProbe.setRedactor(config.redact);
    const agent = inspectorProbe.registerAgent({
      ...(config?.label ? { label: config.label } : {}),
      mode: 'standalone',
    });
    this.adopt(agent, 'main');
    this.ownsAgent = true;
  }

  private release(): void {
    if (!this.agent) return;
    this.agent.unregisterLoop(this.ports.loopPath);
    if (this.ownsAgent) this.agent.dispose();
    this.agent = null;
    this.ownsAgent = false;
  }
}

/** The inspector purpose for a direct completion's usage category. */
export function purposeForUsageCategory(category: string): CallPurpose {
  switch (category) {
    case 'observer':
    case 'observation':
      return 'observer';
    case 'reflector':
      return 'reflector';
    case 'webfetch':
      return 'webfetch';
    case 'bash_utility':
      return 'bash_classifier';
    case 'direct':
    case 'structured':
    case 'utility':
      return category;
    default:
      return 'other';
  }
}
