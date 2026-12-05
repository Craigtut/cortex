/**
 * Inspector test harness for end-to-end tests: a fake hub wired to the real
 * probe singleton (reset with temp paths), plus a cleanup registry.
 */
import { afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectorProbe } from '../../src/inspector/probe.js';
import { inspectorPaths, writeInspectorConfig, writeInspectorKey } from '../../src/inspector/key-file.js';
import { TOOL_NAMES } from '../../src/tools/index.js';
import { startFakeHub, type FakeHub } from './inspector-hub.js';

const cleanup: Array<() => Promise<void> | void> = [];

/** Register the cleanup hook; call once at the top of a test file. */
export function useInspectorCleanup(): (fn: () => Promise<void> | void) => void {
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    inspectorProbe.resetForTesting();
  });
  return (fn) => cleanup.push(fn);
}

/** A fake hub the probe dials, not yet attached. */
export async function inspectorHub(appName = 'inspector-test'): Promise<FakeHub> {
  const paths = inspectorPaths(mkdtempSync(join(tmpdir(), 'cortex-inspector-')));
  const hub = await startFakeHub(writeInspectorKey(paths));
  writeInspectorConfig(paths, { port: hub.port });
  cleanup.push(() => hub.close());
  inspectorProbe.resetForTesting({ paths, env: {}, appName, connection: { dialIntervalMs: 20, maxBackoffMs: 40 } });
  return hub;
}

/** Enable capture once the app has dialed in. */
export async function attachHub(hub: FakeHub): Promise<void> {
  await hub.waitFor(() => hub.hello() !== undefined);
  hub.command('enable');
  await hub.waitFor(() => inspectorProbe.isAttached);
}

/** AgentLoop options for a bare test loop: no built-in tools. */
export const bareLoopOptions = {
  workingDirectory: process.cwd(),
  initialBasePrompt: 'You are a test agent.',
  disableTools: Object.values(TOOL_NAMES),
  enableSubAgentTool: false,
  enableLoadSkillTool: false,
};
