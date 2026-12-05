/**
 * A CortexLogger that also records each line for the inspector while the
 * probe is active. Wraps the logger a loop or facade already has, so the
 * consumer's own logging is unchanged, and captures lines even when the
 * consumer configured no logger at all.
 */

import type { CortexLogger } from '../types.js';
import type { InspectorProbe } from './probe.js';
import { canonicalJson } from './protocol/canonical.js';
import type { RecordScope } from './protocol/records.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

/**
 * Wrap `inner`. `scope` is read per recorded line and must not have side
 * effects (it runs inside logging calls, including during construction).
 */
export function tapLogger(probe: InspectorProbe, inner: CortexLogger, scope: () => RecordScope): CortexLogger {
  const line = (level: Level) => (message: string, data?: Record<string, unknown>): void => {
    if (probe.active) {
      probe.emit('log.line', scope(), () => ({
        level,
        message,
        // A plain, cycle-free copy: logged data can hold anything.
        ...(data !== undefined ? { data: JSON.parse(canonicalJson(data)) as unknown } : {}),
      }));
    }
    inner[level](message, data);
  };
  return { debug: line('debug'), info: line('info'), warn: line('warn'), error: line('error') };
}
