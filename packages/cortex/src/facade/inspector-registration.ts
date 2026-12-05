/**
 * The facade's inspector agent: registered once per CortexAgent, with the
 * consumer's `inspector` settings applied, and the resident loops adopted
 * under their roles. Attach and detach are logged so capture never runs
 * unannounced. See docs/inspector/architecture.md.
 */

import type { AgentLoop } from '../agent-loop.js';
import { inspectorProbe, type AgentHandle, type InspectorState } from '../inspector/probe.js';
import type { CortexLogger, InspectorConfig } from '../types.js';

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
}): FacadeInspector {
  const { config, mode, reasoner, talker, logger } = params;
  if (config?.enabled === false) inspectorProbe.disable();
  if (config?.redact) inspectorProbe.setRedactor(config.redact);

  const handle = inspectorProbe.registerAgent({
    ...(config?.label ? { label: config.label } : {}),
    mode,
  });
  if (talker) talker.adoptInspection(handle, 'talker');
  reasoner.adoptInspection(handle, mode === 'duplex' ? 'reasoner' : 'main');

  const unsubscribeLog = inspectorProbe.onStateChange((state) => {
    logger.info(state === 'attached' ? 'Cortex Inspector attached' : 'Cortex Inspector detached', {
      agentId: handle.agentId,
    });
  });

  return {
    handle,
    onStateChange: (listener) => inspectorProbe.onStateChange(listener),
    dispose: () => {
      unsubscribeLog();
      handle.dispose();
    },
  };
}
