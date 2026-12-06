/**
 * The facade's inspector agent: registered once per CortexAgent, with the
 * consumer's `inspector` settings applied, and the resident loops adopted
 * under their roles. It forwards the session log while capture is on and
 * supplies the agent-level snapshots: `duplex` (the log as replay events,
 * the router state, pending asks), `resolution` and `usage`. Attach and detach are logged so capture never runs
 * unannounced. See docs/inspector/architecture.md.
 */

import type { AgentLoop } from '../agent-loop.js';
import { inspectorProbe, type AgentHandle, type InspectorState, type SnapshotPart } from '../inspector/probe.js';
import { usageSnapshot } from '../agent-loop/inspector-snapshots.js';
import type { BlobFn } from '../inspector/recorder.js';
import type { DuplexSnapshot, RecordDataMap, ResolutionSnapshot } from '../inspector/protocol/records.js';
import type { ResolutionNote } from '../resolution-report.js';
import type { SessionLog, SessionLogEntry } from '../session-log.js';
import type { CortexLogger, InspectorConfig, PendingAsk, SessionUsage } from '../types.js';

/** Entry content longer than this travels as a blob. */
const INLINE_CONTENT_MAX = 2_000;

export interface FacadeInspector {
  readonly handle: AgentHandle;
  /** Subscribe to attach and detach. Returns an unsubscribe function. */
  onStateChange(listener: (state: InspectorState) => void): () => void;
  dispose(): void;
}

export function registerFacadeInspector(params: {
  config: InspectorConfig | undefined;
  mode: 'duplex' | 'passthrough';
  reasoner: AgentLoop;
  talker: AgentLoop | null;
  logger: CortexLogger;
  log: SessionLog;
  /** Router state for the duplex snapshot, read at attach (null in passthrough). */
  routerState(): unknown;
  /** The agent's lifetime usage across its loops, read at attach. Null before the session exists. */
  sessionUsage(): SessionUsage | null;
  /** Permission asks awaiting a decision, read at attach. */
  pendingAsks(): PendingAsk[];
  /** The resolution report, read at attach. */
  resolution(): ResolutionNote[];
}): FacadeInspector {
  const { config, mode, reasoner, talker, logger, log } = params;
  if (config?.enabled === false) inspectorProbe.disable();
  if (config?.redact) inspectorProbe.setRedactor(config.redact);

  const handle = inspectorProbe.registerAgent({
    ...(config?.label ? { label: config.label } : {}),
    mode,
  });
  if (talker) talker.adoptInspection(handle, 'talker');
  reasoner.adoptInspection(handle, mode === 'duplex' ? 'reasoner' : 'main');

  const unsubscribeState = inspectorProbe.onStateChange((state) => {
    logger.info(state === 'attached' ? 'Cortex Inspector attached' : 'Cortex Inspector detached', {
      agentId: handle.agentId,
    });
  });

  const unsubscribeLog = log.subscribeLog((event) => {
    if (!inspectorProbe.active || event.kind !== 'entry') return;
    const { entry } = event;
    inspectorProbe.emit('duplex.log_entry', { agentId: handle.agentId, loopPath: entry.loopPath }, (blob) =>
      logEntryData(entry, blob));
  });

  handle.setSnapshotProvider((domains) => {
    const parts: SnapshotPart[] = [];
    if (!domains || domains.includes('duplex')) {
      parts.push({
        domain: 'duplex',
        build: (blob): DuplexSnapshot => ({
          log: blob(log.getLogEvents()),
          router: params.routerState() ?? null,
          asks: params.pendingAsks().map((ask) => ({
            askId: ask.askId,
            loopPath: ask.loopPath,
            toolName: ask.toolName,
            request: blob({ text: ask.renderedRequest }),
            requestedAt: ask.requestedAt,
            voiced: ask.voiced,
          })),
        }),
      });
    }
    if (!domains || domains.includes('resolution')) {
      parts.push({
        domain: 'resolution',
        build: (): ResolutionSnapshot => ({
          notes: params.resolution().map((note) => ({
            code: note.code,
            severity: note.severity,
            summary: note.summary,
            detail: note.detail,
            remedy: note.remedy,
            data: note.data,
          })),
        }),
      });
    }
    const usage = !domains || domains.includes('usage') ? params.sessionUsage() : null;
    if (usage) parts.push({ domain: 'usage', build: () => usageSnapshot(usage) });
    return parts;
  });

  return {
    handle,
    onStateChange: (listener) => inspectorProbe.onStateChange(listener),
    dispose: () => {
      unsubscribeState();
      unsubscribeLog();
      handle.dispose();
    },
  };
}

function logEntryData(entry: SessionLogEntry, blob: BlobFn): RecordDataMap['duplex.log_entry'] {
  return {
    seq: entry.seq,
    type: entry.type,
    timestamp: entry.timestamp,
    loopPath: entry.loopPath,
    ...(entry.content.length <= INLINE_CONTENT_MAX
      ? { content: entry.content }
      : { contentRef: blob({ text: entry.content }) }),
    ...(entry.causedBy !== undefined ? { causedBy: entry.causedBy } : {}),
    ...(entry.wake !== undefined ? { wake: entry.wake } : {}),
    ...(entry.data !== undefined ? { data: entry.data } : {}),
  };
}
