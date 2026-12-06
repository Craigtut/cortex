/**
 * The durable records a session keeps of its agent, with or without a TUI:
 * crash and state checkpoints, the append-only transcript, and the activity
 * stream sibling apps read.
 *
 * Every front end wires these (the interactive session and `cortex exec`
 * alike), so a session is listed, resumable and summarizable the same way
 * however it ran. What the user sees is wired separately, by the front end
 * that has something to show it on (session/agent-events for the TUI).
 */

import type { AgentTextOutput, ClassifiedError, CortexAgent, CortexEvent, LoopOriginContext, ObservationEvent } from '@animus-labs/cortex';
import type { FileSessionActivityReporter } from '../activity/session-activity.js';
import type { SessionCheckpoints } from '../persistence/session-checkpoints.js';
import type { TranscriptWriter } from '../persistence/transcript-writer.js';
import type { LoopRouting } from './loop-routing.js';
import { wireActivityRecords, type ActivityRecordPorts } from './tool-events.js';

export interface SessionRecordPorts extends ActivityRecordPorts {
  routing: Pick<LoopRouting, 'isWorkLoop'>;
  checkpoints: Pick<SessionCheckpoints, 'record' | 'crashCheckpoint'>;
  activity: ActivityRecordPorts['activity'] & Pick<FileSessionActivityReporter, 'recordError'>;
  transcriptWriter: ActivityRecordPorts['transcriptWriter'] &
    Pick<TranscriptWriter, 'addAssistantMessage' | 'addError' | 'addCompaction' | 'addSubAgent'>;
}

export function wireSessionRecords(agent: CortexAgent, ports: SessionRecordPorts): void {
  const bridge = agent.getEventBridge();
  wireActivityRecords(bridge, ports);

  // onTurnComplete fires once per conversation-loop turn with the final
  // user-facing text already assembled (working tags stripped), so it is
  // the clean source for the transcript's assistant_message record, rather
  // than re-accumulating streamed response_chunks.
  agent.onTurnComplete((output: AgentTextOutput) => {
    ports.transcriptWriter.addAssistantMessage(output.userFacing);
  });

  // Persistence trigger. Debounced by the facade and fired with a
  // consistent composite snapshot (log plus both loops' histories and
  // memory), which is why autosave hangs off this rather than off
  // onLoopComplete and turn_end: those fire per loop and per turn, so one
  // exchange used to write the session out three times, each time from a
  // reasoner-only read that under duplex would silently drop the user's
  // actual dialogue.
  agent.onStateChanged((state) => {
    ports.checkpoints.record(state);
  });

  // A failed turn stays visible in the transcript, cause chain included.
  // User aborts are not failures.
  agent.onError((error: ClassifiedError) => {
    void ports.activity.recordError(error, error.severity === 'fatal');
    if (error.category === 'cancelled') return;
    const message = error.causeDetail
      ? `${error.originalMessage ?? String(error)} (${error.causeDetail})`
      : (error.originalMessage ?? String(error));
    ports.transcriptWriter.addError(message, error.category);
  });

  // Where messages left the work loop's context for memory. The full turns
  // remain earlier in the transcript. A talker swap is not marked: the
  // transcript is the user's dialogue, which the talker never removes.
  agent.onObservation((event: ObservationEvent, origin: LoopOriginContext) => {
    if (!ports.routing.isWorkLoop(origin)) return;
    if (event.removedMessages.length === 0) return;
    ports.transcriptWriter.addCompaction({
      reason: event.trigger,
      beforeTokens: event.tokensBefore,
      afterTokens: event.tokensAfter,
    });
  });

  agent.onSubAgentSpawned((taskId, instructions, background) => {
    ports.transcriptWriter.addSubAgent(taskId, 'spawned', { summary: instructions, background });
  });
  agent.onSubAgentCompleted((taskId, result, outcome, usage) => {
    ports.transcriptWriter.addSubAgent(taskId, 'completed', { summary: result, outcome, usage });
  });
  agent.onSubAgentFailed((taskId, error) => {
    ports.transcriptWriter.addSubAgent(taskId, 'failed', { error });
  });

  // A crash-recovery checkpoint at every parent turn boundary.
  // onStateChanged is the authoritative trigger, but it cannot fire during
  // a long task, so it is not on its own enough to keep one on disk. A
  // child's turn boundary says nothing about the parent's history.
  bridge.on('turn_end', (event: CortexEvent) => {
    if (event.childTaskId) return;
    ports.checkpoints.crashCheckpoint();
  });
}
