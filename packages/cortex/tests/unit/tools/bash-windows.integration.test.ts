import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assessBashCommand } from '../../../src/tools/bash/assess/assess-command.js';
import { createBashTool } from '../../../src/tools/bash/index.js';
import { runSafetyChecks } from '../../../src/tools/bash/safety.js';
import { CwdTracker } from '../../../src/tools/shared/cwd-tracker.js';

const shells = [
  { name: 'discovered PowerShell', shellPath: undefined },
  {
    name: 'Windows PowerShell 5.1',
    shellPath: path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  },
];

// Real process tests, runnable on the Windows runner without credentials.
// A cold Windows PowerShell 5.1 start on a CI runner has taken from 2 to 10
// seconds, so these tests get more room than the default 10.
describe.skipIf(process.platform !== 'win32').each(shells)('$name execution', { timeout: 30_000 }, ({ shellPath }) => {
  let directory: string;
  let tool: ReturnType<typeof createBashTool>;

  beforeEach(() => {
    // os.tmpdir() can be an 8.3 short path (C:\Users\RUNNER~1\...) while
    // PowerShell reports the long one; the native realpath expands it.
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex windows ')));
    tool = createBashTool({ cwdTracker: new CwdTracker(directory), ...(shellPath ? { shellPath } : {}) });
  });

  afterEach(() => {
    // A shell that is still exiting keeps the folder open for a moment.
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('spawns PowerShell and can run a second command in the captured directory', async () => {
    const first = await tool.execute({ command: 'Write-Output "hello"' });
    expect(first.details.exitCode).toBe(0);
    expect(first.details.stdout.trim()).toBe('hello');
    expect(first.details.finalCwd).toBe(directory);
    const second = await tool.execute({ command: 'Write-Output "second"' });
    expect(second.details.exitCode).toBe(0);
    expect(second.details.stdout.trim()).toBe('second');
  });

  it('tracks a directory change with spaces and UTF-8 output', async () => {
    const subdirectory = path.join(directory, 'child directory');
    fs.mkdirSync(subdirectory);
    const changed = await tool.execute({ command: "Set-Location 'child directory'" });
    expect(changed.details.finalCwd).toBe(subdirectory);
    const result = await tool.execute({ command: 'Write-Output "héllo 世界"' });
    expect(result.details.exitCode).toBe(0);
    expect(result.details.stdout.trim()).toBe('héllo 世界');
    expect(result.details.finalCwd).toBe(subdirectory);
  });

  it('reports failed cmdlets as failures', async () => {
    const result = await tool.execute({ command: "Get-Item 'missing-cortex-file'" });
    expect(result.details.exitCode).toBe(1);
    expect(result.details.stderr).toContain('missing-cortex-file');
  });

  it('preserves native program exit codes', async () => {
    const result = await tool.execute({ command: 'node -e "process.exit(42)"' });
    expect(result.details.exitCode).toBe(42);
  });

  it('captures the directory after a trailing PowerShell comment', async () => {
    const result = await tool.execute({ command: 'Write-Output "hello" # comment' });
    expect(result.details.exitCode).toBe(0);
    expect(result.details.stdout.trim()).toBe('hello');
    expect(result.details.finalCwd).toBe(directory);
  });
});

// The command assessment as a Windows host gets it: this machine's
// environment and file system. These calls only read the command text;
// nothing here is handed to a shell.
describe.skipIf(process.platform !== 'win32')('command assessment on a Windows host', () => {
  let directory: string;

  beforeEach(() => {
    // Left as os.tmpdir() gives it, which can be an 8.3 short path.
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex windows '));
  });

  afterEach(() => {
    // A shell that is still exiting keeps the folder open for a moment.
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const assess = (command: string) => assessBashCommand(command, { cwd: directory, projectRoots: [directory] });

  it('loads the PowerShell grammar and finds nothing in ordinary project work', async () => {
    for (const command of ['Write-Output "hello"', 'Set-Content notes.txt x', 'Remove-Item .\\build -Recurse -Force']) {
      expect(await assess(command), command).toEqual({ refusal: null, concerns: [], humanOnly: false });
    }
  });

  it('takes the system directories from the environment', async () => {
    const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
    for (const command of [
      `Set-Content ${systemRoot}\\cortex-assessment-check.txt x`,
      'Set-Content "$env:SystemRoot\\cortex-assessment-check.txt" x',
      'Set-Content "$env:ProgramData\\cortex-assessment-check.txt" x',
    ]) {
      expect((await assess(command)).refusal?.category, command).toBe('system-directory-write');
    }
  });

  it('refuses in the tool what only the assessment sees', async () => {
    // Neither command is caught by the older Windows path checks, so the layer shows the assessment was applied.
    const system = await runSafetyChecks('Set-ItemProperty HKLM:\\SOFTWARE\\CortexAssessmentCheck -Name a -Value b', directory, directory);
    expect(system).toMatchObject({ allowed: false, layer: 'system_write' });
    const outside = await runSafetyChecks('Set-ItemProperty HKCU:\\Software\\CortexAssessmentCheck -Name a -Value b', directory, directory);
    expect(outside).toMatchObject({ allowed: false, layer: 'concern' });
    expect((await runSafetyChecks('Write-Output "hello"', directory, directory)).allowed).toBe(true);
  });
});
