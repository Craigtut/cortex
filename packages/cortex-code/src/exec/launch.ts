/**
 * Everything `cortex exec` resolves before anything runs: the working
 * directory, the prompt, config, credentials, the model, and the session to
 * resume. Any failure here is a usage or setup error (exit code 2): nothing
 * has run and nothing has been written.
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { ProviderManager, type CortexModel, type ThinkingLevel } from '@animus-labs/cortex';
import { loadConfig, type CortexCodeConfig } from '../config/config.js';
import { CredentialStore } from '../config/credentials.js';
import { listSessions } from '../persistence/sessions.js';
import { resolveLaunchEffort, resolveLaunchModel, resolveLaunchUtilityModel } from '../providers/launch-model.js';
import type { ExecArgs } from './args.js';

export interface PromptSource {
  /** Undefined when stdin is a pipe or file; true when it is a terminal. */
  isTTY?: boolean;
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>;
}

export interface ExecLaunch {
  args: ExecArgs;
  cwd: string;
  prompt: string;
  config: CortexCodeConfig;
  credentialStore: CredentialStore;
  providerManager: ProviderManager;
  provider: string;
  modelId: string;
  model: CortexModel;
  effort: ThinkingLevel;
  utilityModelId: string | undefined;
  /** The saved session to continue, if any. */
  resumeSessionId: string | undefined;
}

export type LaunchResult =
  | { kind: 'ready'; launch: ExecLaunch }
  | { kind: 'error'; message: string };

export interface LaunchContext {
  /** The process's working directory, which `-C` is resolved against. */
  cwd: string;
  stdin: PromptSource;
  /** Where a non-fatal notice (a model fallback) goes. */
  notice: (message: string) => void;
}

export async function resolveLaunch(args: ExecArgs, context: LaunchContext): Promise<LaunchResult> {
  const cwd = path.resolve(context.cwd, args.cd ?? '.');
  const isDirectory = await stat(cwd).then((s) => s.isDirectory(), () => false);
  if (!isDirectory) return { kind: 'error', message: `Not a directory: ${cwd}` };

  const prompt = await readPrompt(args.prompt, context.stdin);
  if (prompt === null) {
    return { kind: 'error', message: 'No prompt. Pass it as an argument or on stdin.' };
  }

  const config = await loadConfig(cwd);
  const credentialStore = new CredentialStore();
  const providerManager = new ProviderManager({ credentials: credentialStore });
  if (!await credentialStore.hasProviders()) {
    return { kind: 'error', message: 'No provider configured. Run `cortex` once to set one up.' };
  }

  let resolved: Awaited<ReturnType<typeof resolveLaunchModel>>;
  try {
    resolved = await resolveLaunchModel({
      config,
      providerManager,
      credentialStore,
      provider: args.provider,
      modelId: args.model,
      // A model named on the command line is checked below instead: a run
      // must not quietly happen on a model nobody asked for.
      warn: (message) => { if (args.model === undefined) context.notice(message); },
    });
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (!resolved) return { kind: 'error', message: 'No provider configured. Run `cortex` once to set one up.' };
  if (args.model !== undefined && resolved.modelId !== args.model) {
    return { kind: 'error', message: `Model "${args.model}" is not available for provider "${resolved.provider}".` };
  }

  let resumeSessionId = args.resume;
  if (args.continueLast) {
    const latest = (await listSessions()).find((session) => path.resolve(session.cwd) === cwd);
    if (!latest) return { kind: 'error', message: `No saved session for ${cwd} to continue.` };
    resumeSessionId = latest.id;
  }

  return {
    kind: 'ready',
    launch: {
      args,
      cwd,
      prompt,
      config,
      credentialStore,
      providerManager,
      provider: resolved.provider,
      modelId: resolved.modelId,
      model: resolved.model,
      effort: await resolveLaunchEffort(config, credentialStore, args.effort),
      utilityModelId: await resolveLaunchUtilityModel(config, credentialStore, resolved.provider),
      resumeSessionId,
    },
  };
}

/**
 * The prompt from the argument, or from stdin when the argument is absent
 * or '-'. Never waits on a terminal: with no argument and a TTY on stdin
 * there is no prompt. Null when there is nothing to run.
 */
async function readPrompt(argument: string | undefined, stdin: PromptSource): Promise<string | null> {
  if (argument !== undefined && argument !== '-') {
    return argument.trim().length > 0 ? argument : null;
  }
  if (stdin.isTTY) return null;
  const chunks: string[] = [];
  for await (const chunk of stdin) chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  const text = chunks.join('');
  return text.trim().length > 0 ? text : null;
}
