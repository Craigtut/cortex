/**
 * The entry point for assessing a Bash command: loads the parser once, and
 * falls back to the floor alone when the parser or the platform cannot give a
 * full reading.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import { findCatastrophicCommand } from '../catastrophic.js';
import { loadBashParser } from '../parse/parse-bash.js';
import {
  assessCommandWith,
  assessWithoutParser,
  type AssessContext,
  type CommandAssessment,
} from './assess.js';

export type BashAssessContext = Omit<AssessContext, 'home'> & {
  /** Defaults to the current user's home directory. */
  home?: string;
};

/**
 * Assess a command the Bash tool is asked to run.
 *
 * On Windows the command is PowerShell, which the parser does not read yet:
 * only the catastrophic floor is reported there, and the Bash tool keeps its
 * older path checks for that platform.
 */
export async function assessBashCommand(command: string, context: BashAssessContext): Promise<CommandAssessment> {
  const platform = context.platform ?? process.platform;
  const full: AssessContext = {
    ...context,
    home: context.home ?? os.homedir(),
    tempDirs: [...(context.tempDirs ?? []), ...systemTempDirs()],
  };
  if (platform === 'win32') {
    const finding = findCatastrophicCommand(command, full);
    return {
      refusal: finding ? { category: finding.category, reason: finding.reason } : null,
      concerns: [],
      humanOnly: false,
    };
  }
  try {
    return assessCommandWith(await loadBashParser(), command, full);
  } catch (error) {
    return assessWithoutParser(command, full, error instanceof Error ? error.message : String(error));
  }
}

function systemTempDirs(): string[] {
  const dir = os.tmpdir();
  try {
    return [dir, fs.realpathSync(dir)];
  } catch {
    return [dir];
  }
}
