#!/usr/bin/env node
/**
 * `cortex-inspector`: start the hub, import recordings, mint UI links.
 * Reference: docs/inspector/architecture.md (Hub, Commands).
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectorPaths, readInspectorConfig, writeInspectorKey, INSPECTOR_DEFAULT_PORT } from '@animus-labs/cortex/inspector';
import { applyRetention, pruneRecordings, DEFAULT_RETENTION, type PruneResult, type RetentionPolicy } from './store/retention.js';
import { startHub } from './hub.js';
import { requestLink, requestPrune } from './running-hub.js';
import { importRecording } from './recording/import.js';
import { Store } from './store/store.js';
import { Sessions } from './model/sessions.js';
import { runMcpServer } from './mcp/server.js';

const HELP = `cortex-inspector: attachable debugger for Cortex processes

Usage:
  cortex-inspector [--port <n>] [--no-open] [--attach-all] [--import <dir>]...
      Start the hub and open the UI. Cortex processes on this machine dial in.
  cortex-inspector import <dir>...
      Import disk recordings (CORTEX_INSPECT=record) into the store.
  cortex-inspector open [--no-open]
      Open the running hub's UI with a fresh login link.
      Running the start command while a hub is up does the same.
  cortex-inspector prune [--retain-days <n>] [--retain-gb <n>]
      Apply retention now: delete sessions and recordings past the age or
      size limit (default 14 days, 2 GB). The hub also prunes on start and
      every 6 hours. Sessions still connected are kept.
  cortex-inspector rotate-key
      Replace the shared key. Connected apps drop and reauthenticate.
  cortex-inspector mcp [--port <n>]
      Run the stdio MCP server for coding agents. Reads the running hub,
      or the store on disk when no hub runs. Setup: docs/inspector/agents.md.

Options:
  --port <n>      Port on 127.0.0.1 (default ${INSPECTOR_DEFAULT_PORT})
  --no-open       Do not open a browser
  --attach-all    Attach every app as soon as it connects
  --import <dir>  Import a recording (or a directory of recordings) at start
  --home <dir>    Inspector home (default ~/.cortex/inspector)
  --retain-days <n>, --retain-gb <n>
                  Retention limits for start and prune
`;

/** --retain-days / --retain-gb over the defaults, or null when neither is given. */
function retentionArgs(argv: string[]): RetentionPolicy | null {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const n = Number(argv[i + 1]);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number`);
    return n;
  };
  const days = value('--retain-days');
  const gb = value('--retain-gb');
  if (days === undefined && gb === undefined) return null;
  return {
    maxAgeMs: days !== undefined ? days * 86_400_000 : DEFAULT_RETENTION.maxAgeMs,
    maxBytes: gb !== undefined ? gb * 1024 ** 3 : DEFAULT_RETENTION.maxBytes,
  };
}

function packageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '..', 'package.json'), join(here, '..', '..', 'package.json')]) {
    if (!existsSync(candidate)) continue;
    const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string };
    if (pkg.name === '@animus-labs/cortex-inspector' && pkg.version) return pkg.version;
  }
  return '0.0.0';
}

function webDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'web'), join(here, '..', 'dist', 'web')]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return null;
}

/** A recording directory, or a directory holding several. */
function recordingDirs(dir: string): string[] {
  const abs = resolve(dir);
  if (existsSync(join(abs, 'meta.json'))) return [abs];
  return readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(abs, d.name, 'meta.json')))
    .map((d) => join(abs, d.name));
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'start';
  const homeArg = argv.indexOf('--home');
  const home = homeArg !== -1 ? resolve(argv[homeArg + 1]!) : undefined;

  const retention = retentionArgs(argv);

  if (command === 'rotate-key') {
    const paths = inspectorPaths(home);
    writeInspectorKey(paths);
    process.stdout.write(`cortex-inspector · wrote a new key to ${paths.key}\n`);
    process.stdout.write('a running hub drops connected apps within seconds; they reconnect with the new key. Open the UI again with `cortex-inspector open`.\n');
    return;
  }

  if (command === 'prune') {
    const paths = inspectorPaths(home);
    const port = readInspectorConfig(paths).port ?? INSPECTOR_DEFAULT_PORT;
    const viaHub = await requestPrune(paths, port);
    if (viaHub.kind === 'refused') {
      process.stderr.write(`cortex-inspector · the hub on port ${port} refused the prune request (${viaHub.reason})\n`);
      process.exitCode = 1;
      return;
    }
    let result: PruneResult;
    if (viaHub.kind === 'pruned') {
      result = viaHub.result;
      if (retention) process.stdout.write('note · the running hub applies its own retention limits; --retain-* apply when no hub runs\n');
    } else {
      const store = new Store(paths.store);
      result = applyRetention(store, retention ? { policy: retention } : {});
      pruneRecordings(paths.recordings, retention ? { policy: retention } : {});
      if (result.deletedSessions.length) store.vacuum();
      store.close();
    }
    process.stdout.write(`pruned ${result.deletedSessions.length} sessions · ${result.deletedBlobs} blobs · ${(result.freedBytes / 1024 ** 2).toFixed(1)} MB freed · ${(result.remainingBytes / 1024 ** 2).toFixed(1)} MB kept\n`);
    return;
  }

  if (command === 'mcp') {
    const portArg = argv.indexOf('--port');
    await runMcpServer({
      ...(home !== undefined ? { home } : {}),
      ...(portArg !== -1 ? { port: Number(argv[portArg + 1]) } : {}),
      version: packageVersion(),
    });
    return;
  }

  if (command === 'import') {
    const paths = inspectorPaths(home);
    const store = new Store(paths.store);
    const sessions = new Sessions(store);
    for (const arg of argv.slice(1).filter((a, i, all) => a !== '--home' && all[i - 1] !== '--home')) {
      for (const dir of recordingDirs(arg)) {
        const result = importRecording(dir, store, sessions);
        process.stdout.write(`imported ${result.sessionId} · ${result.records} records · ${result.blobs} blobs\n`);
      }
    }
    store.close();
    return;
  }

  const portArg = argv.indexOf('--port');
  const paths = inspectorPaths(home);
  const port = portArg !== -1 ? Number(argv[portArg + 1]) : undefined;
  const hubPort = port ?? readInspectorConfig(paths).port ?? INSPECTOR_DEFAULT_PORT;

  if (command === 'open' || command === 'start') {
    const running = await requestLink(paths, hubPort);
    if (running.kind === 'link') {
      process.stdout.write(`cortex-inspector · already running on http://127.0.0.1:${hubPort}\n`);
      if (command === 'start' && (argv.includes('--attach-all') || argv.includes('--import'))) {
        process.stdout.write('note · --attach-all and --import apply when the hub starts; restart it to use them\n');
      }
      process.stdout.write(`ui · ${running.url}\n`);
      if (!argv.includes('--no-open')) openBrowser(running.url);
      return;
    }
    if (running.kind === 'refused') {
      process.stderr.write(`cortex-inspector · a hub on port ${hubPort} refused the link request (${running.reason})\n`);
      process.exitCode = 1;
      return;
    }
    if (command === 'open') {
      process.stderr.write(`cortex-inspector · no hub running on port ${hubPort}. Start one with \`cortex-inspector\`.\n`);
      process.exitCode = 1;
      return;
    }
  }

  if (command !== 'start') {
    process.stderr.write(`unknown command: ${command}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  const hub = await startHub({
    ...(home !== undefined ? { home } : {}),
    ...(port !== undefined ? { port } : {}),
    webDir: webDir(),
    autoAttach: argv.includes('--attach-all'),
    ...(retention ? { retention } : {}),
  });
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--import') continue;
    for (const dir of recordingDirs(argv[i + 1]!)) {
      const result = importRecording(dir, hub.store, hub.sessions);
      process.stdout.write(`imported ${result.sessionId} · ${result.records} records\n`);
    }
  }
  const link = hub.uiUrl();
  process.stdout.write(`cortex-inspector · listening on ${hub.url}\n`);
  process.stdout.write(`ui · ${link}\n`);
  process.stdout.write(`apps dial in when ${hub.paths.key} exists (it does now)\n`);
  if (!argv.includes('--no-open')) openBrowser(link);

  const shutdown = () => {
    void hub.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`cortex-inspector · ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
