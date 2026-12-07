import { readFile, writeFile } from 'node:fs/promises';

import {
  ProviderManager,
  completeModel,
  defaultUtilityModel,
  structuredCompletionRequest,
  parseSchemaCompletion,
  parseStructuredOutput,
  THINKING_LEVEL_ORDER,
  type CortexModel,
  type ModelAuth,
  type ThinkingLevel,
} from '@animus-labs/cortex';

import { loadConfig } from './config/config.js';
import { CredentialStore } from './config/credentials.js';
import { AuthResolver } from './providers/api-key-resolver.js';
import { defaultModelFor, resolveConfiguredModel } from './providers/model-resolution.js';

interface CompleteArgs {
  promptParts: string[];
  promptFile: string | undefined;
  schemaPath: string | undefined;
  model: string | undefined;
  provider: string | undefined;
  systemPrompt: string | undefined;
  systemFile: string | undefined;
  usePrimary: boolean;
  pretty: boolean;
  /** Where to write what the call used: provider, model, tokens and cost. */
  usageFile: string | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  help: boolean;
}

/** What `--usage-file` records for one call. */
export interface CompletionUsageRecord {
  provider: string;
  /** The model asked for. */
  model: string;
  /** The model the provider says answered, when it says. */
  responseModel?: string;
  /** The thinking level asked for with --thinking. */
  thinkingLevel?: ThinkingLevel;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number | null };
}

interface ResolvedCompletionModel {
  provider: string;
  modelId: string;
  model: CortexModel;
}

export async function runComplete(argv: string[], options: { version: string }): Promise<void> {
  const args = parseCompleteArgs(argv);
  if (args.help) {
    printCompleteUsage(options.version);
    return;
  }

  const prompt = await readPrompt(args);
  if (!prompt.trim()) {
    throw new Error('A prompt is required. Pass text, --prompt-file <path>, or stdin.');
  }

  const schema = args.schemaPath
    ? JSON.parse(await readFile(args.schemaPath, 'utf-8')) as unknown
    : null;
  const systemPrompt = await readSystemPrompt(args);

  const credentialStore = new CredentialStore();
  const providerManager = new ProviderManager({ credentials: credentialStore });
  const resolved = await resolveCompletionModel({
    providerManager,
    credentialStore,
    modelOverride: args.model,
    providerOverride: args.provider,
    usePrimary: args.usePrimary,
    cwd: process.cwd(),
  });
  // The interactive session's resolver: the same credential attribution, and
  // OAuth refreshed under the store's lock (another `cortex -p` run or an
  // interactive session may be refreshing the same token).
  const auth = await new AuthResolver(credentialStore, providerManager).getAuth(resolved.model.provider);

  const { value: result, message } = await completeWithModel({
    model: resolved.model,
    auth,
    systemPrompt,
    prompt,
    schema,
    thinkingLevel: args.thinkingLevel,
  });

  const output = schema !== null ? JSON.stringify(result, null, args.pretty ? 2 : 0) : String(result);
  if (args.usageFile) await writeFile(args.usageFile, `${JSON.stringify(usageRecord(resolved, message, args.thinkingLevel))}\n`);
  process.stdout.write(`${output}\n`);
}

function usageRecord(resolved: ResolvedCompletionModel, message: unknown, thinkingLevel: ThinkingLevel | undefined): CompletionUsageRecord {
  const msg = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
  const usage = (msg['usage'] && typeof msg['usage'] === 'object' ? msg['usage'] : {}) as Record<string, unknown>;
  const count = (key: string): number => typeof usage[key] === 'number' ? usage[key] : 0;
  const cost = usage['cost'] && typeof usage['cost'] === 'object' ? (usage['cost'] as Record<string, unknown>)['total'] : undefined;
  return {
    provider: resolved.provider,
    model: resolved.modelId,
    ...(typeof msg['responseModel'] === 'string' ? { responseModel: msg['responseModel'] } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    usage: {
      input: count('input'),
      output: count('output'),
      cacheRead: count('cacheRead'),
      cacheWrite: count('cacheWrite'),
      costUsd: typeof cost === 'number' ? cost : null,
    },
  };
}

function parseCompleteArgs(argv: string[]): CompleteArgs {
  const args: CompleteArgs = {
    promptParts: [],
    promptFile: undefined,
    schemaPath: undefined,
    model: undefined,
    provider: undefined,
    systemPrompt: undefined,
    systemFile: undefined,
    usePrimary: false,
    pretty: false,
    usageFile: undefined,
    thinkingLevel: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }
    switch (arg) {
      case '--schema':
        args.schemaPath = requireValue(argv, ++i, '--schema');
        break;
      case '--model':
        args.model = requireValue(argv, ++i, '--model');
        break;
      case '--provider':
        args.provider = requireValue(argv, ++i, '--provider');
        break;
      case '--system':
        args.systemPrompt = requireValue(argv, ++i, '--system');
        break;
      case '--system-file':
        args.systemFile = requireValue(argv, ++i, '--system-file');
        break;
      case '--prompt-file':
        args.promptFile = requireValue(argv, ++i, '--prompt-file');
        break;
      case '--primary':
        args.usePrimary = true;
        break;
      case '--pretty':
        args.pretty = true;
        break;
      case '--usage-file':
        args.usageFile = requireValue(argv, ++i, '--usage-file');
        break;
      case '--thinking': {
        const level = requireValue(argv, ++i, '--thinking');
        if (!(THINKING_LEVEL_ORDER as readonly string[]).includes(level)) {
          throw new Error(`--thinking must be one of ${THINKING_LEVEL_ORDER.join(', ')}`);
        }
        args.thinkingLevel = level as ThinkingLevel;
        break;
      }
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('--')) {
          throw new Error(`Unknown complete option: ${arg}`);
        }
        args.promptParts.push(arg);
        break;
    }
  }

  return args;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

async function readPrompt(args: CompleteArgs): Promise<string> {
  if (args.promptFile) {
    return readFile(args.promptFile, 'utf-8');
  }
  if (args.promptParts.length > 0) {
    return args.promptParts.join(' ');
  }
  if (!process.stdin.isTTY) {
    return readStdin();
  }
  return '';
}

async function readSystemPrompt(args: CompleteArgs): Promise<string> {
  if (args.systemFile) {
    return readFile(args.systemFile, 'utf-8');
  }
  return args.systemPrompt ?? '';
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function resolveCompletionModel(input: {
  providerManager: ProviderManager;
  credentialStore: CredentialStore;
  modelOverride: string | undefined;
  providerOverride: string | undefined;
  usePrimary: boolean;
  cwd: string;
}): Promise<ResolvedCompletionModel> {
  const config = await loadConfig(input.cwd);
  const defaults = await input.credentialStore.getDefaults();
  const provider = input.providerOverride ?? config.defaultProvider ?? defaults.provider;
  if (!provider) {
    throw new Error('No provider configured. Run cortex to set up a provider.');
  }

  const entry = await input.credentialStore.getProvider(provider);
  // Only reached for when nothing else names a model: a provider without a
  // default (Ollama) must not fail a call that did name one.
  const providerDefaultModel = (): string => entry?.method === 'custom' && entry.modelId
    ? entry.modelId
    : defaultModelFor(provider);
  const primaryModelId = input.modelOverride
    ?? config.defaultModel
    ?? defaults.model
    ?? providerDefaultModel();
  const resolve = (modelId: string) =>
    resolveConfiguredModel(input.providerManager, provider, modelId, entry, config.ollama, config.contextWindowLimit);
  const configuredUtilityId = input.usePrimary
    ? primaryModelId
    : input.modelOverride
      ?? config.defaultUtilityModel
      ?? await input.credentialStore.getDefaultUtilityModel(provider);
  if (configuredUtilityId) return { provider, modelId: configuredUtilityId, model: await resolve(configuredUtilityId) };

  // Nothing names a utility model: use the one a session on the primary model would.
  const model = defaultUtilityModel(await resolve(primaryModelId));
  return { provider, modelId: model.modelId, model };
}

async function completeWithModel(input: {
  model: CortexModel;
  /** Nothing for a local endpoint, whose model carries its own key. */
  auth: ModelAuth | undefined;
  systemPrompt: string;
  prompt: string;
  schema: unknown | null;
  thinkingLevel: ThinkingLevel | undefined;
}): Promise<{ value: unknown; message: unknown }> {
  const toolName = 'structured_output';
  const context: Record<string, unknown> = {
    systemPrompt: input.systemPrompt,
    messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
  };
  const completeOptions: Record<string, unknown> = {
    ...(input.auth ? { auth: input.auth } : {}),
    ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
  };
  if (input.schema !== null) {
    const request = structuredCompletionRequest(input.model, input.schema, {
      name: toolName, description: 'Produce structured output', parameters: input.schema,
    });
    Object.assign(context, request.context);
    Object.assign(completeOptions, request.options);
  }

  const result = await completeModel(
    input.model,
    context as unknown as Parameters<typeof completeModel>[1],
    completeOptions,
  );
  checkForSilentError(result);
  return { value: completionValue(result, input.model, input.schema, toolName), message: result };
}

function completionValue(result: unknown, model: CortexModel, schema: unknown | null, toolName: string): unknown {
  if (schema !== null) {
    if (model.capabilities?.structuredOutput === 'json-schema') return parseSchemaCompletion(result as Parameters<typeof parseSchemaCompletion>[0], schema);
    const toolArgs = extractToolCallArgs(result, toolName);
    if (toolArgs) return parseStructuredOutput(toolArgs, schema);
    let value: unknown;
    try {
      value = JSON.parse(extractText(result));
    } catch {
      throw new Error('Model did not return structured output.');
    }
    return parseStructuredOutput(value, schema);
  }

  return extractText(result);
}

function checkForSilentError(result: unknown): void {
  if (!result || typeof result !== 'object') return;
  const msg = result as Record<string, unknown>;
  if (msg['stopReason'] === 'error') {
    const errorMessage = typeof msg['errorMessage'] === 'string'
      ? msg['errorMessage']
      : 'Unknown pi-ai error';
    throw new Error(`LLM call failed: ${errorMessage}`);
  }
}

function extractToolCallArgs(result: unknown, toolName: string): Record<string, unknown> | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return null;

  for (const part of content) {
    if (
      part &&
      typeof part === 'object' &&
      (part as Record<string, unknown>)['type'] === 'toolCall' &&
      (part as Record<string, unknown>)['name'] === toolName
    ) {
      const args = (part as Record<string, unknown>)['arguments'];
      if (args && typeof args === 'object') {
        return args as Record<string, unknown>;
      }
    }
  }

  return null;
}

function extractText(result: unknown): string {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }

  const content = (result as Record<string, unknown>)['content'];
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (part && typeof part === 'object') {
      const value = part as Record<string, unknown>;
      if (value['type'] === 'text' && typeof value['text'] === 'string') {
        parts.push(value['text']);
      }
    }
  }
  return parts.join('');
}

function printCompleteUsage(version: string): void {
  console.log(`
cortex v${version} - Lightweight completion

Usage:
  cortex complete [options] <prompt>
  cortex complete --schema schema.json <prompt>
  echo "Prompt" | cortex complete --schema schema.json

Options:
  --schema <path>          Return JSON matching the schema
  --model <model>          Override the configured model
  --provider <provider>    Override the configured provider
  --system <prompt>        System prompt text
  --system-file <path>     Read the system prompt from a file
  --prompt-file <path>     Read the user prompt from a file
  --primary                Use the primary model instead of the utility model
  --pretty                 Pretty-print structured JSON
  --usage-file <path>      Write the provider, model, tokens and cost of the call as JSON
  --thinking <level>       How hard the model thinks: off, minimal, low, medium, high, xhigh
                           or max. A level the model lacks becomes the nearest it has.
  --help                   Show this help
`.trim());
}
