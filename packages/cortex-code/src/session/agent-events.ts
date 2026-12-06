/**
 * Routes a CortexAgent's events and callbacks to what the user sees: the
 * TUI's assistant bubble, tool rows, notices, footer and busy state. The
 * durable records (checkpoints, transcript, activity) are wired separately
 * by session/session-records, which every front end shares.
 *
 * Under duplex the bridge is merged across both resident loops and every
 * fan-out callback fires for both, so each handler decides which loop's
 * events it wants (see {@link LoopRouting}). What reaches the assistant
 * bubble is the conversation loop's alone; failure notices come from any
 * loop, because a duplicated warning beats a swallowed one.
 */

import type {
  AgentTextOutput,
  ClassifiedError,
  CortexAgent,
  CortexEvent,
  LoopOriginContext,
  MemoryErrorInfo,
  MemoryGapInfo,
  MemoryRecoveredInfo,
  ObservationEvent,
  RetryScheduledInfo,
  RetrySucceededInfo,
} from '@animus-labs/cortex';
import type { FileSessionActivityReporter } from '../activity/session-activity.js';
import type { App } from '../tui/app.js';
import type { TranscriptManager } from '../tui/transcript.js';
import type { AssistantStream } from './assistant-stream.js';
import type { LoopRouting } from './loop-routing.js';
import type { RetryStatusLine } from './retry-status.js';
import type { CredentialHealth } from './credential-health.js';
import type { SessionStatusView } from './status-view.js';
import { wireToolRows, type ToolRowApp, type ToolRowPorts } from './tool-events.js';
import type { TurnRunner } from './turn-runner.js';
import type { WorkTracker } from './work-tracker.js';

export type AgentEventApp = ToolRowApp & Pick<App, 'showStatusSpinner'> & {
  transcript: Pick<
    TranscriptManager,
    'addNotification' | 'startSubAgentCall' | 'completeSubAgentCall' | 'failSubAgentCall' | 'noteSubAgentResponse'
  >;
};

export interface AgentEventPorts extends ToolRowPorts {
  routing: Pick<LoopRouting, 'isConversationEvent' | 'isConversationLoop' | 'isTalkerEvent' | 'isWorkLoop'>;
  stream: Pick<AssistantStream, 'begin' | 'chunk' | 'finish' | 'discardPartialResponse'>;
  retry: Pick<RetryStatusLine, 'noteProgress' | 'fail' | 'start' | 'clearFor'>;
  work: Pick<WorkTracker, 'watchForSettled' | 'begin'>;
  status: Pick<SessionStatusView, 'refreshContextUsage' | 'refreshObservationalMemory'>;
  turns: Pick<TurnRunner, 'markErrorHandled'>;
  credentials: Pick<CredentialHealth, 'reportRejected'>;
  activity: Pick<FileSessionActivityReporter, 'recordWorking'>;
}

/**
 * A provider error's own sentence: the `message` field of the JSON body
 * pi-ai puts in the error text, when there is one, else the text itself.
 */
function providerSentence(text: string): string {
  const field = /"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
  if (field) {
    try {
      return (JSON.parse(field[1]!) as string).trim();
    } catch {
      // Not valid JSON after all: fall back to the whole text.
    }
  }
  return text.trim();
}

export function wireAgentEvents(agent: CortexAgent, app: AgentEventApp, ports: AgentEventPorts): void {
  const bridge = agent.getEventBridge();

  // Streaming response chunks
  bridge.on('response_start', (event: CortexEvent) => {
    if (event.childTaskId) return;
    if (!ports.routing.isConversationEvent(event)) return;
    ports.stream.begin();
  });

  bridge.on('response_chunk', (event: CortexEvent) => {
    // Skip child agent streaming; only parent text goes to transcript
    if (event.childTaskId) return;
    // Skip the work loop's streaming too. The merged duplex bridge carries
    // both resident loops and neither sets childTaskId, so without this
    // the reasoner's private working prose streams into the assistant
    // bubble and is then replaced by the talker's actual reply.
    if (!ports.routing.isConversationEvent(event)) return;

    // Text flowing again means a pending retry reconnected.
    ports.retry.noteProgress(event.loopPath);

    ports.stream.chunk(event.data as Record<string, unknown> | undefined);
  });

  wireToolRows(bridge, app, ports);

  // Turn complete: finalize the assistant bubble with the turn's assembled
  // user-facing text (working tags stripped).
  agent.onTurnComplete((output: AgentTextOutput) => {
    ports.stream.finish(output.userFacing);
  });

  // A loop finished. Not "the agent is idle": this callback is registered
  // on every resident loop and carries no origin, so under duplex the
  // talker's sub-second turn fires it while the reasoner is minutes from
  // done. Only the cheap footer refresh happens here (it also recomputes
  // the degraded marker, whose notes can appear during a run); the
  // end-of-work UI waits for the facade's settlement predicate.
  agent.onLoopComplete(() => {
    ports.status.refreshContextUsage();
    ports.work.watchForSettled();
  });

  // The footer's context figure is Cortex's: the work loop publishes its
  // usage whenever it changes (a request sent, a measurement, a history
  // rewrite, a window change), so the footer follows it rather than
  // guessing which events might have moved it.
  agent.onContextUsage(() => {
    ports.status.refreshContextUsage();
  });

  // Error handling with per-category display
  agent.onError((error: ClassifiedError, origin: LoopOriginContext) => {
    // The framework emits here and then re-throws out of prompt(); mark the
    // failure handled so the prompt() catch does not render it a second time.
    ports.turns.markErrorHandled();
    switch (error.category) {
      // Transient categories are managed by the background retry engine. When
      // onError fires for one of these, retries are over (exhausted or
      // disabled): collapse to a compact terminal line instead of a box.
      case 'network':
      case 'server_error':
      case 'rate_limit': {
        if (!ports.retry.fail(error, origin.loopPath)) {
          app.transcript.addNotification('Request failed', error.originalMessage, { severity: 'error' });
        }
        break;
      }
      case 'authentication':
        // The OAuth mechanics ("Failed to refresh token") are jargon and
        // already in the durable transcript; the user just needs the fix.
        // CredentialHealth shows it: the footer, and one notification per
        // prompt however many calls (the turn, the title) hit the dead login.
        ports.retry.clearFor(origin.loopPath);
        ports.credentials.reportRejected();
        break;
      case 'billing':
        // Retrying cannot help until the account is topped up. The
        // provider's own message says which account and often where.
        ports.retry.clearFor(origin.loopPath);
        app.transcript.addNotification('Out of credits', providerSentence(error.originalMessage ?? ''), {
          severity: 'error',
          action: 'add credits with your provider, or switch with /model',
        });
        break;
      case 'refusal':
        // The provider's explanation (a policy notice, often with a link)
        // is the useful part; retrying the same request cannot help.
        ports.retry.clearFor(origin.loopPath);
        app.transcript.addNotification('Request declined', providerSentence(error.originalMessage ?? ''), {
          severity: 'error',
          action: 'rephrase the request, or switch with /model',
        });
        break;
      case 'context_overflow':
        ports.retry.clearFor(origin.loopPath);
        app.transcript.addNotification('Context limit reached', '', {
          severity: 'error',
          action: 'use /context-window or /clear',
        });
        break;
      case 'cancelled':
        // User-initiated abort; drop any pending retry line, no notification.
        ports.retry.clearFor(origin.loopPath);
        break;
      default:
        ports.retry.clearFor(origin.loopPath);
        app.transcript.addNotification(
          error.originalMessage ?? String(error),
          error.causeDetail ?? '',
          { severity: 'error' },
        );
    }
  });

  // Background retry lifecycle: drive the compact, in-place status line.
  // Every one of these is registered on both resident loops, so each keys
  // on the origin: the line has one slot and two possible owners.
  agent.onRetryScheduled((info: RetryScheduledInfo, origin: LoopOriginContext) => {
    if (ports.routing.isConversationLoop(origin.loopPath)) ports.stream.discardPartialResponse();
    ports.retry.start(info, origin.loopPath);
  });
  agent.onRetrySucceeded((_info: RetrySucceededInfo, origin: LoopOriginContext) => {
    ports.retry.clearFor(origin.loopPath);
  });

  // Observational memory events. The work loop's only: the footer's memory
  // state reads the reasoner's compaction manager, so a talker swap would
  // announce numbers that do not correspond to anything the user can see,
  // about a context they do not own.
  agent.onObservation((_event: ObservationEvent, origin: LoopOriginContext) => {
    if (!ports.routing.isWorkLoop(origin)) return;
    ports.status.refreshObservationalMemory();
  });
  agent.onReflection((_event, origin: LoopOriginContext) => {
    if (!ports.routing.isWorkLoop(origin)) return;
    ports.status.refreshObservationalMemory();
  });

  // Memory health, for ANY loop: a talker whose memory fails is a
  // conversation about to lose detail, and a duplicated warning beats a
  // swallowed one. One notice per degraded episode: the call that starts it says so, the
  // first success after it says it is over, and the failures between
  // repeat nothing the user does not already know.
  agent.onMemoryError((info: MemoryErrorInfo, origin: LoopOriginContext) => {
    if (info.consecutiveFailures !== 1) return;
    app.transcript.addNotification(
      `Memory model failing${loopSuffix(origin)}`,
      `${info.error.message}. Recent messages stay in context until it recovers; if the context fills first, a Memory gap notice says what was dropped.`,
      { severity: 'warning' },
    );
  });
  agent.onMemoryRecovered((info: MemoryRecoveredInfo, origin: LoopOriginContext) => {
    app.transcript.addNotification(
      `Memory model recovered${loopSuffix(origin)}`,
      `After ${info.failures} failed ${info.failures === 1 ? 'call' : 'calls'}.`,
      { severity: 'info' },
    );
  });
  agent.onMemoryGap((info: MemoryGapInfo, origin: LoopOriginContext) => {
    app.transcript.addNotification(
      `Memory gap${loopSuffix(origin)}`,
      `${info.droppedMessages} messages left the context before memory recorded them (${info.reason}).`,
      { severity: 'warning' },
    );
    ports.status.refreshObservationalMemory();
  });

  /** Which loop a duplex notice is about; nothing for the work loop. */
  function loopSuffix(origin: LoopOriginContext): string {
    return ports.routing.isWorkLoop(origin) ? '' : ' (conversation)';
  }

  // Sub-agent events: rendered as tool calls via the SubAgent renderer
  agent.onSubAgentSpawned((taskId, instructions, background) => {
    app.transcript.startSubAgentCall(taskId, {
      instructions,
      background,
      modelId: agent.getModel().modelId,
    });
  });

  agent.onSubAgentCompleted((taskId, result, status, usage) => {
    app.transcript.completeSubAgentCall(taskId, result, status, usage);
  });

  agent.onSubAgentFailed((taskId, error) => {
    app.transcript.failSubAgentCall(taskId, error);
  });

  // Background sub-agent result delivery: Cortex restarts the agentic loop
  // automatically; update TUI state so the user sees activity.
  agent.onBackgroundResultDelivery(() => {
    ports.work.begin();
    app.showStatusSpinner('Processing background results...');
    void ports.activity.recordWorking();
  });

  // Memory state on turn_end (fires after each LLM turn, including
  // mid-loop turns between tool calls).
  bridge.on('turn_end', (event: CortexEvent) => {
    if (event.childTaskId && event.textOutput?.userFacing) {
      app.transcript.noteSubAgentResponse(event.childTaskId, event.textOutput.userFacing);
    }
    ports.status.refreshObservationalMemory();
  });
}
