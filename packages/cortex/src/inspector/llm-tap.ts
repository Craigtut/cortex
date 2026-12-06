/**
 * The LLM tap: records one model request and its response. Called from the
 * model runtime's two entry points, which every model call in the process
 * passes through (agentic turns via pi's stream function, one-shot calls via
 * DirectCompletions), only while the probe is active.
 *
 * It chains the caller's onPayload and onResponse hooks rather than replacing
 * them, so the recorded payload is the logical request Pi received (after Cortex's
 * cache breakpoint stamping), and it observes the returned event stream
 * without consuming it.
 */

import type { InspectorProbe } from './probe.js';
import type { InspectScope } from './scope.js';
import type { RecordScope, UsageData } from './protocol/records.js';

/** Response headers never recorded, plus any name containing these fragments. */
const REDACTED_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key']);
const REDACTED_FRAGMENTS = ['token', 'secret', 'key'];

/** Payload fields that may carry credentials, stripped from captured payloads. */
const CREDENTIAL_FIELDS = new Set(['apiKey', 'api_key', 'authorization', 'Authorization', 'x-api-key']);

interface TapModel {
  provider?: unknown;
  api?: unknown;
  id?: unknown;
}

interface TapContext {
  systemPrompt?: unknown;
  messages?: unknown;
  tools?: unknown;
}

interface TapOptions {
  onPayload?: (payload: unknown, model: never) => unknown;
  onResponse?: (response: { status: number; headers: Record<string, string> }, model: never) => unknown;
  reasoning?: unknown;
  cacheRetention?: unknown;
  [option: string]: unknown;
}

interface TapStream {
  push(event: unknown): void;
  result(): Promise<unknown>;
}

/**
 * Run `send` with hooks that record the call, and attach to the stream it
 * returns. `send` receives the options to use (the caller's, with the hooks
 * chained). Never throws on the probe's account.
 */
export function tapModelRequest<S extends TapStream, O extends TapOptions>(
  probe: InspectorProbe,
  scope: InspectScope | undefined,
  model: TapModel,
  context: TapContext,
  options: O,
  send: (options: O) => S,
): S {
  const callId = probe.nextCallId();
  if (scope?.onCallId) {
    try {
      scope.onCallId(callId);
    } catch {
      // A caller's link hook never disturbs the request.
    }
  }
  const recordScope: RecordScope = {
    agentId: scope?.agentId ?? null,
    ...(scope?.loopPath ? { loopPath: scope.loopPath } : {}),
    ...(scope?.runId ? { runId: scope.runId } : {}),
  };
  const startedAt = Date.now();

  if (scope?.manifest) probe.emit('context.manifest', recordScope, { callId, ...scope.manifest });
  probe.emit('llm.request', recordScope, (blob) => {
    const messages = Array.isArray(context.messages) ? context.messages : [];
    const tools = Array.isArray(context.tools) ? context.tools : [];
    const toolRefs = tools.map(blob);
    return {
      callId,
      purpose: scope?.purpose ?? 'other',
      ...(scope?.parentToolCallId ? { parentToolCallId: scope.parentToolCallId } : {}),
      provider: String(model.provider ?? 'unknown'),
      api: String(model.api ?? 'unknown'),
      modelId: String(model.id ?? 'unknown'),
      ...(typeof options.reasoning === 'string' ? { thinkingLevel: options.reasoning } : {}),
      ...(typeof options.cacheRetention === 'string' ? { cacheRetention: options.cacheRetention } : {}),
      ...(typeof context.systemPrompt === 'string' && context.systemPrompt
        ? { system: blob({ systemPrompt: context.systemPrompt }) }
        : {}),
      messages: messages.map(blob),
      tools: toolRefs,
      ...(toolRefs.length > 0 ? { toolsHash: blob(toolRefs) } : {}),
    };
  });

  const callerOnPayload = options.onPayload;
  let responseAttempt = 0;
  const callerOnResponse = options.onResponse;
  const tapped: O = {
    ...options,
    onPayload: async (payload: unknown, m: never) => {
      const replaced = callerOnPayload ? await callerOnPayload(payload, m) : undefined;
      const sent = replaced === undefined ? payload : replaced;
      probe.emit('llm.payload', recordScope, (blob) => ({ callId, payload: blob(stripCredentials(sent)) }));
      return replaced;
    },
    onResponse: async (response: { status: number; headers: Record<string, string> }, m: never) => {
      probe.emit('llm.response_headers', recordScope, {
        callId,
        attempt: ++responseAttempt,
        status: response.status,
        headers: redactHeaders(response.headers),
      });
      if (callerOnResponse) await callerOnResponse(response, m);
    },
  };

  const stream = send(tapped);
  observeStream(stream, () => {
    probe.emit('llm.first_token', recordScope, { callId, msSinceRequest: Date.now() - startedAt });
  });
  stream.result().then(
    (message) => {
      const msg = (message ?? {}) as { stopReason?: unknown; errorMessage?: unknown; usage?: unknown };
      const usage = toUsage(msg.usage);
      probe.emit('llm.response', recordScope, (blob) => ({
        callId,
        message: blob(message),
        stopReason: typeof msg.stopReason === 'string' ? msg.stopReason : 'unknown',
        ...(typeof msg.errorMessage === 'string' ? { errorMessage: msg.errorMessage } : {}),
        ...(usage ? { usage } : {}),
        durationMs: Date.now() - startedAt,
      }));
    },
    (err: unknown) => {
      probe.emit('llm.response', recordScope, {
        callId,
        stopReason: 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt,
      });
    },
  );
  return stream;
}

/**
 * Note the first content delta. The provider pushes events into the stream it
 * returned, so wrapping that instance's push sees every event without
 * consuming any; the consumer's iteration is untouched.
 */
function observeStream(stream: TapStream, onFirstToken: () => void): void {
  const push = stream.push.bind(stream);
  let seen = false;
  stream.push = (event: unknown): void => {
    if (!seen) {
      const type = (event as { type?: unknown } | null)?.type;
      if (typeof type === 'string' && type.endsWith('_delta')) {
        seen = true;
        try {
          onFirstToken();
        } catch {
          // Recording never disturbs the stream.
        }
        stream.push = push;
      }
    }
    push(event);
  };
}

function toUsage(raw: unknown): UsageData | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const cost = u['cost'] as Record<string, unknown> | undefined;
  return {
    input: num(u['input']),
    output: num(u['output']),
    cacheRead: num(u['cacheRead']),
    cacheWrite: num(u['cacheWrite']),
    ...(typeof u['cacheWrite1h'] === 'number' ? { cacheWrite1h: u['cacheWrite1h'] } : {}),
    ...(typeof u['reasoning'] === 'number' ? { reasoning: u['reasoning'] } : {}),
    ...(typeof cost?.['totalFromProvider'] === 'boolean' && { totalFromProvider: cost['totalFromProvider'] }),
    ...(cost && typeof cost['total'] === 'number' ? { costUsd: cost['total'] } : {}),
  };
}

export function redactHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (REDACTED_HEADERS.has(lower) || REDACTED_FRAGMENTS.some((f) => lower.includes(f))) continue;
    out[name] = value;
  }
  return out;
}

/** A shallow copy of the payload without top-level credential fields. */
function stripCredentials(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const entries = Object.entries(payload as Record<string, unknown>);
  if (!entries.some(([k]) => CREDENTIAL_FIELDS.has(k))) return payload;
  return Object.fromEntries(entries.filter(([k]) => !CREDENTIAL_FIELDS.has(k)));
}
