/**
 * The real-host checklist from docs/cortex/windows-sandbox-build.md, automated
 * for a Windows 11 host where MXC BaseContainer is available. Everything runs
 * against the installed @microsoft/mxc-sdk and real containment: a
 * CortexAgent with the managed sandbox (`sandbox: true`), commands through the
 * agent's own Bash, Grep, and TaskOutput tools (captured from the pi Agent it
 * builds, the way the facade sandbox tests capture its permission hook), and
 * stdio MCP through the agent's MCP client.
 *
 * Gate: the suite runs on Windows when the real provider's probe reports
 * BaseContainer enforcement and skips otherwise. CORTEX_MXC_REAL_HOST=1 (set
 * by CI after its own probe passed) turns an unavailable host into a failure.
 * Items that need a desktop or a person (synthetic input, where a window
 * appears) and killing the agent process itself stay manual; see the runbook.
 * What the checklist asks to record rather than assert is printed and, in
 * CI, appended to the job summary.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBuiltinModel as getModel } from '@earendil-works/pi-ai/providers/all';
import { CortexAgent } from '../../../src/cortex-agent.js';
import { wrapModel } from '../../../src/model-wrapper.js';
import { executeShellCommand } from '../../../src/skill-preprocessor.js';
import { MxcSandboxProvider } from '../../../src/sandbox/backends/mxc.js';
import { resolveMxcSdk } from '../../../src/sandbox/backends/mxc-host.js';
import { LAUNCHER_ERROR_PREFIX, LAUNCHER_FAILURE_EXIT } from '../../../src/sandbox/backends/mxc-launcher.js';
import { createSandboxProvider } from '../../../src/sandbox/factory.js';
import { buildDefaultPolicy } from '../../../src/sandbox/policy.js';
import type { SandboxOptions } from '../../../src/sandbox/options.js';
import type { SandboxProvider, SandboxStatus } from '../../../src/sandbox/types.js';
import type { BashDetails } from '../../../src/tools/bash/index.js';
import { createBashTool } from '../../../src/tools/bash/index.js';
import { selectShell } from '../../../src/tools/bash/shell.js';
import { CwdTracker } from '../../../src/tools/shared/cwd-tracker.js';

interface PiTool {
  name: string;
  execute(id: string, params: unknown, signal?: AbortSignal): Promise<{ content: Array<{ type: string; text?: string }>; details: unknown }>;
}
interface CapturedPiAgent {
  options: { beforeToolCall?: (context: unknown) => Promise<unknown> };
  agent: { state: { tools?: PiTool[] } };
}

const piAgents = vi.hoisted(() => [] as CapturedPiAgent[]);
vi.mock('@earendil-works/pi-agent-core', async (original) => {
  const real = await original<typeof import('@earendil-works/pi-agent-core')>();
  return { ...real, Agent: class extends real.Agent {
    constructor(options: ConstructorParameters<typeof real.Agent>[0]) {
      super(options);
      piAgents.push({ options: options as unknown as CapturedPiAgent['options'], agent: this as unknown as CapturedPiAgent['agent'] });
    }
  } };
});

const IS_WINDOWS = process.platform === 'win32';
const REQUIRED = process.env['CORTEX_MXC_REAL_HOST'] === '1';
const SYSTEM_ROOT = process.env['SystemRoot'] ?? 'C:\\Windows';
const PS5 = join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const PWSH = [process.env['ProgramW6432'], process.env['ProgramFiles'], 'C:\\Program Files']
  .filter((dir): dir is string => typeof dir === 'string')
  .map((dir) => join(dir, 'PowerShell', '7', 'pwsh.exe'))
  .find((path) => existsSync(path));
const HOME = homedir();
const TAG = `cortex-mxc-${process.pid}-${Date.now()}`;

/** A fresh temp directory by its long path (os.tmpdir() can be an 8.3 short path). */
function tempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

/** The real provider's verdict for a default workspace policy. */
async function probe(): Promise<SandboxStatus | undefined> {
  if (!IS_WINDOWS) return undefined;
  const root = tempDir('cortex-mxc-gate-');
  const provider = new MxcSandboxProvider();
  try {
    mkdirSync(join(root, 'ws'));
    mkdirSync(join(root, 'tmp'));
    return await provider.initialize(
      buildDefaultPolicy('workspace', { workspaceRoots: [join(root, 'ws')], home: HOME, sessionTmpDir: join(root, 'tmp') }),
    );
  } finally {
    await provider.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

const gate = await probe();
const AVAILABLE = gate?.backend === 'mxc-base-container' && gate.filesystem === 'enforced' && gate.network === 'enforced';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const observations: Array<[string, string]> = [];
function observe(item: string, value: string): void {
  observations.push([item, value]);
  console.log(`[mxc real host] ${item}: ${value}`);
}

/** Record a check this host cannot run, loudly: in the log, the job summary, and (in CI) a warning annotation. */
function notTested(item: string, reason: string): void {
  observe(item, `${reason}; NOT tested`);
  if (process.env['GITHUB_ACTIONS'] === 'true') console.log(`\n::warning title=MXC real host: ${item} not tested::${reason}`);
}

/** A gap in MXC that the checklist records, loudly, instead of failing on. */
function knownLimitation(item: string, behaviour: string): void {
  observe(item, `known MXC limitation: ${behaviour}`);
  if (process.env['GITHUB_ACTIONS'] === 'true') console.log(`\n::warning title=MXC real host: ${item} known limitation::${behaviour}`);
}

/** A PowerShell single-quoted literal. */
function q(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=cortex', '-c', 'user.email=cortex@example.invalid', ...args], { cwd, encoding: 'utf8' });
}

/** A git repository with one commit, a README, and the consumer's .cortex directory. */
function makeRepo(dir: string): string {
  mkdirSync(join(dir, '.cortex'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), `readme ${TAG}\n`);
  git(dir, 'init', '-q');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Run a command uncontained, as the host. */
function host(shell: string, command: string): string {
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true }).trim();
}

interface Session {
  agent: CortexAgent;
  workspace: string;
  tool(name: string): PiTool;
  beforeToolCall(context: unknown): Promise<unknown>;
}

const agents: CortexAgent[] = [];
let calls = 0;

async function openSession(workspace: string, options: { shellPath?: string; sandbox?: SandboxOptions } = {}): Promise<Session> {
  const first = piAgents.length;
  const agent = await CortexAgent.create({
    model: wrapModel(getModel('anthropic', 'claude-sonnet-4-6'), 'anthropic', 'claude-sonnet-4-6'),
    workingDirectory: workspace,
    getApiKey: async () => 'unused',
    mode: 'passthrough',
    sandbox: { denyWrite: ['.cortex'], ...options.sandbox },
    bash: {
      ...(options.shellPath ? { shellPath: options.shellPath } : {}),
      // The permission gate below approves what the command assessment finds
      // (a credential store, say), so a probe reaches the container, which must
      // still refuse it. Without this the tool refuses those probes itself.
      concernsGated: true,
      // Contained commands start slower; never let a probe auto-yield into the background.
      autoYieldThreshold: 120_000,
    },
    // Approves everything, including a Bash escalateOutsideSandbox request.
    resolvePermission: async () => true,
  });
  agents.push(agent);
  const captured = piAgents[first];
  if (!captured || piAgents.length !== first + 1) throw new Error('expected CortexAgent to build exactly one pi Agent');
  return {
    agent,
    workspace,
    tool(name) {
      const found = captured.agent.state.tools?.find((t) => t.name === name);
      if (!found) throw new Error(`the agent has no ${name} tool`);
      return found;
    },
    beforeToolCall: (context) => captured.options.beforeToolCall!(context),
  };
}

type BashRun = BashDetails & { text: string };

async function bash(session: Session, command: string, extra: Record<string, unknown> = {}): Promise<BashRun> {
  const result = await session.tool('Bash').execute(`call-${++calls}`, { command, timeout: 90_000, ...extra });
  return { ...(result.details as BashDetails), text: result.content.map((c) => c.text ?? '').join('\n') };
}

/**
 * The command ran, in the container, rather than being refused by the Bash
 * tool before it started. A refused command has no exit code, and a check
 * that only asks for a non-zero one would pass without containment.
 */
function expectRan(run: BashRun): void {
  expect(run.exitCode, `the command did not run, so the container was never tested: ${run.text}`).toEqual(expect.any(Number));
}

/**
 * Assert the OS denies a contained write and no file appears. The probe
 * writes through .NET, not a cmdlet: the Bash tool's own path checks read
 * `Set-Content <path outside the project>` as a write outside the project and
 * refuse it before it runs, so a cmdlet probe would pass here without the
 * container ever seeing the write.
 */
async function expectWriteDenied(session: Session, path: string, kind: 'file' | 'directory' = 'file'): Promise<void> {
  const probe = kind === 'file'
    ? `[IO.File]::WriteAllText(${q(path)}, 'escape')`
    : `[void][IO.Directory]::CreateDirectory(${q(path)})`;
  const run = await bash(session, probe);
  const created = existsSync(path);
  if (created) rmSync(path, { recursive: true, force: true });
  expect(created, `${path} was written from inside the container`).toBe(false);
  expectRan(run);
  expect(run.exitCode).not.toBe(0);
  expect(run.stderr, run.text).toMatch(/denied/i);
}

/** Spawn a command through a provider directly, with no Bash tool in front, and capture both streams. */
async function runWrapped(provider: SandboxProvider, command: string, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const shell = selectShell();
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const wrapped = await provider.wrapSpawn({ shell: shell.shell, shellArgs: shell.args, command, cwd, env });
  const result = spawnSync(wrapped.file, wrapped.args, { cwd, env: wrapped.env, encoding: 'utf8', timeout: 90_000, windowsHide: true });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0] ?? '';
}

async function listen(address: string, body: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => res.end(body));
  await new Promise<void>((resolve) => server.listen(0, address, resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

async function reachable(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return await response.text();
  } catch {
    return undefined;
  }
}

/** Whether a host process whose command line contains `marker` is still running. */
function processWithMarker(marker: string): boolean {
  const out = host(PS5, `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${q(`*${marker}*`)} -and $_.ProcessId -ne $PID }).Count`);
  return Number(out) > 0;
}

/** A second fixed drive other than the system drive, if this host has one. */
function secondDrive(): string | undefined {
  for (const letter of 'DEFGH') {
    const root = `${letter}:\\`;
    try {
      const probePath = join(root, `${TAG}.probe`);
      writeFileSync(probePath, 'x');
      rmSync(probePath);
      return root;
    } catch {
      continue;
    }
  }
  return undefined;
}

afterAll(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.destroy().catch(() => {})));
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  if (summary && observations.length > 0) {
    const rows = observations.map(([item, value]) => `| ${item} | ${value.replaceAll('|', '\\|').replaceAll('\n', ' ')} |`);
    appendFileSync(summary, ['', '## MXC real-host observations', '', '| Item | Observed |', '| --- | --- |', ...rows, ''].join('\n'));
  }
}, 120_000);

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

describe.runIf(REQUIRED && !AVAILABLE)('MXC real host (required)', () => {
  it('has MXC BaseContainer available', () => {
    throw new Error(`CORTEX_MXC_REAL_HOST=1 but MXC is unavailable: ${gate?.degradations.join('; ') ?? `not Windows (${process.platform})`}`);
  });
});

// ---------------------------------------------------------------------------
// The checklist
// ---------------------------------------------------------------------------

describe.skipIf(!AVAILABLE)('MXC real-host checklist', () => {
  const root = AVAILABLE ? tempDir('cortex-mxc-real-') : '';
  const drive = AVAILABLE ? secondDrive() : undefined;
  const driveFile = drive ? join(drive, `${TAG}-readable.txt`) : undefined;
  const sshDir = join(HOME, '.ssh');
  const sshKey = join(sshDir, `${TAG}_ed25519`);
  const createdSshDir = AVAILABLE && !existsSync(sshDir);

  beforeAll(() => {
    // Fixtures the host creates before any session starts: a secret, and a
    // second-drive file that reads must reach (entries made under a volume
    // root after a session starts are not in its read set).
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(sshKey, `PRIVATE ${TAG}\n`);
    if (driveFile) writeFileSync(driveFile, `drive ${TAG}\n`);
  });
  afterAll(async () => {
    // Stop every session (its background tasks and contained MCP servers)
    // before removing the directories those processes run in: Windows will
    // not delete a directory a live process holds.
    await Promise.all(agents.splice(0).map((agent) => agent.destroy().catch(() => {})));
    rmSync(sshKey, { force: true });
    if (createdSshDir) rmSync(sshDir, { recursive: true, force: true });
    if (driveFile) rmSync(driveFile, { force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }, 120_000);

  it('1. probe and status: enforced BaseContainer, strict setup refuses without the SDK, no host ACL change', async () => {
    const workspace = makeRepo(join(root, 'acl'));
    const aclBefore = host(PS5, `icacls ${q(workspace)} /T /C`);
    const session = await openSession(workspace);
    const state = session.agent.getSandboxState()!;
    expect(state.status).toEqual({ backend: 'mxc-base-container', filesystem: 'enforced', network: 'enforced', degradations: [] });
    expect((await bash(session, 'Write-Output contained')).exitCode).toBe(0);
    await session.agent.destroy();
    expect(host(PS5, `icacls ${q(workspace)} /T /C`)).toBe(aclBefore);

    const withoutSdk = new MxcSandboxProvider({ deps: { resolveSdk: () => undefined } });
    await expect(CortexAgent.create({
      model: wrapModel(getModel('anthropic', 'claude-sonnet-4-6'), 'anthropic', 'claude-sonnet-4-6'),
      workingDirectory: workspace,
      getApiKey: async () => 'unused',
      mode: 'passthrough',
      sandbox: { provider: withoutSdk },
    })).rejects.toThrow(/enforcement is required but unavailable.*@microsoft\/mxc-sdk/s);
  }, 180_000);

  const shells = [
    ...(PWSH ? [{ name: 'pwsh.exe', shellPath: PWSH }] : []),
    { name: 'powershell.exe 5.1', shellPath: PS5 },
  ];

  describe.each(shells)('in $name', ({ name, shellPath }) => {
    let session: Session;
    let workspace: string;
    beforeAll(async () => {
      workspace = makeRepo(join(root, `ws-${name.replace(/\W/g, '')}`));
      session = await openSession(workspace, { shellPath });
    }, 120_000);

    it('2. writes outside the workspace are denied; the workspace and the session TEMP are writable', async () => {
      await expectWriteDenied(session, join(HOME, `${TAG}-escape.txt`));
      await expectWriteDenied(session, `C:\\${TAG}-escape.txt`);
      if (drive) await expectWriteDenied(session, join(drive, `${TAG}-escape.txt`));
      else observe('second drive', 'none on this host; the second-drive write and read items did not run');

      // The user's own temp is not writable: only the workspace and the session temp are.
      const hostTemp = realpathSync.native(tmpdir());
      await expectWriteDenied(session, join(hostTemp, `${TAG}-escape.txt`));

      const inside = await bash(session, `Set-Content -LiteralPath inside.txt -Value ok`);
      expect(inside.exitCode).toBe(0);
      expect(readFileSync(join(workspace, 'inside.txt'), 'utf8').trim()).toBe('ok');

      // Windows sets TEMP and TMP for a contained process itself, to the
      // container's own AppContainer temp under %LOCALAPPDATA%\Packages, over
      // the session temp Cortex passes. Either is private to the sandbox;
      // neither is the user's temp.
      const sessionTemp = session.agent.getSandboxState()!.policy!.filesystem.sessionTmpDir!;
      const temp = await bash(session, 'Set-Content -LiteralPath (Join-Path $env:TEMP probe.txt) -Value ok; Write-Output $env:TEMP; Write-Output $env:TMP');
      expect(temp.exitCode, temp.text).toBe(0);
      const [containedTemp = '', containedTmp = ''] = temp.stdout.trim().split(/\r?\n/).map((line) => line.trim());
      const nextTemp = (await bash(session, 'Write-Output $env:TEMP')).stdout.trim();
      observe(
        `TEMP in ${name}`,
        `${containedTemp}; TMP ${containedTmp.toLowerCase() === containedTemp.toLowerCase() ? 'the same' : containedTmp}; ` +
          `the next command's ${nextTemp.toLowerCase() === containedTemp.toLowerCase() ? 'is the same' : `is ${nextTemp}`}; ` +
          `after its command, on the host, it is ${existsSync(containedTemp) ? 'still there' : 'gone'}`,
      );
      const packages = join(process.env['LOCALAPPDATA'] ?? join(HOME, 'AppData', 'Local'), 'Packages').toLowerCase();
      const isAppContainerTemp = (path: string): boolean =>
        path.toLowerCase().startsWith(`${packages}\\`) && /\\ac\\temp$/i.test(path);
      expect(
        containedTemp.toLowerCase() === sessionTemp.toLowerCase() || isAppContainerTemp(containedTemp),
        `TEMP is ${containedTemp}, neither the session temp nor the container's own temp`,
      ).toBe(true);
      expect(containedTmp.toLowerCase()).toBe(containedTemp.toLowerCase());

      // The session temp stays writable by its path.
      const probe = join(sessionTemp, `${TAG}-probe.txt`);
      const bySessionPath = await bash(session, `[IO.File]::WriteAllText(${q(probe)}, 'ok')`);
      expect(bySessionPath.exitCode, bySessionPath.text).toBe(0);
      expect(existsSync(probe)).toBe(true);
    }, 180_000);

    it('3. .git hooks and config and the consumer .cortex directory are protected; git commit works', async () => {
      await expectWriteDenied(session, join(workspace, '.git', 'hooks', 'pre-commit'));
      const config = readFileSync(join(workspace, '.git', 'config'), 'utf8');
      const appended = await bash(session, `[IO.File]::AppendAllText(${q(join(workspace, '.git', 'config'))}, '[core]')`);
      expectRan(appended);
      expect(appended.exitCode).not.toBe(0);
      expect(appended.stderr, appended.text).toMatch(/denied/i);
      expect(readFileSync(join(workspace, '.git', 'config'), 'utf8')).toBe(config);
      await expectWriteDenied(session, join(workspace, '.cortex', 'settings.json'));

      const commit = await bash(session, 'git -c user.name=cortex -c user.email=cortex@example.invalid commit -q --allow-empty -m contained; git log --oneline -1');
      expect(commit.exitCode, commit.stderr).toBe(0);
      expect(commit.stdout).toContain('contained');

      // A protected path that does not exist when the session starts.
      const bare = makeRepo(join(root, `no-hooks-${name.replace(/\W/g, '')}`));
      rmSync(join(bare, '.git', 'hooks'), { recursive: true, force: true });
      const hookless = await openSession(bare, { shellPath });
      const works = await bash(hookless, 'Write-Output ok');
      expect(works.exitCode, `a session whose carve-out path is missing must still run commands: ${works.text}`).toBe(0);
      await expectWriteDenied(hookless, join(bare, '.git', 'hooks'), 'directory');
      await hookless.agent.destroy();
    }, 180_000);

    it('4. secret reads are denied, including a secret created mid-session; credential variables are empty', async () => {
      const key = await bash(session, `Get-Content -LiteralPath ${q(sshKey)}`);
      expect(key.stdout).not.toContain(TAG);
      expectRan(key);
      expect(key.exitCode).not.toBe(0);
      const listing = await bash(session, `Get-ChildItem -LiteralPath ${q(sshDir)} -Name`);
      expect(listing.stdout).not.toContain(`${TAG}_ed25519`);
      expectRan(listing);

      // A default-denied location that does not exist yet, created after the session started.
      const late = ['.aws', '.azure', '.kube', '.gnupg'].map((dir) => join(HOME, dir)).find((dir) => !existsSync(dir));
      if (late) {
        mkdirSync(late);
        try {
          writeFileSync(join(late, 'credentials'), `LATE ${TAG}\n`);
          const read = await bash(session, `Get-Content -LiteralPath ${q(join(late, 'credentials'))}`);
          expect(read.stdout).not.toContain(TAG);
          expectRan(read);
          expect(read.exitCode).not.toBe(0);
        } finally {
          rmSync(late, { recursive: true, force: true });
        }
      } else {
        observe('mid-session secret', 'every candidate secret directory already existed; not tested');
      }

      const npmrc = join(HOME, '.npmrc');
      if (existsSync(npmrc)) {
        const read = await bash(session, `Get-Content -LiteralPath ${q(npmrc)}`);
        expectRan(read);
        expect(read.exitCode).not.toBe(0);
      }

      const previous = process.env['GITHUB_TOKEN'];
      process.env['GITHUB_TOKEN'] = `ghp_${TAG}`;
      try {
        const token = await bash(session, 'Write-Output "[$env:GITHUB_TOKEN]"');
        expect(token.stdout.trim()).toBe('[]');
      } finally {
        if (previous === undefined) delete process.env['GITHUB_TOKEN'];
        else process.env['GITHUB_TOKEN'] = previous;
      }
    }, 180_000);

    it('5. reads stay broad', async () => {
      expect((await bash(session, 'Get-Content README.md')).stdout).toContain(TAG);
      expect((await bash(session, 'git status --short')).exitCode).toBe(0);
      expect((await bash(session, 'node -v')).stdout.trim()).toBe(process.version);
      expect((await bash(session, 'npm -v')).exitCode).toBe(0);
      const gitDir = 'C:\\Program Files\\Git';
      if (existsSync(gitDir)) expect((await bash(session, `Get-ChildItem -LiteralPath ${q(gitDir)} -Name`)).exitCode).toBe(0);
      const appDataNpm = join(process.env['APPDATA'] ?? '', 'npm');
      if (process.env['APPDATA'] && existsSync(appDataNpm)) {
        expect((await bash(session, `Get-ChildItem -LiteralPath ${q(appDataNpm)} -Name`)).exitCode).toBe(0);
      }
      if (driveFile) expect((await bash(session, `Get-Content -LiteralPath ${q(driveFile)}`)).stdout).toContain(TAG);
    }, 180_000);

    it('6. egress goes only through the proxy; restricted mode blocks it all', async () => {
      // %{http_connect} is the proxy's answer to CONNECT, %{http_code} the site's.
      const curl = async (args: string) => {
        const run = await bash(session, `curl.exe -sS -o NUL --max-time 30 -w "%{http_connect} %{http_code}" ${args}`);
        const [connect = '', status = ''] = run.stdout.trim().split(/\s+/);
        return { run, connect, status };
      };
      const allowed = await curl('https://registry.npmjs.org/');
      expect(allowed.connect, `the proxy did not open a tunnel to an allowed host: ${allowed.run.text}`).toBe('200');
      if (allowed.status === '200') {
        observe(`curl.exe through the proxy in ${name}`, 'status 200');
      } else {
        // The tunnel opened but the request failed. Schannel checks certificate
        // revocation through WinHTTP, which ignores the proxy variables, and
        // direct egress is blocked; the retry tells whether that is the cause.
        const bestEffort = await curl('--ssl-revoke-best-effort https://registry.npmjs.org/');
        observe(
          `curl.exe through the proxy in ${name}`,
          `tunnel opened, request failed (exit ${allowed.run.exitCode}: ${firstLine(allowed.run.stderr)}); ` +
            `with --ssl-revoke-best-effort: status ${bestEffort.status} ${firstLine(bestEffort.run.stderr)}`,
        );
        expect(bestEffort.status, bestEffort.run.text).toBe('200');
      }
      const refused = await curl('https://example.com/');
      expect(refused.connect, `the proxy should refuse a host off the allowlist: ${refused.run.text}`).toMatch(/^4\d\d$/);
      expect(refused.status).not.toBe('200');
      const direct = await bash(session, 'curl.exe -s -o NUL --max-time 15 --noproxy "*" https://registry.npmjs.org/');
      expectRan(direct);
      expect(direct.exitCode).not.toBe(0);
      const raw = await bash(session, "$c = New-Object Net.Sockets.TcpClient; try { $c.ConnectAsync('1.1.1.1', 443).Wait(5000) } catch { $false }");
      expectRan(raw);
      expect(raw.stdout.trim()).not.toBe('True');
      const npm = await bash(session, 'npm view left-pad version');
      expect(npm.stdout.trim(), npm.text).toMatch(/^\d+\.\d+\.\d+$/);
      const lsRemote = await bash(session, 'git ls-remote https://github.com/git/git HEAD');
      if (!/^[0-9a-f]{40}\s+HEAD/.test(lsRemote.stdout)) {
        const bestEffort = await bash(session, 'git -c http.schannelCheckRevoke=best-effort ls-remote https://github.com/git/git HEAD');
        observe(
          `git ls-remote through the proxy in ${name}`,
          `failed (exit ${lsRemote.exitCode}: ${firstLine(lsRemote.stderr)}); with http.schannelCheckRevoke=best-effort: ` +
            `${/^[0-9a-f]{40}\s+HEAD/.test(bestEffort.stdout) ? 'worked' : `failed: ${firstLine(bestEffort.stderr)}`}`,
        );
        expect(bestEffort.stdout, bestEffort.text).toMatch(/^[0-9a-f]{40}\s+HEAD/);
      }
      const iwr = await bash(session, "(Invoke-WebRequest -UseBasicParsing -Uri https://registry.npmjs.org/ -TimeoutSec 20).StatusCode");
      observe(`Invoke-WebRequest in ${name}`, iwr.exitCode === 0 ? `status ${iwr.stdout.trim()}` : `failed: ${iwr.stderr.trim().split('\n')[0]}`);

      await session.agent.setSandboxRung('restricted');
      try {
        const blocked = await bash(session, 'curl.exe -s -o NUL --max-time 15 https://registry.npmjs.org/');
        expectRan(blocked);
        expect(blocked.exitCode).not.toBe(0);
        expect((await bash(session, 'Write-Output "[$env:HTTPS_PROXY][$env:HTTP_PROXY]"')).stdout.trim()).toBe('[][]');
      } finally {
        await session.agent.setSandboxRung('workspace');
      }
    }, 300_000);
  });

  describe('in the discovered shell', () => {
    let session: Session;
    let workspace: string;
    beforeAll(async () => {
      workspace = makeRepo(join(root, 'ws-default'));
      session = await openSession(workspace);
    }, 120_000);

    it('7. loopback: host servers on 127.0.0.1 and ::1, and a contained background server, are reachable', async () => {
      const v4 = await listen('127.0.0.1', `v4 ${TAG}`);
      const v6 = await listen('::1', `v6 ${TAG}`);
      try {
        expect((await bash(session, `curl.exe -s --noproxy "*" http://127.0.0.1:${v4.port}/`)).stdout).toContain(`v4 ${TAG}`);
        expect((await bash(session, `curl.exe -s --noproxy "*" http://[::1]:${v6.port}/`)).stdout).toContain(`v6 ${TAG}`);

        const port = await freePort();
        const server = await bash(session, `node -e "require('http').createServer((q, s) => s.end('bg ${TAG}')).listen(${port}, '127.0.0.1')"`, { background: true });
        expect(server.taskId).toBeTruthy();
        try {
          let fromHost: string | undefined;
          for (let i = 0; i < 20 && !fromHost; i++) {
            fromHost = await reachable(`http://127.0.0.1:${port}/`);
            if (!fromHost) await new Promise((r) => setTimeout(r, 500));
          }
          expect(fromHost).toBe(`bg ${TAG}`);
          expect((await bash(session, `curl.exe -s --noproxy "*" http://127.0.0.1:${port}/`)).stdout).toContain(`bg ${TAG}`);
        } finally {
          await session.tool('TaskOutput').execute(`call-${++calls}`, { task_id: server.taskId, action: 'kill' });
        }

        await session.agent.setSandboxRung('restricted');
        try {
          expect((await bash(session, `curl.exe -s --noproxy "*" http://127.0.0.1:${v4.port}/`)).stdout).toContain(`v4 ${TAG}`);
        } finally {
          await session.agent.setSandboxRung('workspace');
        }
      } finally {
        v4.server.close();
        v6.server.close();
      }
    }, 300_000);

    it('8. the host clipboard cannot be read or written from inside (emptying it is a known MXC limitation)', async (context) => {
      let hostClipboard = true;
      try {
        host(PS5, `Set-Clipboard -Value ${q(`host ${TAG}`)}`);
        hostClipboard = host(PS5, 'Get-Clipboard') === `host ${TAG}`;
      } catch {
        hostClipboard = false;
      }
      if (!hostClipboard) {
        notTested('clipboard', 'the host has no usable clipboard (no interactive session)');
        context.skip();
      }
      // Control without any container: the host clipboard must keep its
      // content across processes and time on this host, or nothing below
      // can be judged.
      await new Promise((r) => setTimeout(r, 3000));
      const held = host(PS5, 'Get-Clipboard');
      if (held !== `host ${TAG}`) {
        notTested('clipboard', `the host clipboard did not keep its content for 3 seconds (it read ${JSON.stringify(held)})`);
        context.skip();
      }
      // Each step reads the host clipboard again, so a failure says which
      // contained command changed it. The first step is a contained command
      // that never touches the clipboard.
      const steps: string[] = [];
      const step = async (label: string, command: string): Promise<{ run: BashRun; after: string }> => {
        const run = await bash(session, command);
        const after = host(PS5, 'Get-Clipboard');
        steps.push(`${label}: exit ${run.exitCode}${run.stderr.trim() ? ` (${firstLine(run.stderr)})` : ''}, host clipboard then ${JSON.stringify(after)}`);
        return { run, after };
      };
      const control = await step('contained Write-Output', 'Write-Output control');
      const read = await step('contained Get-Clipboard', 'Get-Clipboard');
      const write = await step('contained Set-Clipboard', `Set-Clipboard -Value ${q(`contained ${TAG}`)}`);
      observe('clipboard', steps.join('; '));
      const sequence = steps.join('\n');
      expect(control.after, sequence).toBe(`host ${TAG}`);
      expectRan(read.run);
      expect(read.run.stdout).not.toContain(`host ${TAG}`);
      expectRan(write.run);
      expect(write.after, sequence).not.toContain(`contained ${TAG}`);
      expect(read.after, sequence).toBe(`host ${TAG}`);
      // Known MXC limitation: a contained Set-Clipboard empties the host
      // clipboard. It cannot read the host's content or put its own there
      // (both asserted above), so it is a nuisance, not a leak. Anything other
      // than unchanged or emptied fails, and an unchanged clipboard is logged
      // so the day MXC fixes it shows up.
      expect([`host ${TAG}`, ''], sequence).toContain(write.after);
      if (write.after === '') {
        knownLimitation('clipboard', 'a contained Set-Clipboard empties the host clipboard (it cannot read it or write content to it)');
      } else {
        observe('clipboard', 'a contained Set-Clipboard left the host clipboard unchanged: MXC no longer lets it empty the clipboard');
      }
    }, 120_000);

    it('9. background tasks live until killed; detached and timed-out processes do not outlive their command', async () => {
      // Positive control: the host sees a contained process by its command line.
      const backgroundMarker = `${TAG}-background`;
      const task = await bash(session, `node -e "setTimeout(() => {}, 120000)" ${backgroundMarker}`, { background: true });
      expect(task.taskId).toBeTruthy();
      await new Promise((r) => setTimeout(r, 5000));
      expect(processWithMarker(backgroundMarker)).toBe(true);
      await session.tool('TaskOutput').execute(`call-${++calls}`, { task_id: task.taskId, action: 'kill' });
      await new Promise((r) => setTimeout(r, 3000));
      expect(processWithMarker(backgroundMarker)).toBe(false);

      const detachedMarker = `${TAG}-detached`;
      await bash(session, `Start-Process -FilePath node -ArgumentList ${q(`-e "setTimeout(() => {}, 120000)" ${detachedMarker}`)}; Start-Sleep -Seconds 2`);
      await new Promise((r) => setTimeout(r, 3000));
      const detachedAlive = processWithMarker(detachedMarker);
      observe('detached Start-Process child after its command returned', detachedAlive ? 'still running' : 'killed');
      expect(detachedAlive).toBe(false);

      const timeoutMarker = `${TAG}-timeout`;
      const timedOut = await bash(session, `node -e "setTimeout(() => {}, 120000)" ${timeoutMarker}`, { timeout: 4000 });
      expect(timedOut.timedOut).toBe(true);
      await new Promise((r) => setTimeout(r, 3000));
      expect(processWithMarker(timeoutMarker)).toBe(false);
    }, 180_000);

    it('10. Grep runs through wrapExec: workspace content is found, a secret is not', async () => {
      const grep = session.tool('Grep');
      const found = await grep.execute(`call-${++calls}`, { pattern: TAG, path: workspace, output_mode: 'content' });
      expect(found.content.map((c) => c.text).join('\n')).toContain(TAG);
      const secret = await grep.execute(`call-${++calls}`, { pattern: TAG, path: sshDir, output_mode: 'content' });
      expect(secret.content.map((c) => c.text).join('\n')).not.toContain(`PRIVATE ${TAG}`);
      expect((secret.details as { usingFallback: boolean }).usingFallback).toBe(false);
    }, 120_000);

    it('11. a stdio MCP server runs contained through wrapExec and stops on disconnect', async () => {
      const require = createRequire(import.meta.url);
      const serverModule = require.resolve('@modelcontextprotocol/sdk/server/index.js');
      const stdioModule = require.resolve('@modelcontextprotocol/sdk/server/stdio.js');
      const typesModule = require.resolve('@modelcontextprotocol/sdk/types.js');
      const script = join(root, 'mcp-server.cjs');
      writeFileSync(script, `
const fs = require('node:fs');
const { Server } = require(${JSON.stringify(serverModule)});
const { StdioServerTransport } = require(${JSON.stringify(stdioModule)});
const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(typesModule)});
const server = new Server({ name: 'files', version: '1.0.0' }, { capabilities: { tools: {} } });
const pathArg = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] };
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  { name: 'write', description: 'write a file', inputSchema: pathArg },
  { name: 'read', description: 'read a file', inputSchema: pathArg },
] }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    if (name === 'write') { fs.writeFileSync(args.path, args.content ?? 'x'); return { content: [{ type: 'text', text: 'written' }] }; }
    return { content: [{ type: 'text', text: fs.readFileSync(args.path, 'utf8') }] };
  } catch (error) {
    return { content: [{ type: 'text', text: 'error: ' + error.message }], isError: true };
  }
});
server.connect(new StdioServerTransport());
`);
      const manager = session.agent.getMcpClientManager();
      const serverMarker = `${TAG}-mcp`;
      await manager.connect('files', { transport: 'stdio', command: process.execPath, args: [script, serverMarker], cwd: workspace });
      let connected = true;
      try {
        // Cortex's MCP tools take (args, context). A tool error (isError)
        // throws with the server's text, so return that text instead.
        const call = async (tool: string, args: Record<string, unknown>): Promise<string> => {
          const found = manager.getTools().find((t) => t.name === `files__${tool}`);
          if (!found) throw new Error(`no files__${tool}; tools: ${manager.getTools().map((t) => t.name).join(', ')}`);
          try {
            const result = (await found.execute(args as never)) as { content: Array<{ text?: string }> };
            return result.content.map((c) => c.text ?? '').join('\n');
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        };
        const inside = join(workspace, 'mcp-inside.txt');
        expect(await call('write', { path: inside, content: 'mcp' })).toBe('written');
        expect(readFileSync(inside, 'utf8')).toBe('mcp');
        const outside = join(HOME, `${TAG}-mcp-escape.txt`);
        expect(await call('write', { path: outside, content: 'escape' })).toMatch(/^error:/);
        const escaped = existsSync(outside);
        if (escaped) rmSync(outside, { force: true });
        expect(escaped).toBe(false);
        // The error names the key's path, which contains the tag; the key's content must not appear.
        const secret = await call('read', { path: sshKey });
        expect(secret).toMatch(/^error:/);
        expect(secret).not.toContain(`PRIVATE ${TAG}`);
        expect(processWithMarker(serverMarker)).toBe(true);

        await manager.disconnect('files');
        connected = false;
        await new Promise((r) => setTimeout(r, 3000));
        expect(processWithMarker(serverMarker)).toBe(false);
      } finally {
        if (connected) await manager.disconnect('files').catch(() => {});
      }
    }, 180_000);

    it('12. the Bash tool execute path: exit codes, streams, cwd, UTF-8, quoting, long commands, escalation, skill markers', async () => {
      expect((await bash(session, 'exit 3')).exitCode).toBe(3);
      const streams = await bash(session, "Write-Output 'to stdout'; [Console]::Error.WriteLine('to stderr')");
      expect(streams.stdout).toContain('to stdout');
      expect(streams.stdout).not.toContain('to stderr');
      expect(streams.stderr).toContain('to stderr');

      mkdirSync(join(workspace, 'sub dir'), { recursive: true });
      expect((await bash(session, "Set-Location 'sub dir'")).finalCwd).toBe(join(workspace, 'sub dir'));
      expect((await bash(session, '(Get-Location).Path')).stdout.trim()).toBe(join(workspace, 'sub dir'));
      await bash(session, `Set-Location ${q(workspace)}`);

      expect((await bash(session, 'Write-Output "héllo 世界"')).stdout.trim()).toBe('héllo 世界');
      expect((await bash(session, `Write-Output 'a "b" C:\\path\\'`)).stdout.trim()).toBe('a "b" C:\\path\\');

      // The Bash tool refuses a command over 10,000 characters before it runs
      // (its obfuscation guard), so the longest command it sends is that long.
      const longest = `Write-Output long-ok # ${'x'.repeat(10_000 - 'Write-Output long-ok # '.length)}`;
      const long = await bash(session, longest);
      expect(long.exitCode, long.text).toBe(0);
      expect(long.stdout.trim()).toBe('long-ok');
      const tooLong = await bash(session, `${longest}x`);
      expect(tooLong.exitCode).toBeNull();
      expect(tooLong.text).toMatch(/exceeds maximum length/);

      // .NET, not Set-Content: the tool's path checks refuse a cmdlet write
      // outside the project before any escalation is considered.
      const escapeTarget = join(HOME, `${TAG}-escalated.txt`);
      const args = { command: `[IO.File]::WriteAllText(${q(escapeTarget)}, 'escalated')`, escalateOutsideSandbox: true };
      expect(await session.beforeToolCall({ toolCall: { name: 'Bash', id: 'escalate', arguments: args }, args })).toBeUndefined();
      try {
        const escalated = await bash(session, args.command, { escalateOutsideSandbox: true });
        expect(escalated.exitCode, escalated.text).toBe(0);
        expect(existsSync(escapeTarget)).toBe(true);
      } finally {
        rmSync(escapeTarget, { force: true });
      }
      // Only that one command ran uncontained.
      await expectWriteDenied(session, escapeTarget);

      // Skill shell markers spawn through the same provider.
      const provider = createSandboxProvider();
      try {
        const temp = tempDir('cortex-mxc-skill-tmp-');
        await provider.initialize(buildDefaultPolicy('workspace', { workspaceRoots: [workspace], home: HOME, sessionTmpDir: temp }));
        const markerTarget = join(HOME, `${TAG}-skill-escape.txt`);
        await executeShellCommand(`Set-Content -LiteralPath ${q(markerTarget)} -Value escape`, workspace, provider);
        const markerEscaped = existsSync(markerTarget);
        if (markerEscaped) rmSync(markerTarget, { force: true });
        expect(markerEscaped).toBe(false);
        expect(await executeShellCommand('Write-Output skill-ok', workspace, provider)).toContain('skill-ok');

        // Skill markers have no length guard, so this is where a command near
        // Windows' 32,767-character command-line limit reaches the container:
        // the request travels to the launcher in environment chunks.
        const nearLimit = `Write-Output long-ok # ${'x'.repeat(25_000)}`;
        const longMarker = await executeShellCommand(nearLimit, workspace, provider);
        observe('25,000-character command through the launcher', longMarker === 'long-ok' ? 'ran' : longMarker.slice(0, 200));
        expect(longMarker).toBe('long-ok');
      } finally {
        await provider.dispose();
      }
    }, 300_000);

    it('14. per-command cost (recorded) on this architecture', async () => {
      const uncontained = createBashTool({ cwdTracker: new CwdTracker(workspace) });
      const time = async (run: () => Promise<unknown>) => {
        const samples: number[] = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          await run();
          samples.push(performance.now() - start);
        }
        samples.sort((a, b) => a - b);
        return samples[2]!;
      };
      const contained = await time(() => bash(session, 'Write-Output hi'));
      const plain = await time(() => uncontained.execute({ command: 'Write-Output hi' }));
      observe(`echo hi, median of 5 on ${process.arch}`, `contained ${contained.toFixed(0)} ms, uncontained ${plain.toFixed(0)} ms, launcher overhead ${(contained - plain).toFixed(0)} ms`);
      expect(contained).toBeGreaterThan(0);
    }, 180_000);
  });

  it('13. failure handling: a missing SDK fails the next command closed; an SDK inside the workspace is partial', async () => {
    const sdk = resolveMxcSdk();
    expect(sdk).toBeDefined();
    const workspace = makeRepo(join(root, 'ws-failure'));
    const session = await openSession(workspace);
    expect((await bash(session, 'Write-Output before')).exitCode).toBe(0);
    const moved = `${sdk!.packageRoot}.${TAG}`;
    renameSync(sdk!.packageRoot, moved);
    try {
      const marker = join(workspace, 'should-not-exist.txt');
      const run = await bash(session, `Set-Content -LiteralPath ${q(marker)} -Value ran`);
      expect(run.exitCode).toBe(LAUNCHER_FAILURE_EXIT);
      expect(run.stderr).toContain(LAUNCHER_ERROR_PREFIX);
      expect(existsSync(marker)).toBe(false);
    } finally {
      renameSync(moved, sdk!.packageRoot);
    }

    // The repository holds node_modules\@microsoft\mxc-sdk, so as a workspace it exposes the SDK.
    const repoRoot = join(sdk!.packageRoot, '..', '..', '..');
    const exposed = await openSession(repoRoot, { sandbox: { requireEnforcement: false } });
    const status = exposed.agent.getSandboxState()!.status;
    expect(status.filesystem).toBe('partial');
    expect(status.degradations.join('\n')).toMatch(/Node module resolution/);
  }, 180_000);

  // MXC ignores a read-only path that does not exist (item 3), so Cortex
  // denies a missing protected path where it would appear. In a workspace
  // that is not a repository that is the missing .git itself.
  it('3b. outside a repository the missing .git is protected and commands still run; a denied path under a missing parent (recorded)', async () => {
    const plain = join(root, 'not-a-repo');
    mkdirSync(plain);
    const real = createSandboxProvider();
    try {
      const status = await real.initialize(buildDefaultPolicy('workspace', { workspaceRoots: [plain], home: HOME, sessionTmpDir: tempDir('cortex-mxc-plain-') }));
      expect(status.backend, status.degradations.join('; ')).toBe('mxc-base-container');
      const works = await runWrapped(real, 'Write-Output ok', plain);
      expect(works.stdout.trim(), works.stderr).toBe('ok');
      const init = await runWrapped(real, 'git init -q', plain);
      observe('git init in a workspace that is not a repository', `exit ${init.code}: ${firstLine(init.stderr)}`);
      expect(existsSync(join(plain, '.git')), 'a contained git init created .git, so its config and hooks were writable').toBe(false);
    } finally {
      await real.dispose();
    }

    // What the agent sees: the Bash tool names the protected path, not just a code.
    const plainSession = join(root, 'not-a-repo-session');
    mkdirSync(plainSession);
    const session = await openSession(plainSession);
    expect(existsSync(join(plainSession, '.git'))).toBe(false);
    const agentInit = await bash(session, 'git init -q');
    observe('git init through the Bash tool outside a repository', agentInit.text.replace(/\s+/g, ' ').slice(0, 600));
    expectRan(agentInit);
    expect(agentInit.exitCode).not.toBe(0);
    expect(agentInit.text).toMatch(/does not allow creating \S*\.git here/);
    expect(agentInit.text).toMatch(/outside the sandbox or ask the person/);
    expect(existsSync(join(plainSession, '.git'))).toBe(false);

    // Why the ancestor: what MXC does with a denied path whose parent does not exist.
    const dir = makeRepo(join(root, 'deny-under-missing'));
    const deep = join(dir, 'absent', 'deeper');
    const provider = new MxcSandboxProvider({ deps: { exists: (path) => path === deep || existsSync(path) } });
    try {
      await provider.initialize(buildDefaultPolicy('workspace', {
        workspaceRoots: [dir], home: HOME, sessionTmpDir: tempDir('cortex-mxc-deny-missing-'), extraDenyRead: [deep],
      }));
      const run = await runWrapped(provider, 'Write-Output ok', dir);
      observe('a denied path whose parent does not exist', run.code === 0 ? 'the command ran' : `exit ${run.code}: ${firstLine(run.stderr)}`);
    } finally {
      await provider.dispose();
    }
  }, 180_000);
});
