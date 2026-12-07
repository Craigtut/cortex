/**
 * The entry point for assessing a Bash command: loads the parser for the
 * platform's shell once, and falls back to the floor alone when the parser
 * cannot be loaded.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadBashParser, type BashParser } from '../parse/parse-bash.js';
import { loadPowerShellParser, type PowerShellParser } from '../parse/parse-powershell.js';
import { selectShell } from '../shell.js';
import {
  assessCommandWith,
  assessPowerShellCommandWith,
  assessWithoutParser,
  type AssessContext,
  type CommandAssessment,
  type WindowsDirectories,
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
 * Assess a command the Bash tool is asked to run. On Windows the command is
 * PowerShell and is read by the PowerShell front end; everywhere else it is
 * read as bash. Both give the same kind of assessment.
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
  const unavailable = (error: unknown) =>
    assessWithoutParser(command, full, error instanceof Error ? error.message : String(error));
  if (platform === 'win32') {
    let powershell: PowerShellParser;
    try {
      powershell = await loadPowerShellParser();
    } catch (error) {
      return unavailable(error);
    }
    // The read-only proof reads bash, so it is not offered for a PowerShell command.
    const windows = { ...windowsDirectories(), ...context.windows };
    return assessPowerShellCommandWith(powershell, command, { ...full, windows });
  }
  let parser: BashParser;
  try {
    parser = await loadBashParser();
  } catch (error) {
    return unavailable(error);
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

/** Where this machine keeps the system, from its environment. Empty when this is not Windows. */
function windowsDirectories(): WindowsDirectories {
  if (process.platform !== 'win32') return {};
  const from = (name: string) => {
    const value = process.env[name];
    return value === undefined || value === '' ? undefined : value;
  };
  const systemRoot = from('SystemRoot') ?? from('windir');
  const programFiles = from('ProgramW6432') ?? from('ProgramFiles');
  const programFilesX86 = from('ProgramFiles(x86)');
  const programData = from('ProgramData');
  return {
    ...(systemRoot !== undefined && { systemRoot }),
    ...(programFiles !== undefined && { programFiles }),
    ...(programFilesX86 !== undefined && { programFilesX86 }),
    ...(programData !== undefined && { programData }),
  };
}

function systemTempDirs(): string[] {
  const dir = os.tmpdir();
  try {
    return [dir, fs.realpathSync(dir)];
  } catch {
    return [dir];
  }
}
