import type { PersistResultFn } from '@animus-labs/cortex';
import { FileSessionActivityReporter } from '../activity/session-activity.js';
import { log } from '../logger.js';
import { SessionCheckpoints, type SessionCheckpointsDeps } from './session-checkpoints.js';
import { createToolResultPersistor } from './sessions.js';
import { TranscriptWriter } from './transcript-writer.js';

interface SessionFilesOptions extends SessionCheckpointsDeps {
  cwd: string;
  cliVersion: string;
  isResume: boolean;
}

/** All destinations that change together when the user selects another session. */
export class SessionFiles {
  private current: ReturnType<SessionFiles['open']>;

  constructor(private readonly options: SessionFilesOptions) {
    this.current = this.open(options.sessionId, options.isResume);
  }

  get sessionId() { return this.current.sessionId; }
  get activity() { return this.current.activity; }
  get checkpoints() { return this.current.checkpoints; }
  get transcriptWriter() { return this.current.transcriptWriter; }
  readonly persistResult: PersistResultFn = (content, metadata) => this.current.persistResult(content, metadata);

  select(sessionId: string): void {
    this.current = this.open(sessionId, true);
  }

  private open(sessionId: string, resume: boolean) {
    const { cwd, cliVersion, describe } = this.options;
    const onWriteError = (error: unknown) => log.warn('Session record write failed', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    const { model, provider } = describe();
    return {
      sessionId,
      activity: new FileSessionActivityReporter(sessionId, cwd, { onWriteError }),
      transcriptWriter: new TranscriptWriter(sessionId, cwd, { cliVersion, provider, model, resume, onWriteError }),
      checkpoints: new SessionCheckpoints({ ...this.options, sessionId, awaitingRestore: resume }),
      persistResult: createToolResultPersistor(sessionId),
    };
  }
}
