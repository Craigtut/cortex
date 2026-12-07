#!/usr/bin/env node

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { version: PKG_VERSION } = require('../package.json');

/**
 * @animus-labs/cortex-code
 *
 * CLI entry point for the Cortex Code terminal-based coding agent.
 *
 * Usage:
 *   cortex                          Start interactive session
 *   cortex exec [options] [prompt]  Run headless: answer on stdout, exit
 *   cortex --resume [session-id]    Resume last (or specific) session
 *   cortex --model <model>          Override default model
 *   cortex --permission-mode <mode> Start in ask, auto or bypass mode
 *   cortex --duplex                 Run the talker/reasoner duplex agent
 */

import { ProviderManager } from '@animus-labs/cortex';
import { parseArgs } from './cli-args.js';
import { loadConfig } from './config/config.js';
import { resolvePermissionSettings } from './config/permission-settings.js';
import { bypassRefusal } from './permissions/bypass-guard.js';
import { BYPASS_START_WARNING } from './permissions/mode.js';
import { interactivePermissionMode } from './permissions/starting-mode.js';
import { CredentialStore } from './config/credentials.js';
import { runComplete } from './complete.js';
import type { Session as CortexCodeSession } from './session.js';

/**
 * Set once the interactive session exists, so the process-level crash and
 * signal handlers can restore the terminal before exiting. Null during CLI
 * argument parsing, the `complete` and `exec` subcommands, and first-run setup.
 */
let activeSession: CortexCodeSession | null = null;

async function main(): Promise<void> {
  if (process.argv[2] === 'complete') {
    await runComplete(process.argv.slice(3), { version: PKG_VERSION });
    return;
  }
  if (process.argv[2] === 'exec') {
    const { runExec } = await import('./exec/run.js');
    const code = await runExec(process.argv.slice(3), {
      version: PKG_VERSION,
      cwd: process.cwd(),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    // MCP clients and the sandbox runtime can hold handles open after the
    // agent is destroyed; the run is over, so the process is too. Pipe
    // writes are asynchronous on some platforms, so flush before exiting or
    // the end of the output (exec.completed) can be lost.
    await Promise.all([process.stdout, process.stderr].map((stream) =>
      new Promise<void>((resolve) => { stream.write('', () => resolve()); })));
    process.exit(code);
  }

  const args = parseArgs(process.argv, PKG_VERSION);
  const cwd = process.cwd();

  // Load config
  const config = await loadConfig(cwd);
  const permissionSettings = resolvePermissionSettings(config.permissions);
  for (const warning of permissionSettings.warnings) console.warn(warning);
  const permissionMode = interactivePermissionMode(args.permissionMode, permissionSettings.defaultMode);
  if (permissionMode === 'bypass') {
    const refusal = await bypassRefusal();
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    console.warn(BYPASS_START_WARNING);
  }
  const [
    { Session },
    { BUILD_MODE },
    { listSessions },
    { runFirstRunSetup },
    { resolveLaunchEffort, resolveLaunchModel, resolveLaunchUtilityModel },
    { resolveUpdateInfo },
  ] = await Promise.all([
    import('./session.js'),
    import('./modes/build.js'),
    import('./persistence/sessions.js'),
    import('./providers/setup-tui.js'),
    import('./providers/launch-model.js'),
    import('./updates/checker.js'),
  ]);

  // Resolve update availability from the local cache (non-blocking: this also
  // kicks off a background registry refresh for the next launch).
  const updateCheckEnabled = args.updateCheck && config.updateCheck !== false;
  const updateInfo = await resolveUpdateInfo({ currentVersion: PKG_VERSION, enabled: updateCheckEnabled });

  // Load credentials. ProviderManager reads and refreshes provider
  // credentials through this store, under its cross-process file lock.
  const credentialStore = new CredentialStore();
  const providerManager = new ProviderManager({ credentials: credentialStore });

  let launch: Awaited<ReturnType<typeof resolveLaunchModel>>;
  if (!await credentialStore.hasProviders()) {
    // No credentials stored: run first-run setup
    const setupResult = await runFirstRunSetup(providerManager, credentialStore, config.ollama, config.contextWindowLimit);
    launch = { provider: setupResult.provider, modelId: setupResult.modelId, model: setupResult.resolvedModel };
  } else {
    launch = await resolveLaunchModel({
      config,
      providerManager,
      credentialStore,
      modelId: args.model,
      warn: (message) => console.warn(message),
    });
    if (!launch) {
      console.error('No provider configured. Run cortex to set up a provider.');
      process.exit(1);
    }
  }
  const { provider, modelId, model } = launch;

  // Handle resume
  let resumeSessionId: string | undefined;
  if (args.resume) {
    if (typeof args.resume === 'string') {
      resumeSessionId = args.resume;
    } else {
      // Resume most recent session
      const sessions = await listSessions();
      if (sessions.length > 0 && sessions[0]) {
        resumeSessionId = sessions[0].id;
        console.log(`Resuming session ${resumeSessionId}`);
      } else {
        console.log('No previous sessions found. Starting new session.');
      }
    }
  }

  const initialUtilityModelId = await resolveLaunchUtilityModel(config, credentialStore, provider);
  const initialEffort = await resolveLaunchEffort(config, credentialStore);

  // Create and start session
  let session: CortexCodeSession | null = null;
  let uninstallSignalHandlers: (() => void) | null = null;
  try {
    session = new Session({
      config,
      mode: BUILD_MODE,
      model,
      provider,
      modelId,
      providerManager,
      credentialStore,
      cwd,
      permissionMode,
      sandboxRungOverride: args.sandbox,
      duplex: args.duplex,
      displayMode: args.display,
      initialEffort,
      initialUtilityModelId,
      resumeSessionId,
      updateInfo,
    });
    activeSession = session;
    uninstallSignalHandlers = installActivitySignalHandlers(session);

    await session.start();
  } catch (err) {
    uninstallSignalHandlers?.();
    await session?.recordFatalActivityError(err);
    // Tear down whatever start() already built (agent, MCP, sandbox runtime)
    // so a failed launch leaves no runtime process or temp directory behind.
    await session?.disposeSandbox().catch(() => {});
    throw err;
  }
}

function installActivitySignalHandlers(session: CortexCodeSession): () => void {
  // SIGHUP does not exist on Windows and process.once() throws for it there.
  // SIGTERM is supported (synthetically) on all platforms Node targets.
  const signals: NodeJS.Signals[] = process.platform === 'win32'
    ? ['SIGTERM']
    : ['SIGTERM', 'SIGHUP'];
  const disposers: Array<() => void> = [];
  let exiting = false;

  for (const signal of signals) {
    const listener = () => {
      // Restore the terminal out of raw mode immediately (idempotent) so the
      // user is never left with a wedged shell, even if activity recording hangs.
      session.restoreTerminal();
      if (exiting) {
        process.exit(exitCodeForSignal(signal));
      }
      exiting = true;
      const timeout = setTimeout(() => {
        process.exit(exitCodeForSignal(signal));
      }, 2_000);
      void Promise.allSettled([
        session.recordSignalActivityError(signal),
        session.disposeSandbox(),
      ]).finally(() => {
        clearTimeout(timeout);
        process.exit(exitCodeForSignal(signal));
      });
    };
    try {
      process.once(signal, listener);
      disposers.push(() => {
        process.off(signal, listener);
      });
    } catch {
      // Signal not supported on this platform; skip it.
    }
  }

  return () => {
    for (const dispose of disposers) {
      dispose();
    }
  };
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  switch (signal) {
    case 'SIGHUP':
      return 129;
    case 'SIGTERM':
      return 143;
    default:
      return 1;
  }
}

/**
 * Restore the terminal, log, and exit on an otherwise-unhandled crash. Without
 * this, an uncaughtException or unhandledRejection would terminate the process
 * with the terminal still in raw mode, leaving the user's shell wedged. These
 * handlers are cross-platform (unlike POSIX signals).
 */
function handleFatalCrash(kind: string, err: unknown): void {
  try {
    activeSession?.restoreTerminal();
  } catch {
    // Best-effort terminal restore; never mask the original crash.
  }
  console.error(`Fatal ${kind}:`, err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
}

process.on('uncaughtException', (err) => handleFatalCrash('exception', err));
process.on('unhandledRejection', (reason) => handleFatalCrash('rejection', reason));

// Run
main().catch((err) => {
  activeSession?.restoreTerminal();
  console.error('Fatal error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
