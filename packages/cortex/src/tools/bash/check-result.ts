/**
 * The result every Bash safety check returns, and the layer names
 * runSafetyChecks attaches when one of them blocks.
 */

import type { CommandAssessment } from './assess/assess.js';
import type { CommandClassification } from './classify.js';

/** The safety layer that blocked a command. */
export type SafetyLayer =
  | 'catastrophic'
  /** A parsed write into a system directory. Part of the floor. */
  | 'system_write'
  /** A concern from the command assessment that nothing in front of the tool has judged. */
  | 'concern'
  | 'critical_path'
  | 'write_path'
  | 'obfuscation'
  | 'script_preflight'
  | 'interactive';

export interface SafetyCheckResult {
  allowed: boolean;
  reason?: string | undefined;
  classification?: CommandClassification | undefined;
  /** Set by runSafetyChecks on a block: which layer decided. */
  layer?: SafetyLayer | undefined;
  /** What the command assessment found (POSIX), whether or not it blocked. */
  assessment?: CommandAssessment | undefined;
}
