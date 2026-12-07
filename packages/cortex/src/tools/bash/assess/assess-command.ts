/**
 * The entry point for assessing a Bash command: loads the parser once, and
 * falls back to the floor alone when the parser or the platform cannot give a
 * full reading.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findCatastrophicCommand } from '../catastrophic.js';
import { loadBashParser, type BashParser } from '../parse/parse-bash.js';
import { selectShell } from '../shell.js';
import {
  assessCommandWith,
  assessWithoutParser,
  type AssessContext,
  type CommandAssessment,
} from './assess.js';
import { proveReadOnly } from './read-only.js';

export type BashAssessContext = Omit<AssessContext, 'home'> & {
  /** Defaults to the current user's home directory. */
  home?: string;
  /** The shell the command will run under. Defaults to the one the Bash tool selects. */
  shell?: string;
};

/** Shells that read a command the way the parser does. */
const POSIX_SHELLS = new Set(['bash', 'sh', 'dash', 'ash']);

/**
 * Assess a command the Bash tool is asked to run.
 *
 * On Windows the command is PowerShell, which the parser does not read yet:
 * only the catastrophic floor is reported there, and the Bash tool keeps its
 * older path checks for that platform.
 */
export async function assessBashCommand(command: string, context: BashAssessContext): Promise<CommandAssessment> {
  const platform = context.platform ?? process.platform;
  const searchPath = context.searchPath ?? process.env['PATH'];
  const full: AssessContext = {
    ...context,
    home: context.home ?? os.homedir(),
    tempDirs: [...(context.tempDirs ?? []), ...systemTempDirs()],
    ...(searchPath ? { searchPath } : {}),
  };
  if (platform === 'win32') {
    const finding = findCatastrophicCommand(command, full);
    return {
      refusal: finding ? { category: finding.category, reason: finding.reason } : null,
      concerns: [],
      humanOnly: false,
    };
  }
  let parser: BashParser;
  try {
    parser = await loadBashParser();
  } catch (error) {
    return assessWithoutParser(command, full, error instanceof Error ? error.message : String(error));
  }
  const assessment = assessCommandWith(parser, command, full);
  return { ...assessment, readOnly: isProvenReadOnly(parser, command, assessment, full, context.shell) };
}

/**
 * The proof is offered only for a command with nothing else against it, and
 * only when the shell that will run it reads it the way the parser did: zsh
 * and fish give some of the same text another meaning.
 */
function isProvenReadOnly(
  parser: BashParser,
  command: string,
  assessment: CommandAssessment,
  context: AssessContext,
  shell: string | undefined,
): boolean {
  if (assessment.refusal !== null || assessment.concerns.length > 0) return false;
  if (!POSIX_SHELLS.has(path.basename(shell ?? selectShell().shell))) return false;
  const platform = context.platform ?? process.platform;
  const script = parser.parse(command, { foldCommandNames: platform === 'darwin' });
  return proveReadOnly(script, {
    cwd: context.cwd,
    home: context.home,
    readableRoots: [...context.projectRoots, ...(context.tempDirs ?? []), '/tmp'],
  }).readOnly;
}

function systemTempDirs(): string[] {
  const dir = os.tmpdir();
  try {
    return [dir, fs.realpathSync(dir)];
  } catch {
    return [dir];
  }
}
