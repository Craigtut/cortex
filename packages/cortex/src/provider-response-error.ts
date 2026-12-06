import type { AssistantMessage, ProviderResponse } from '@earendil-works/pi-ai';

/** Provider metadata stays with the failed request and out of persisted transcripts. */
export class ProviderResponseError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs: number | undefined) {
    super(message);
  }
}

export const failedProviderResponses = new WeakMap<AssistantMessage, ProviderResponseError>();

/** A provider can give a relative wait or the HTTP date of the next allowed request. */
export function readRetryAfter(headers: Headers): number | undefined {
  const milliseconds = headers.get('retry-after-ms');
  if (milliseconds && Number.isFinite(Number(milliseconds))) return Math.max(0, Number(milliseconds));
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const delay = Number.isFinite(Number(value)) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** pi returns HTTP failures as assistant messages, so keep the response metadata alongside them. */
export function recordFailedProviderResponse(message: AssistantMessage, response: ProviderResponse): void {
  if (message.stopReason === 'error' && message.errorMessage && response.status >= 400) {
    failedProviderResponses.set(message, new ProviderResponseError(
      message.errorMessage, response.status, readRetryAfter(new Headers(response.headers)),
    ));
  }
}
