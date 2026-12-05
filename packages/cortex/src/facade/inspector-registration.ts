/**
 * The facade's inspector agent: registered once per CortexAgent, with the
 * consumer's `inspector` settings applied, and the resident loops adopted
 * under their roles. It forwards the session log while capture is on and
 * supplies the agent-level `duplex` snapshot (the log as replay events and
 * the router state). Attach and detach are logged so capture never runs
 * unannounced. See docs/inspector/architecture.md.
 */

import type { AgentLoop } from '../agent-loop.js';
import { inspectorProbe, type AgentHandle, type InspectorState } from '../inspector/probe.js';
import type { BlobFn } from '../inspector/recorder.js';
import type { RecordDataMap } from '../inspector/protocol/records.js';
import type { SessionLog, SessionLogEntry } from '../session-log.js';
import type { CortexLogger, InspectorConfig } from '../types.js';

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
    if (domains && !domains.includes('duplex')) return [];
    return [{
      domain: 'duplex',
      build: (blob) => ({
        log: blob(log.getLogEvents()),
        router: params.routerState() ?? null,
      }),
    }];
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
