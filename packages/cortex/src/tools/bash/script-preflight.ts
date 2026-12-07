import * as path from 'node:path';
import * as fs from 'node:fs';
import type { SafetyCheckResult } from './check-result.js';

/**
 * Check if a command is running a script file, and if so,
 * scan the script for shell syntax bleed.
 */
export async function checkScriptPreflight(command: string, cwd: string): Promise<SafetyCheckResult> {
  // Detect script execution patterns
  const scriptPatterns = [
    /^python[23]?\s+(\S+)/i,
    /^node\s+(\S+)/i,
    /^ts-node\s+(\S+)/i,
    /^ruby\s+(\S+)/i,
    /^perl\s+(\S+)/i,
  ];

  for (const pattern of scriptPatterns) {
    const match = command.match(pattern);
    if (!match?.[1]) continue;

    const scriptPath = path.resolve(cwd, match[1]);

    try {
      const content = await fs.promises.readFile(scriptPath, 'utf8');
      const firstLines = content.split('\n').slice(0, 10);

      // Check for bare $VARS in Python/JS files
      const ext = path.extname(scriptPath).toLowerCase();
      if (['.py', '.js', '.ts', '.mjs', '.cjs'].includes(ext)) {
        for (const line of firstLines) {
          // Shell variable patterns that don't belong in Python/JS
          if (/^\s*\$[A-Z_]+\b/.test(line) && !/^\s*\/\//.test(line) && !/^\s*#/.test(line)) {
            return {
              allowed: false,
              reason: `Script ${scriptPath} contains shell variable syntax ($VAR) that may indicate shell syntax bleed.`,
            };
          }
        }
      }

      // Check for shell commands at start of script
      if (['.py', '.js', '.ts'].includes(ext)) {
        const firstLine = (firstLines[0] ?? '').trim();
        if (/^(cd|ls|cat|echo|export|source|alias)\s/.test(firstLine) && !firstLine.startsWith('#!')) {
          return {
            allowed: false,
            reason: `Script ${scriptPath} starts with shell commands, suggesting mixed file contexts.`,
          };
        }
      }
    } catch {
      // Can't read script file, skip check
    }
  }

  return { allowed: true };
}
