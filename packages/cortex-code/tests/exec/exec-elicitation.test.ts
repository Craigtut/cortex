/**
 * MCP elicitation in `cortex exec`: nobody can answer, so a request is
 * declined, and the decline is visible in the output (a JSONL event, or a
 * stderr line in plain mode), never silent. The handler is registered before
 * any MCP server connects, since the capability is declared at handshake.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function currentHome(): string {
  const g = globalThis as { __execElicitHome?: string };
  if (!g.__execElicitHome) {
    g.__execElicitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-elicit-home-'));
  }
  return g.__execElicitHome;
}
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => currentHome() };
});

import {
  CortexAgent,
  ProviderManager,
  type McpElicitationHandler,
  type McpElicitationRequest,
} from '@animus-labs/cortex';
import { CredentialStore } from '../../src/config/credentials.js';
import type { ExecArgs } from '../../src/exec/args.js';
import type { ExecLaunch } from '../../src/exec/launch.js';
import { createJsonSink, createPlainSink, type OutputStream } from '../../src/exec/output.js';
import { runLaunch } from '../../src/exec/run.js';
import { BUILD_MODE } from '../../src/modes/build.js';
import { ProjectTrustGates } from '../../src/session/trust-gates.js';
import { TurnRunner } from '../../src/session/turn-runner.js';
import { installScriptedLoops, testModel } from '../helpers/duplex-harness.js';

interface FakeStream extends OutputStream {
  text: () => string;
}

function fakeStream(): FakeStream {
  const chunks: string[] = [];
  return {
    isTTY: false,
    write: (chunk: string) => { chunks.push(chunk); return true; },
    text: () => chunks.join(''),
  };
}

const info = { serverName: 'github', mode: 'form' as const, message: 'Which repository?' };

describe('exec sinks: elicitation declined', () => {
  it('writes an exec.elicitation_declined line in JSON mode', () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    createJsonSink({ stdout, stderr }).elicitationDeclined(info);

    const line = JSON.parse(stdout.text()) as Record<string, unknown>;
    expect(line).toMatchObject({ v: 1, type: 'exec.elicitation_declined', serverName: 'github', mode: 'form', message: 'Which repository?' });
    expect(typeof line['ts']).toBe('number');
    expect(stderr.text()).toBe('');
  });

  it('writes a progress line on stderr in plain mode, leaving stdout for the answer', () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    createPlainSink({ stdout, stderr }).elicitationDeclined({ ...info, mode: 'url', message: 'Sign\nin' });

    expect(stdout.text()).toBe('');
    expect(stderr.text()).toBe('mcp: "github" asked to open a URL and was declined (no one to answer): Sign in\n');
  });
});

describe('cortex exec: elicitation end to end', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'exec-elicit-ws-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function launchFor(prompt: string, args: Partial<ExecArgs>): ExecLaunch {
    const credentialStore = new CredentialStore();
    return {
      args: {
        prompt: undefined, json: true, output: undefined, model: undefined, provider: undefined, effort: undefined,
        duplex: undefined, yolo: false, sandbox: 'off', maxCostUsd: undefined, resume: undefined, continueLast: false,
        cd: undefined, includeReasoning: false, ...args,
      },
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
      resumeSessionId: undefined,
    };
  }

  /** Run exec, having a server elicit once the prompt is submitted. */
  async function runWithElicitation(args: Partial<ExecArgs>) {
    installScriptedLoops((_loopPath, _loop, pi) => {
      pi.script = [{ text: 'Done.' }];
    });
    const order: string[] = [];
    let handler: McpElicitationHandler | undefined;
    const setHandler = CortexAgent.prototype.setMcpElicitationHandler;
    vi.spyOn(CortexAgent.prototype, 'setMcpElicitationHandler').mockImplementation(function (this: CortexAgent, h) {
      order.push('setMcpElicitationHandler');
      handler = h;
      setHandler.call(this, h);
    });
    vi.spyOn(ProjectTrustGates.prototype, 'connectMcpServers').mockImplementation(async () => {
      order.push('connectMcpServers');
    });
    let answer: unknown;
    const submit = TurnRunner.prototype.submit;
    vi.spyOn(TurnRunner.prototype, 'submit').mockImplementation(async function (this: TurnRunner, text) {
      const request: McpElicitationRequest = {
        mode: 'form',
        serverName: 'github',
        message: 'Which repository?',
        requestedSchema: { type: 'object', properties: { repo: { type: 'string' } } },
        signal: new AbortController().signal,
      };
      answer = await handler!(request);
      return submit.call(this, text);
    });

    const stdout = fakeStream();
    const stderr = fakeStream();
    const code = await runLaunch(launchFor('link the repo', args), {
      version: '9.9.9',
      cwd,
      stdin: { isTTY: true, async *[Symbol.asyncIterator]() {} },
      stdout,
      stderr,
      mode: { ...BUILD_MODE, systemPrompt: 'Test base prompt' },
      signals: new EventEmitter(),
      abortGraceMs: 500,
    });
    return { code, stdout, stderr, order, answer };
  }

  it('registers the handler before MCP servers connect, declines, and reports it in the JSONL', async () => {
    const { code, stdout, order, answer } = await runWithElicitation({ yolo: true });

    expect(code).toBe(0);
    expect(order).toEqual(['setMcpElicitationHandler', 'connectMcpServers']);
    // Even --yolo cannot fill in a form for the user.
    expect(answer).toEqual({ action: 'decline' });
    const lines = stdout.text().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string });
    const types = lines.map((l) => l.type);
    expect(types[0]).toBe('exec.started');
    expect(types).toContain('exec.elicitation_declined');
    expect(types.at(-1)).toBe('exec.completed');
    expect(lines.find((l) => l.type === 'exec.elicitation_declined')).toMatchObject({ serverName: 'github', mode: 'form' });
  });

  it('says so on stderr in plain mode', async () => {
    const { code, stdout, stderr } = await runWithElicitation({ json: false });

    expect(code).toBe(0);
    expect(stdout.text()).toBe('Done.\n');
    expect(stderr.text()).toContain('mcp: "github" asked for input and was declined (no one to answer): Which repository?');
  });
});
