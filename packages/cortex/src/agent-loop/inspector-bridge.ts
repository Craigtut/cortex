/**
 * Turns one loop's existing events into inspector records: run and turn
 * boundaries, tool calls, retries, classified errors, and the observational
 * memory lifecycle (observer and reflector calls, swaps, reflections,
 * failures, gaps, and the memory state after each change). Also installs
 * the loop's attach snapshot (inspector-snapshots.ts).
 *
 * Every handler returns at once while the probe is inactive, so a loop
 * nobody inspects pays one boolean check per event. Events a sub-agent's
 * bridge forwards (tagged `childTaskId`) are skipped here: the child loop
 * has its own bridge and records under its own loop path.
 */

import type { CompactionManager } from '../compaction/index.js';
import type { ContextUsage } from '../context-account.js';
import type { EventBridge, CortexEvent } from '../event-bridge.js';
import { payloadOf } from '../event-payloads.js';
import { estimateTokens } from '../token-estimator.js';
import { inspectorProbe } from '../inspector/probe.js';
import type { BlobFn } from '../inspector/recorder.js';
import type { RecordDataMap } from '../inspector/protocol/records.js';
import type { ClassifiedError, DeadLetteredBackgroundResult, LoopOriginContext, SubAgentSnapshot } from '../types.js';
import { loopSnapshotProvider, RecentSubAgents, tagText, type LoopSnapshotPorts } from './inspector-snapshots.js';
import type { HandlerList } from './handler-list.js';
import type { LoopInspection } from './inspection.js';
import type { TurnRunner } from './turn-runner.js';

export interface InspectorBridgePorts {
  inspection: LoopInspection;
  eventBridge: EventBridge;
  runner: TurnRunner;
  errorHandlers: HandlerList<[ClassifiedError, LoopOriginContext]>;
  compaction(): CompactionManager;
  contextWindow(): number;
  /** The loop's context usage now (the pipeline's figure, through the account). */
  contextUsage(): ContextUsage;
  subAgents: {
    spawnedHandlers: HandlerList<[taskId: string, instructions: string, background: boolean]>;
    completedHandlers: HandlerList<[taskId: string, result: string, status: string, usage: unknown]>;
    failedHandlers: HandlerList<[taskId: string, error: string]>;
    snapshots(): SubAgentSnapshot[];
  };
  deadLetters: HandlerList<[result: DeadLetteredBackgroundResult]>;
  /** What the attach snapshot reads from the loop's other parts. */
  snapshot: Pick<LoopSnapshotPorts, 'slots' | 'ephemeral' | 'liveContext' | 'budget' | 'mcp' | 'skills' | 'usage' | 'queues'>;
}

/** Wire the bridge; returns the unsubscribe for everything it registered. */
export function wireInspectorBridge(ports: InspectorBridgePorts): () => void {
  const { inspection, runner } = ports;
  const disposers: Array<() => void> = [];
  const scope = () => inspection.recordScope();
  const emit = <K extends keyof RecordDataMap>(
    kind: K,
    build: RecordDataMap[K] | ((blob: BlobFn) => RecordDataMap[K]),
  ): void => {
    inspectorProbe.emit(kind, scope(), build);
  };

  let turnIndex = 0;
  runner.runStarted.add(({ runId, causeTags }) => {
    turnIndex = 0;
    if (!inspectorProbe.active) return;
    emit('loop.run_start', {
      runId: String(runId),
      attempt: 1,
      ...(causeTags.length > 0 ? { causeTags: causeTags.map(tagText) } : {}),
    });
  });
  runner.runEnded.add(({ runId, status, error }) => {
    if (!inspectorProbe.active) return;
    emit('loop.run_end', {
      runId: String(runId),
      outcome: status === 'resolved' ? 'ok' : status === 'cancelled' ? 'aborted' : 'error',
      ...(error ? { error: error.message } : {}),
    });
  });
  runner.retryScheduled.add((info) => {
    if (!inspectorProbe.active) return;
    emit('retry.scheduled', { attempt: info.attempt, delayMs: info.delayMs, category: info.category });
  });
  runner.retrySucceeded.add((info) => {
    if (!inspectorProbe.active) return;
    emit('retry.succeeded', { attempt: info.attempts });
  });
  runner.retryExhausted.add((info) => {
    if (!inspectorProbe.active) return;
    emit('retry.exhausted', { attempts: info.attempts, category: info.category });
  });
  const childPath = (taskId: string): string => `${inspection.peekScope().loopPath}/${taskId}`;
  // Kept whether or not a hub is attached: an attach sees what ran before it.
  const recentSubAgents = new RecentSubAgents();
  ports.subAgents.spawnedHandlers.add((taskId, instructions, background) => {
    recentSubAgents.spawned(taskId, background);
    if (!inspectorProbe.active) return;
    emit('subagent.spawned', (blob) => ({
      taskId,
      loopPath: childPath(taskId),
      background,
      instructions: blob({ text: instructions }),
    }));
  });
  ports.subAgents.completedHandlers.add((taskId, result, status) => {
    recentSubAgents.end(taskId, childPath(taskId), status);
    if (!inspectorProbe.active) return;
    emit('subagent.completed', (blob) => ({ taskId, loopPath: childPath(taskId), status, result: blob({ text: result }) }));
  });
  ports.subAgents.failedHandlers.add((taskId, error) => {
    recentSubAgents.end(taskId, childPath(taskId), 'failed', error);
    if (!inspectorProbe.active) return;
    emit('subagent.failed', { taskId, loopPath: childPath(taskId), error });
  });
  ports.deadLetters.add((result) => {
    if (!inspectorProbe.active) return;
    emit('subagent.dead_lettered', { taskId: result.taskId, kind: result.kind, reason: result.lastError });
  });

  ports.errorHandlers.add((error) => {
    if (!inspectorProbe.active) return;
    emit('error.classified', { category: error.category, message: error.originalMessage });
  });

  disposers.push(ports.eventBridge.onAll((event) => {
    if (event.childTaskId) return;
    if (event.type === 'turn_start') inspection.beginTurn();
    if (!inspectorProbe.active) return;
    onLoopEvent(event);
  }));

  function onLoopEvent(event: CortexEvent): void {
    switch (event.type) {
      case 'turn_start':
        emit('loop.turn_start', { turnIndex: turnIndex++ });
        return;
      case 'turn_end': {
        const message = event.payload && 'message' in event.payload
          ? (event.payload.message as { stopReason?: unknown } | undefined)
          : undefined;
        const callId = inspection.turnCallId();
        emit('loop.turn_end', {
          turnIndex: Math.max(0, turnIndex - 1),
          ...(callId ? { callId } : {}),
          ...(typeof message?.stopReason === 'string' ? { stopReason: message.stopReason } : {}),
        });
        return;
      }
      case 'tool_call_start': {
        const payload = payloadOf(event, 'tool_call_start');
        if (!payload) return;
        const callId = inspection.turnCallId();
        emit('tool.call_start', (blob) => ({
          toolCallId: payload.toolCallId,
          toolName: payload.toolName,
          args: blob(payload.args),
          ...(callId ? { callId } : {}),
        }));
        return;
      }
      case 'tool_call_update': {
        const payload = payloadOf(event, 'tool_call_update');
        if (!payload) return;
        emit('tool.call_update', (blob) => ({ toolCallId: payload.toolCallId, partial: blob(payload.partialResult) }));
        return;
      }
      case 'tool_call_end': {
        const payload = payloadOf(event, 'tool_call_end');
        if (!payload) return;
        emit('tool.call_end', (blob) => ({
          toolCallId: payload.toolCallId,
          toolName: payload.toolName,
          result: blob(payload.result),
          isError: payload.isError,
          durationMs: payload.durationMs,
        }));
        return;
      }
      case 'memory': {
        const payload = payloadOf(event, 'memory');
        if (!payload) return;
        if (payload.kind === 'error') {
          const { info } = payload;
          emit('memory.error', {
            operation: info.operation,
            trigger: info.trigger,
            message: info.error.message,
            attempts: info.attempts,
            consecutiveFailures: info.consecutiveFailures,
            outcome: 'failed',
          });
        } else if (payload.kind === 'recovered') {
          emit('memory.recovered', { failures: payload.info.failures, degradedForMs: payload.info.degradedForMs });
        } else {
          const { info } = payload;
          emit('memory.gap', {
            droppedMessages: info.droppedMessages,
            from: info.from?.getTime() ?? null,
            to: info.to?.getTime() ?? null,
            reason: info.reason,
            note: info.note,
          });
          emitMemoryState();
        }
        return;
      }
      default:
        return;
    }
  }

  // --- Observational memory -------------------------------------------------

  const memory = () => ports.compaction().memory;

  disposers.push(memory().onTrace((event) => {
    if (!inspectorProbe.active) return;
    if (event.phase === 'activation') {
      emit('memory.activation', {
        chunksActivated: event.chunksActivated,
        rangeObserved: event.rangeObserved,
        sync: event.sync,
      });
      return;
    }
    const runId = `m${event.runId}`;
    if (event.phase === 'retry') {
      emit('memory.observer_retry', { runId, attempt: event.attempt, reason: event.reason, messageCount: event.messageCount });
      return;
    }
    if (event.phase === 'start') {
      if (event.operation === 'observe') {
        emit('memory.observer_start', {
          runId, tracksAttempts: true,
          trigger: event.trigger,
          ...(event.range ? { inputRange: event.range } : {}),
          inputTokens: event.inputTokens,
        });
      } else {
        emit('memory.reflector_start', {
          runId,
          trigger: event.trigger,
          inputTokens: event.inputTokens,
          generation: event.generation,
        });
      }
      return;
    }
    const common = {
      runId,
      outcome: event.outcome,
      durationMs: event.durationMs,
      ...(event.error ? { error: event.error } : {}),
      ...(event.callId ? { callId: event.callId } : {}),
    };
    if (event.operation === 'observe') {
      emit('memory.observer_end', (blob) => ({
        ...common,
        ...(event.output !== undefined ? { observations: blob({ text: event.output }) } : {}),
      }));
    } else {
      emit('memory.reflector_end', (blob) => ({
        ...common,
        ...(event.input !== undefined ? { previous: blob({ text: event.input }) } : {}),
        ...(event.inputTokens !== undefined ? { tokensBefore: event.inputTokens } : {}),
        ...(event.output !== undefined
          ? { next: blob({ text: event.output }), tokensAfter: estimateTokens(event.output) }
          : {}),
      }));
    }
    // A landed chunk changes the buffer.
    if (event.outcome === 'ok') emitMemoryState();
  }));

  ports.compaction().onOverflowDrop(({ droppedMessages }) => {
    if (!inspectorProbe.active) return;
    emit('compaction.overflow_drop', { droppedMessages });
  });

  memory().onObservation((event) => {
    if (!inspectorProbe.active) return;
    emit('memory.swap', {
      trigger: event.trigger,
      removedCount: event.removedMessages.length,
      observedCount: event.observedMessages.length,
      tokensBefore: event.tokensBefore,
      tokensAfter: event.tokensAfter,
      utilization: event.contextUtilization,
      sync: event.sync,
    });
    emitMemoryState();
  });

  memory().onReflection((event) => {
    if (!inspectorProbe.active) return;
    emit('memory.reflection', (blob) => ({
      previous: blob({ text: event.previousObservations }),
      next: blob({ text: event.newObservations }),
      generation: event.generationCount,
      compressionLevel: event.compressionLevel,
    }));
    emitMemoryState();
  });

  function memoryState(blob: BlobFn): RecordDataMap['memory.state'] {
    const engine = memory();
    const state = engine.getState();
    const usage = ports.contextUsage();
    return {
      observations: blob({ text: state.observations }),
      observationTokens: state.observationTokenCount,
      generation: state.generationCount,
      bufferedChunks: (state.bufferedChunks ?? []).map((chunk) => ({
        ...(chunk.endIndex !== undefined ? { endIndex: chunk.endIndex } : {}),
        tokensObserved: chunk.messageTokensObserved,
        createdAt: new Date(chunk.createdAt).getTime(),
      })),
      ...(state.bufferWatermark !== undefined ? { bufferWatermark: state.bufferWatermark } : {}),
      ...(state.observedPrefix !== undefined ? { observedPrefix: state.observedPrefix } : {}),
      thresholds: engine.getThresholds(),
      ...(usage.window > 0 && usage.tokens > 0 ? { utilization: usage.utilization } : {}),
    };
  }

  function emitMemoryState(): void {
    emit('memory.state', memoryState);
  }

  disposers.push(ports.compaction().account.onChange(() => {
    if (!inspectorProbe.active) return;
    emit('context.usage', ports.contextUsage());
  }));

  inspection.setSnapshotProvider(loopSnapshotProvider({
    ...ports.snapshot,
    loopPath: () => inspection.peekScope().loopPath,
    compaction: ports.compaction,
    contextWindow: ports.contextWindow,
    contextUsage: ports.contextUsage,
    subAgents: () => ports.subAgents.snapshots(),
    recentSubAgents,
    memoryState,
  }));

  return () => {
    for (const dispose of disposers.splice(0)) dispose();
  };
}
