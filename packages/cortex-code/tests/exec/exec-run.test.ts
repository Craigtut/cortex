/**
 * `cortex exec` end to end, short of a provider: the real collaborators, the
 * real agent assembly, the real CortexAgent, with scripted pi agents under
 * each loop. What these pin down:
 *
 * - the JSONL record: exec.started first, the session stream between,
 *   exec.completed last, nothing else on stdout;
 * - plain mode: the answer alone on stdout;
 * - in duplex the run ends at the relayed result, not the acknowledgment;
 * - with no one to ask, a call that needs approval is blocked with a reason
 *   the model can act on, and bypass lets it run;
 * - the session is saved like any other and --resume continues it;
 * - a signal aborts, saves, and still writes exec.completed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function currentHome(): string {
  const g = globalThis as { __execRunHome?: string };
  if (!g.__execRunHome) {
    g.__execRunHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-run-home-'));
  }
  return g.__execRunHome;
}
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => currentHome() };
});

import { CortexAgent, ProviderManager, type CortexAgentConfig, type SandboxStatus, type SessionStreamEvent } from '@animus-labs/cortex';
import { SessionSandbox } from '../../src/session/sandbox-state.js';
import { CredentialStore } from '../../src/config/credentials.js';
import type { ExecArgs } from '../../src/exec/args.js';
import type { ExecLaunch } from '../../src/exec/launch.js';
import type { ExecClassifierEvent, ExecCompletedEvent, ExecStartedEvent, OutputStream } from '../../src/exec/output.js';
import { runExec, runLaunch, type SignalSource } from '../../src/exec/run.js';
import { UNATTENDED_BLOCK_REASON } from '../../src/permissions/prompt-broker.js';
import { BUILD_MODE } from '../../src/modes/build.js';
import { listSessions } from '../../src/persistence/sessions.js';
import {
  installScriptedLoops,
  makeSession,
  testModel,
  waitUntil,
  type ScriptedPi,
  type ScriptedTurn,
} from '../helpers/duplex-harness.js';

// The build mode's slots (setup writes into them) with a short prompt.
const TEST_MODE = { ...BUILD_MODE, systemPrompt: 'Test base prompt' };

let cwd: string;

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-run-ws-')));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

interface FakeStream extends OutputStream {
  text: () => string;
}

function fakeStream(isTTY = false): FakeStream {
  const chunks: string[] = [];
  return {
    isTTY,
    write: (chunk: string) => { chunks.push(chunk); return true; },
    text: () => chunks.join(''),
  };
}

function execArgs(overrides: Partial<ExecArgs> = {}): ExecArgs {
  return {
    prompt: undefined,
    json: true,
    output: undefined,
    model: undefined,
    provider: undefined,
    effort: undefined,
    duplex: undefined,
    permissionMode: undefined,
    // No sandbox runtime in unit tests; the rung override is what turns it off.
    sandbox: 'off',
    noWebFetch: false,
    maxCostUsd: undefined,
    resume: undefined,
    continueLast: false,
    cd: undefined,
    includeReasoning: false,
    ...overrides,
  };
}

function launchFor(prompt: string, args: Partial<ExecArgs> = {}, resumeSessionId?: string): ExecLaunch {
  const credentialStore = new CredentialStore();
  return {
    args: execArgs(args),
    cwd,
    prompt,
    config: {} as never,
    credentialStore,
    providerManager: new ProviderManager({ credentials: credentialStore }),
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-20250514',
    model: testModel(),
    effort: 'medium',
    utilityModelId: undefined,
    resumeSessionId,
  };
}

/** Script each loop as create() builds it, by loop path. */
function scriptLoops(scripts: Record<string, ScriptedTurn[]>, setup?: (loopPath: string, pi: ScriptedPi) => void): Map<string, ScriptedPi> {
  const pis = new Map<string, ScriptedPi>();
  installScriptedLoops((loopPath, _loop, pi) => {
    pi.script = [...(scripts[loopPath] ?? [])];
    pi.gateTools = true;
    setup?.(loopPath, pi);
    pis.set(loopPath, pi);
  });
  return pis;
}

type Line = SessionStreamEvent | ExecStartedEvent | ExecCompletedEvent;

function jsonLines(stdout: FakeStream): Line[] {
  return stdout.text().split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as Line);
}

function ofType<T extends Line['type']>(lines: Line[], type: T): Array<Extract<Line, { type: T }>> {
  return lines.filter((line): line is Extract<Line, { type: T }> => line.type === type);
}

async function run(launch: ExecLaunch, extra: {
  signals?: SignalSource;
  stdout?: FakeStream;
  stderr?: FakeStream;
  bypassRefusal?: () => Promise<string | null>;
} = {}) {
  const stdout = extra.stdout ?? fakeStream();
  const stderr = extra.stderr ?? fakeStream();
  const code = await runLaunch(launch, {
    version: '9.9.9',
    cwd,
    stdin: { isTTY: true, async *[Symbol.asyncIterator]() {} },
    stdout,
    stderr,
    mode: TEST_MODE,
    signals: extra.signals ?? new EventEmitter(),
    abortGraceMs: 500,
    // Whoever runs the suite, bypass is allowed unless a test says otherwise.
    bypassRefusal: extra.bypassRefusal ?? (async () => null),
  });
  return { code, stdout, stderr };
}

describe('cortex exec: passthrough', () => {
  it('writes the run as JSONL: exec.started, the session stream, exec.completed', async () => {
    scriptLoops({ main: [{ text: 'Fixed it.' }] });
    const { code, stdout, stderr } = await run(launchFor('fix the test'));

    expect(stderr.text()).toBe('');
    expect(code).toBe(0);
    const lines = jsonLines(stdout);
    expect(lines[0]!.type).toBe('exec.started');
    expect(lines[1]!.type).toBe('session.opened');
    expect(lines.at(-2)!.type).toBe('settled');
    expect(lines.at(-1)!.type).toBe('exec.completed');

    const started = lines[0] as ExecStartedEvent;
    expect(started).toMatchObject({ cliVersion: '9.9.9', cwd, resumed: false, permissions: 'ask', maxCostUsd: null });
    expect(started.sandbox.rung).toBe('off');

    const completed = lines.at(-1) as ExecCompletedEvent;
    expect(completed).toMatchObject({ status: 'completed', exitCode: 0, finalReply: 'Fixed it.' });
    expect(completed.usage?.total.turns).toBe(1);

    // The session is an ordinary saved session, listed for its directory.
    const saved = await listSessions();
    expect(saved.find((session) => session.id === started.sessionId)?.cwd).toBe(cwd);
  });

  it('puts only the answer on stdout in plain mode, and progress on stderr', async () => {
    scriptLoops({ main: [{ text: 'Looking.', calls: [{ name: 'NoSuchTool', args: { path: 'a.ts' } }] }, { text: 'The answer is 42.' }] });
    const { code, stdout, stderr } = await run(launchFor('what is it?', { json: false }));

    expect(code).toBe(0);
    expect(stdout.text()).toBe('The answer is 42.\n');
    expect(stderr.text()).toContain('Looking.');
    expect(stderr.text()).toContain('> NoSuchTool a.ts');
    expect(stderr.text()).toMatch(/completed in \d+\.\ds, 2 turns, \$/);
  });

  it('blocks a call that needs approval, telling the model why, and runs it in bypass', async () => {
    const target = path.join(cwd, 'out.txt');
    const writeCall: ScriptedTurn = { text: '', calls: [{ name: 'Write', args: { file_path: target, content: 'hello' } }] };

    scriptLoops({ main: [writeCall, { text: 'Tried.' }] });
    const denied = await run(launchFor('write the file'));
    expect(denied.code).toBe(0);
    const end = ofType(jsonLines(denied.stdout), 'tool.call_end').find((event) => event.toolName === 'Write')!;
    expect(end.isError).toBe(true);
    expect(end.output).toContain(UNATTENDED_BLOCK_REASON);
    expect(fs.existsSync(target)).toBe(false);

    vi.restoreAllMocks();
    scriptLoops({ main: [writeCall, { text: 'Wrote it.' }] });
    const allowed = await run(launchFor('write the file', { permissionMode: 'bypass' }));
    expect(allowed.code).toBe(0);
    expect((jsonLines(allowed.stdout)[0] as ExecStartedEvent).permissions).toBe('bypass');
    // Bypass is announced on stderr; the run in ask above said nothing of the kind.
    expect(allowed.stderr.text()).toContain('Permission mode: bypass');
    expect(denied.stderr.text()).not.toContain('Permission mode: bypass');
    expect(fs.readFileSync(target, 'utf8')).toBe('hello');
  });

  it('continues a saved session with --resume', async () => {
    scriptLoops({ main: [{ text: 'First answer.' }] });
    const first = await run(launchFor('remember the word teal'));
    const sessionId = (jsonLines(first.stdout)[0] as ExecStartedEvent).sessionId;

    vi.restoreAllMocks();
    // What the model has in context when the new prompt arrives.
    let contextAtPrompt = '';
    scriptLoops({ main: [{ text: 'It was teal.' }] }, (_path, pi) => {
      const prompt = pi.prompt.bind(pi);
      pi.prompt = async (input: unknown) => {
        contextAtPrompt = JSON.stringify(pi.state.messages);
        return prompt(input);
      };
    });
    const second = await run(launchFor('what was the word?', {}, sessionId));

    expect(second.code).toBe(0);
    const lines = jsonLines(second.stdout);
    const started = lines[0] as ExecStartedEvent;
    expect(started).toMatchObject({ sessionId, resumed: true });
    expect(lines[1]).toMatchObject({ type: 'session.opened', sessionId });
    expect(contextAtPrompt).toContain('remember the word teal');
    expect(contextAtPrompt).toContain('First answer.');
    expect((jsonLines(second.stdout).at(-1) as ExecCompletedEvent).finalReply).toBe('It was teal.');
  });

  it('aborts on SIGTERM, saves, and still reports', async () => {
    const signals = new EventEmitter();
    const pis = scriptLoops({ main: [{ text: 'never said' }] }, (_path, pi) => { pi.hold = true; });
    const running = run(launchFor('a long task'), { signals });
    await waitUntil(() => pis.get('main')?.running === true, 3000, 'run started');

    signals.emit('SIGTERM');
    const { code, stdout } = await running;

    expect(code).toBe(143);
    const lines = jsonLines(stdout);
    const completed = lines.at(-1) as ExecCompletedEvent;
    expect(completed).toMatchObject({ type: 'exec.completed', status: 'aborted', exitCode: 143 });
    const sessionId = (lines[0] as ExecStartedEvent).sessionId;
    expect((await listSessions()).some((session) => session.id === sessionId)).toBe(true);
  });
});

describe('cortex exec: permission modes', () => {
  const enforcing: SandboxStatus = { filesystem: 'enforced', network: 'enforced', backend: 'seatbelt', degradations: [] };
  /** A Bash call the classifier is asked about. It is always blocked here, so it never runs. */
  const bashCall = (n: number): ScriptedTurn => ({ text: '', calls: [{ name: 'Bash', args: { command: `touch made-${n}.txt`, description: 'make a file' } }] });

  it('runs in ask with the sandbox off, and in auto when the sandbox is enforcing or auto is asked for', async () => {
    scriptLoops({ main: [{ text: 'ok' }] });
    const off = await run(launchFor('hello'));
    expect((jsonLines(off.stdout)[0] as ExecStartedEvent).permissions).toBe('ask');

    vi.restoreAllMocks();
    scriptLoops({ main: [{ text: 'ok' }] });
    const asked = await run(launchFor('hello', { permissionMode: 'auto' }));
    expect((jsonLines(asked.stdout)[0] as ExecStartedEvent).permissions).toBe('auto');

    vi.restoreAllMocks();
    scriptLoops({ main: [{ text: 'ok' }] });
    vi.spyOn(SessionSandbox.prototype, 'getStatus').mockReturnValue(enforcing);
    const contained = await run(launchFor('hello'));
    expect((jsonLines(contained.stdout)[0] as ExecStartedEvent).permissions).toBe('auto');
  });

  it('never takes bypass from config, and says so on stderr', async () => {
    scriptLoops({ main: [{ text: 'ok' }] });
    const launch = { ...launchFor('hello'), config: { permissions: { defaultMode: 'bypass' } } as never };
    const { code, stdout, stderr } = await run(launch);
    expect(code).toBe(0);
    expect((jsonLines(stdout)[0] as ExecStartedEvent).permissions).toBe('ask');
    expect(stderr.text()).toContain('Ignoring permissions.defaultMode "bypass"');
  });

  it('refuses to start in bypass when the root check says no, before anything runs', async () => {
    const pis = scriptLoops({ main: [{ text: 'never said' }] });
    const { code, stdout, stderr } = await run(launchFor('hello', { permissionMode: 'bypass' }), {
      bypassRefusal: async () => 'Refusing to bypass permissions as root outside a container.',
    });
    expect(code).toBe(2);
    expect(stdout.text()).toBe('');
    expect(stderr.text()).toContain('as root outside a container');
    expect(pis.size).toBe(0);
  });

  it('records every classifier outcome, and stops at the block limit with exit code 3', async () => {
    scriptLoops({ main: [bashCall(1), bashCall(2), bashCall(3), bashCall(4), { text: 'Gave up.' }] });
    const classifierCalls = vi.spyOn(CortexAgent.prototype, 'utilityComplete').mockResolvedValue('BLOCK: not what the person asked for');

    const { code, stdout, stderr } = await run(launchFor('tidy up', { permissionMode: 'auto' }));

    expect(classifierCalls).toHaveBeenCalled();
    expect(code).toBe(3);
    const lines = jsonLines(stdout);
    const judged = lines.filter((line) => (line.type as string) === 'exec.classifier') as unknown as ExecClassifierEvent[];
    expect(judged).toHaveLength(3);
    for (const event of judged) {
      expect(event).toMatchObject({ v: 1, tool: 'Bash', verdict: 'block', detail: 'not what the person asked for' });
    }
    expect(lines.at(-1)).toMatchObject({
      type: 'exec.completed',
      status: 'blocked',
      exitCode: 3,
      error: { category: 'classifier_block_limit', message: 'The safety classifier blocked 3 actions in a row' },
    });
    expect(stderr.text()).toContain('blocked 3 actions in a row, stopping');
    for (const n of [1, 2, 3, 4]) expect(fs.existsSync(path.join(cwd, `made-${n}.txt`))).toBe(false);
  });

  it('shows classifier blocks on stderr in plain mode', async () => {
    scriptLoops({ main: [bashCall(1), { text: 'Could not.' }] });
    vi.spyOn(CortexAgent.prototype, 'utilityComplete').mockResolvedValue('BLOCK: not what the person asked for');
    const { code, stdout, stderr } = await run(launchFor('tidy up', { permissionMode: 'auto', json: false }));
    expect(code).toBe(0);
    expect(stdout.text()).toBe('Could not.\n');
    expect(stderr.text()).toContain('classifier blocked Bash: not what the person asked for');
  });
});

describe('cortex exec: the agent it builds', () => {
  it.each([false, true])('offers WebFetch unless opted out (duplex=%s)', async (duplex) => {
    for (const noWebFetch of [false, true]) {
      const pis = scriptLoops({ main: [{ text: 'ok' }], talker: [{ text: 'ok' }] });
      const { code, stderr } = await run(launchFor('hello', { duplex, noWebFetch }));
      expect(code, stderr.text()).toBe(0);
      const tools = pis.get(duplex ? 'reasoner' : 'main')!.state.tools as { name: string }[];
      const names = tools.map((tool) => tool.name);
      expect(names.includes('WebFetch')).toBe(!noWebFetch);
      expect(names).toContain('Bash');
    }
  });

  it('hands CortexAgent.create the config the interactive session builds', async () => {
    scriptLoops({ main: [{ text: 'ok' }] });
    const configs: CortexAgentConfig[] = [];
    const create = CortexAgent.create.bind(CortexAgent);
    vi.spyOn(CortexAgent, 'create').mockImplementation(async (config) => {
      configs.push(config);
      return create(config);
    });
    const { code, stdout } = await run(launchFor('hello'));
    expect(code).toBe(0);
    const [started] = ofType(jsonLines(stdout), 'exec.started');
    expect(started!.sessionId).toEqual(expect.any(String));

    const { internals } = makeSession(cwd, {
      config: {},
      mode: TEST_MODE,
      model: testModel(),
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-20250514',
      resumeSessionId: started!.sessionId,
    });
    // Functions are per-instance closures; everything else must match.
    const plain = (config: CortexAgentConfig): unknown =>
      JSON.parse(JSON.stringify(config, (key, value: unknown) =>
        typeof value === 'function' || key === 'logger' ? undefined : value));
    expect(configs).toHaveLength(1);
    expect(plain(configs[0]!)).toEqual(plain(internals.buildAgentConfig()));
    // And the same hooks are present, not just the same data.
    const hooks = (config: CortexAgentConfig) => Object.entries(config)
      .filter(([, value]) => typeof value === 'function').map(([key]) => key).sort();
    expect(hooks(configs[0]!)).toEqual(hooks(internals.buildAgentConfig()));
  });
});

describe('cortex exec: failures', () => {
  it('fails the run on a fatal provider error', async () => {
    scriptLoops({}, (_path, pi) => {
      pi.prompt = async () => { throw new Error('401 Unauthorized: invalid x-api-key'); };
    });
    const { code, stdout } = await run(launchFor('anything'));

    expect(code).toBe(1);
    const completed = jsonLines(stdout).at(-1) as ExecCompletedEvent;
    expect(completed).toMatchObject({ type: 'exec.completed', status: 'failed', exitCode: 1 });
    expect(completed.error?.message).toContain('401');
  });
});

describe('cortex exec: cost cap', () => {
  it('fails the run when --max-cost is reached', async () => {
    // Each scripted turn costs $0.001; the cap trips on the first.
    scriptLoops({ main: [
      { text: '', calls: [{ name: 'NoSuchTool', args: {} }] },
      { text: '', calls: [{ name: 'NoSuchTool', args: {} }] },
      { text: 'never reached' },
    ] });
    const { code, stdout } = await run(launchFor('spend', { maxCostUsd: 0.0005 }));

    expect(code).toBe(1);
    const lines = jsonLines(stdout);
    expect((lines[0] as ExecStartedEvent).maxCostUsd).toBe(0.0005);
    const completed = lines.at(-1) as ExecCompletedEvent;
    expect(completed).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(completed.error?.category).toBe('budget');
  });
});

describe('cortex exec: duplex', () => {
  it('ends at the relayed result, after the acknowledgment', async () => {
    scriptLoops({
      talker: [
        { text: 'On it.', calls: [{ name: 'spawn_task', args: { instructions: 'fix the test' } }] },
        { text: 'Done: the fixture was stale.' },
      ],
      reasoner: [
        { text: '', calls: [{ name: 'Deliver', args: { content: 'Fixed: stale fixture.', wake: 'interrupt' } }] },
      ],
    }, (_path, pi) => { pi.defaultText = ''; });
    const { code, stdout } = await run(launchFor('the test is failing', { duplex: true }));

    expect(code).toBe(0);
    const lines = jsonLines(stdout);
    const opened = ofType(lines, 'session.opened')[0]!;
    expect(opened.mode).toBe('duplex');

    const replies = ofType(lines, 'log.entry').filter((line) => line.entry.type === 'reply').map((line) => line.entry.content);
    expect(replies).toEqual(['On it.', 'Done: the fixture was stale.']);
    const completed = lines.at(-1) as ExecCompletedEvent;
    expect(completed.finalReply).toBe('Done: the fixture was stale.');
    expect(ofType(lines, 'settled')).toHaveLength(1);
  });
});

describe('cortex exec: usage errors', () => {
  async function execWith(argv: string[], stdinIsTTY = true) {
    const stdout = fakeStream();
    const stderr = fakeStream();
    const code = await runExec(argv, {
      version: '9.9.9',
      cwd,
      stdin: { isTTY: stdinIsTTY, async *[Symbol.asyncIterator]() {} },
      stdout,
      stderr,
      signals: new EventEmitter(),
    });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  }

  it('exits 2 with no prompt and a terminal on stdin, without waiting', async () => {
    const result = await execWith([]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('No prompt');
    expect(result.stdout).toBe('');
  });

  it('exits 2 on an unknown flag', async () => {
    const result = await execWith(['--frobnicate', 'hi']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Unknown option: --frobnicate');
  });

  it('exits 2 when no provider is configured, rather than starting setup', async () => {
    const result = await execWith(['hello']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('No provider configured');
  });

  it('exits 2 for a working directory that does not exist', async () => {
    const result = await execWith(['-C', path.join(cwd, 'missing'), 'hello']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Not a directory');
  });
});
