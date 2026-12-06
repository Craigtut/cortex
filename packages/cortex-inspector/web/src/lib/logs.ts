/** Console filtering: a level floor, the loop filter, and case-insensitive text over message and loop. */
import type { LogLine } from '../../../src/api/types';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export function filterLogs(lines: readonly LogLine[], filter: { min: LogLevel; loop: string | null; text: string }): LogLine[] {
  const floor = LOG_LEVELS.indexOf(filter.min);
  const needle = filter.text.trim().toLowerCase();
  return lines.filter(
    (l) =>
      LOG_LEVELS.indexOf(l.level) >= floor &&
      // Lines with no loop (process-wide) show under every loop filter.
      (filter.loop === null || l.loopPath === null || l.loopPath === filter.loop) &&
      (!needle || l.message.toLowerCase().includes(needle) || (l.loopPath ?? '').toLowerCase().includes(needle)),
  );
}
