import type { Context, ProviderResponse } from '@earendil-works/pi-ai';
import { streamModelSimple, type ModelRequestOptions } from '../model-runtime.js';
import { ObserverTransportError } from '../compaction/observational/reply.js';
import type { PiModel } from './pi-agent.js';

/** Preserve HTTP retry timing across pi's error-as-final-message boundary. */
function retryAfter(headers: Headers): number | undefined {
  const milliseconds = headers.get('retry-after-ms');
  if (milliseconds && Number.isFinite(Number(milliseconds))) return Math.max(0, Number(milliseconds));
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const delay = Number.isFinite(Number(value)) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** Stream plain notes at low effort. The batch owns retries and, in the background, the idle deadline. */
export async function completeObserver(
  model: PiModel, context: Context, options: ModelRequestOptions, onProgress?: () => void,
) {
  let response: ProviderResponse | undefined;
  const stream = streamModelSimple(model, context, {
    ...options, maxRetries: 0,
    // Ollama's binary models advertise low as high. Omitting effort selects off there.
    ...(model.reasoning && !(model.api === 'cortex-ollama-chat' && model.thinkingLevelMap?.low === 'high')
      ? { reasoning: 'low' } : {}),
    ...(onProgress && model.api === 'cortex-ollama-chat' && { timeoutMs: Infinity }),
    onResponse: r => { response = r; },
  });
  if (onProgress) {
    for await (const event of stream) {
      if ((event.type === 'text_delta' || event.type === 'thinking_delta') && event.delta) onProgress();
    }
  }
  const result = await stream.result();
  if (!options.signal?.aborted && (result.stopReason === 'error' || result.stopReason === 'aborted')) {
    const delay = response && retryAfter(new Headers(response.headers));
    throw new ObserverTransportError(result.errorMessage ?? 'Observer stream interrupted', response?.status, delay, result);
  }
  return result;
}
