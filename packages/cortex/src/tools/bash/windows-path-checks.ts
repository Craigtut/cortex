import * as os from 'node:os';
import { isCriticalPathOrDescendant } from '../shared/critical-paths.js';
import { findCatastrophicCommand } from './catastrophic.js';
import type { SafetyCheckResult } from './check-result.js';
import { classifySingleCommand } from './classify.js';
import { splitOnShellOperators } from './shell-text.js';
import { validateWritePaths } from './write-paths.js';

/**
 * The path checks Windows had before the PowerShell front end. They run beside
 * the assessment until the two have been compared on a Windows machine.
 */
export function checkWindowsPaths(command: string, workingDirectory: string, currentCwd: string): SafetyCheckResult | null {
  // Layer 0: Catastrophic command floor. A hard block that no configuration,
  // permission mode, or approval can disable; it protects the machine itself
  // (filesystem root, system directories, whole home, raw disks, fork bombs).
  const catastrophic = findCatastrophicCommand(command, { cwd: currentCwd, home: os.homedir() });
  if (catastrophic) return { allowed: false, reason: catastrophic.reason, layer: 'catastrophic' };

  // Layer 2: Critical path protection
  // Check each sub-command independently for critical path access
  for (const sub of splitOnShellOperators(command)) {
    for (const token of sub.split(/\s+/)) {
      if (!token.startsWith('/') && !token.startsWith('~') && !/^[A-Za-z]:\\/.test(token)) continue;
      if (!isCriticalPathOrDescendant(token)) continue;
      const subClassification = classifySingleCommand(sub);
      if (subClassification === 'write' || subClassification === 'create' || subClassification === 'unknown') {
        return {
          allowed: false,
          reason: 'This command would modify a critical system directory. This cannot be auto-allowed.',
          layer: 'critical_path',
        };
      }
    }
  }

  // Layer 4: Path validation for write commands (handles all sub-commands)
  const pathResult = validateWritePaths(command, workingDirectory, currentCwd);
  return pathResult.allowed ? null : { ...pathResult, layer: 'write_path' };
}
