import { describe, expect, it, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectorPaths, writeInspectorConfig, writeInspectorKey } from '../../../src/inspector/key-file.js';
import { startFakeHub } from '../../helpers/inspector-hub.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const VITE_NODE = resolve(ROOT, '../../node_modules/.bin/vite-node');
const CHILD = resolve(ROOT, 'tests/helpers/inspector-keepalive-child.ts');

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

interface ChildRun { stdout: string; exited: Promise<number | null>; kill(): void }

function runChild(args: string[]): ChildRun {
  const child = spawn(VITE_NODE, [CHILD, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { stdout: '', exited: new Promise<number | null>((done) => child.on('exit', (code) => done(code))), kill: () => { child.kill('SIGKILL'); } };
  child.stdout.on('data', (chunk: Buffer) => { run.stdout += chunk.toString(); });
  cleanup.push(() => run.kill());
  return run;
}

/** Resolves with the exit code, or 'still running' once `ms` pass. */
function exitWithin(run: ChildRun, ms: number): Promise<number | null | 'still running'> {
  return Promise.race([run.exited, new Promise<'still running'>((done) => setTimeout(() => done('still running'), ms))]);
}

describe('probe keep-alive', () => {
  it('lets a process exit while attached to a hub, with the connection open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-keepalive-'));
    const paths = inspectorPaths(dir);
    const hub = await startFakeHub(writeInspectorKey(paths));
    cleanup.push(() => hub.close());
    writeInspectorConfig(paths, { port: hub.port });

    const run = runChild([dir, 'attach']);
    await hub.waitFor(() => hub.hello() !== undefined, 20_000);
    hub.command('enable');
    // Precondition: the child attached over a live connection before its script ended.
    await hub.waitFor(() => run.stdout.includes('READY'), 20_000);
    expect(run.stdout).toContain('READY connected');
    expect(await exitWithin(run, 10_000)).toBe(0);
  }, 40_000);

  it('lets a dormant, recording process exit with its dial timer and recording live', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cortex-keepalive-'));
    const paths = inspectorPaths(dir);
    // A key with no hub behind it: the probe keeps dialing.
    writeInspectorKey(paths);
    writeInspectorConfig(paths, { port: 1 });
    const recordings = mkdtempSync(join(tmpdir(), 'cortex-keepalive-rec-'));

    const run = runChild([dir, 'dormant', recordings]);
    await new Promise<void>((done) => {
      const poll = setInterval(() => { if (run.stdout.includes('READY')) { clearInterval(poll); done(); } }, 20);
    });
    // Precondition: dialing and recording were both live when the script ended.
    expect(run.stdout).toMatch(/READY (idle|connecting) \S*cortex-keepalive-rec-/);
    expect(await exitWithin(run, 10_000)).toBe(0);
  }, 40_000);
});
