/**
 * MCP elicitation in `cortex exec`: nobody can answer, so exec registers no
 * elicitation handler. Servers are told this client cannot elicit (the
 * capability is not declared at handshake) and use their own fallbacks.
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

import { CortexAgent, ProviderManager } from '@animus-labs/cortex';
import { CredentialStore } from '../../src/config/credentials.js';
import type { ExecArgs } from '../../src/exec/args.js';
import type { ExecLaunch } from '../../src/exec/launch.js';
import type { OutputStream } from '../../src/exec/output.js';
import { runLaunch } from '../../src/exec/run.js';
import { BUILD_MODE } from '../../src/modes/build.js';
import { installScriptedLoops, testModel } from '../helpers/duplex-harness.js';

function fakeStream(): OutputStream & { text: () => string } {
  const chunks: string[] = [];
  return {
    isTTY: false,
    write: (chunk: string) => { chunks.push(chunk); return true; },
    text: () => chunks.join(''),
  };
}

describe('cortex exec: elicitation', () => {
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
        duplex: undefined, permissionMode: undefined, sandbox: 'off', noWebFetch: false, maxCostUsd: undefined, resume: undefined, continueLast: false,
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

  it('registers no elicitation handler, so servers see no elicitation capability', async () => {
    installScriptedLoops((_loopPath, _loop, pi) => {
      pi.script = [{ text: 'Done.' }];
    });
    const setHandler = vi.spyOn(CortexAgent.prototype, 'setMcpElicitationHandler');

    const stdout = fakeStream();
    const stderr = fakeStream();
    const code = await runLaunch(launchFor('link the repo', { permissionMode: 'bypass' }), {
      version: '9.9.9',
      cwd,
      stdin: { isTTY: true, async *[Symbol.asyncIterator]() {} },
      stdout,
      stderr,
      mode: { ...BUILD_MODE, systemPrompt: 'Test base prompt' },
      signals: new EventEmitter(),
      abortGraceMs: 500,
      bypassRefusal: async () => null,
    });

    expect(code, stderr.text()).toBe(0);
    expect(setHandler).not.toHaveBeenCalled();
    const types = stdout.text().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { type: string }).type);
    expect(types[0]).toBe('exec.started');
    expect(types.at(-1)).toBe('exec.completed');
  });
});
