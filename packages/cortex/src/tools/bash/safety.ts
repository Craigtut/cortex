/**
 * Bash tool safety layers: the pipeline that runs them in order.
 *
 * Defense-in-depth for shell command execution:
 * 0. The floor (hard block, no override): catastrophic commands (see
 *    catastrophic.ts) and any parsed write into a system directory
 * 1. Environment variable stripping
 * 2. The command assessment's concerns (see assess/). On Windows, the older
 *    critical path protection and path validation for write commands run first
 *    (windows-path-checks.ts)
 * 3. Command classification (classify.ts)
 * 5. Obfuscation and injection detection (obfuscation.ts)
 * 6. Script preflight (script-preflight.ts)
 * 6.5. Interactive command detection (interactive.ts). A UX gate: it prevents
 *      silent timeouts on editors, pagers, REPLs, and interactive DB clients
 *
 * Reference: docs/cortex/tools/bash.md (Safety Architecture)
 */

import * as path from 'node:path';
import { buildSafeEnv as buildSafeEnvShared } from '../shared/safe-env.js';
import { assessBashCommand } from './assess/assess-command.js';
import type { CommandAssessment, Concern } from './assess/assess.js';
import { describeConcern } from './assess/describe.js';
import type { SafetyCheckResult } from './check-result.js';
import { classifyCommand } from './classify.js';
import { checkInteractive } from './interactive.js';
import { checkObfuscation } from './obfuscation.js';
import { checkScriptPreflight } from './script-preflight.js';
import { checkWindowsPaths } from './windows-path-checks.js';

/**
 * Build a safe environment for child processes by stripping dangerous variables.
 * Adds CORTEX_SHELL=exec as a context marker.
 *
 * Delegates to the shared buildSafeEnv utility so that both the Bash tool
 * and the MCP client use the same blocklist.
 *
 * @param parentEnv - The source environment (typically process.env)
 * @param overrides - Optional env var overrides that bypass the blocklist
 */
export function buildSafeEnv(
  parentEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): Record<string, string> {
  return buildSafeEnvShared(parentEnv, 'exec', overrides);
}

/**
 * Run all safety layers on a command.
 * Returns the first failure or { allowed: true } if all pass.
 */
export async function runSafetyChecks(
  command: string,
  workingDirectory: string,
  currentCwd: string,
  options?: {
    /**
     * True when a permission gate in front of the tool judges the assessment's
     * concerns (see `assessBashCommand`), so reaching here means it allowed
     * them. Only the floor blocks then. When false, the tool refuses the
     * concerns that need a judge.
     */
    concernsGated?: boolean | undefined;
    /** Project roots beyond the working directory. */
    projectRoots?: readonly string[] | undefined;
  },
): Promise<SafetyCheckResult> {
  const assessment = await assessBashCommand(command, {
    cwd: currentCwd,
    projectRoots: [workingDirectory, ...(options?.projectRoots ?? [])],
  });
  // A gate assesses the command from the working directory, because it cannot
  // see where an earlier `cd` left this shell. When the shell is elsewhere,
  // what the gate judged is that reading, not this one.
  const judged = options?.concernsGated === true
    ? path.resolve(currentCwd) === path.resolve(workingDirectory)
      ? assessment.concerns
      : (await assessBashCommand(command, {
        cwd: workingDirectory,
        projectRoots: [workingDirectory, ...(options?.projectRoots ?? [])],
      })).concerns
    : [];
  // Windows keeps its older path checks beside the assessment for now, so it
  // refuses whatever either one would: nothing it blocked before is let through.
  const windows = process.platform === 'win32';
  const front = (windows ? checkWindowsPaths(command, workingDirectory, currentCwd) : null)
    ?? checkAssessment(assessment, judged, currentCwd);
  if (front) return { ...front, classification: classifyCommand(command), assessment };

  // Layer 5: Obfuscation detection. On Windows the text guards stay on whatever the parse says.
  const parsedInFull = !windows && !assessment.concerns.some(concern => concern.kind === 'uncertain');
  const obfuscationResult = checkObfuscation(command, { parsedInFull });
  if (!obfuscationResult.allowed) return { ...obfuscationResult, layer: 'obfuscation' };

  // Layer 6: Script preflight
  const scriptResult = await checkScriptPreflight(command, currentCwd);
  if (!scriptResult.allowed) return { ...scriptResult, layer: 'script_preflight' };

  // Layer 6.5: Interactive command detection (UX gate, not security).
  // Sits after all security layers so obviously-malicious commands are
  // blocked first; prevents silent timeout loss on editors, pagers, and
  // REPLs.
  const interactiveResult = checkInteractive(command);
  if (!interactiveResult.allowed) return { ...interactiveResult, layer: 'interactive' };

  return {
    allowed: true,
    classification: classifyCommand(command),
    assessment,
  };
}

/**
 * Concerns the tool refuses when no permission gate has judged them: the ones
 * only a person may approve, and the ones the tool has always refused (a write
 * outside the project, a destructive command with an unknown target). The rest
 * (an unreadable command, `sudo`, a target only known at run time) describe
 * what a judge should look at, and are not a reason to refuse on their own.
 */
function needsJudge(concern: Concern): boolean {
  return concern.humanOnly
    || concern.kind === 'write-outside-project'
    || concern.kind === 'link-outside-project'
    || concern.kind === 'destructive-unresolved-target'
    || concern.kind === 'sensitive-write'
    || concern.kind === 'credential-access';
}

function checkAssessment(
  assessment: CommandAssessment,
  judged: readonly Concern[],
  currentCwd: string,
): SafetyCheckResult | null {
  if (assessment.refusal) {
    return {
      allowed: false,
      reason: assessment.refusal.reason,
      layer: assessment.refusal.category === 'system-directory-write' ? 'system_write' : 'catastrophic',
    };
  }
  // With a gate in front of the tool, reaching here means it allowed the
  // concerns it saw. Anything it did not see is still unjudged.
  const seen = new Set(judged.map(concern => JSON.stringify(concern)));
  const unjudged = assessment.concerns.filter(concern => needsJudge(concern) && !seen.has(JSON.stringify(concern)));
  if (unjudged.length === 0) return null;
  return {
    allowed: false,
    reason: `This command was not run. ${unjudged.map(describeConcern).join(' ')} Nothing has approved that. `
      + `If an earlier cd moved the shell (it is in ${currentCwd}), use absolute paths or cd back first. `
      + 'Otherwise keep the work inside the project, or give the user the exact command to run themselves.',
    layer: 'concern',
  };
}
