/**
 * Pure helpers for cortex's background retry loop.
 *
 * The loop itself lives in TurnRunner.runWithRetry (agent-loop/turn-runner.ts),
 * which drives agent.prompt / agent.continue. Everything decidable without touching agent state lives
 * here so it can be unit-tested in isolation: default policy, policy merge,
 * the backoff schedule, and the retry gate.
 *
 * Reference: error-recovery.md
 */

import type { ClassifiedError, ErrorCategory, RetryPolicy } from './types.js';

const DEFAULT_BACKOFF_JITTER_RATIO = 0.2;

/**
 * Three quick attempts for transient failures, followed by a gradual ramp to
 * a 10-minute backoff. The longer schedule gives unattended turns hours to recover.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  enabled: true,
  retryableCategories: ['network', 'server_error', 'rate_limit'],
  backoffMs: [1_000, 2_000, 4_000, 15_000, 30_000, 60_000, 120_000, 240_000, 480_000],
  backoffJitterRatio: DEFAULT_BACKOFF_JITTER_RATIO,
  maxBackoffMs: 600_000,
  maxAttempts: 26,
  maxRetryAfterMs: 6 * 60 * 60 * 1000,
};

/**
 * Merge a partial policy over the defaults. Undefined fields fall back to the
 * default; `retryableCategories` and `backoffMs` are replaced wholesale (not
 * concatenated) when provided.
 */
export function resolveRetryPolicy(partial?: Partial<RetryPolicy>): RetryPolicy {
  const merged: RetryPolicy = {
    ...DEFAULT_RETRY_POLICY,
    ...(partial ?? {}),
  };
  // Guard against nonsensical overrides that would make the loop misbehave.
  if (!Array.isArray(merged.retryableCategories)) {
    merged.retryableCategories = DEFAULT_RETRY_POLICY.retryableCategories;
  }
  if (!Array.isArray(merged.backoffMs) || merged.backoffMs.length === 0) {
    merged.backoffMs = DEFAULT_RETRY_POLICY.backoffMs;
  }
  const jitter = partial?.backoffJitterRatio;
  if (jitter === undefined || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
    merged.backoffJitterRatio = partial?.backoffMs === merged.backoffMs ? 0 : DEFAULT_BACKOFF_JITTER_RATIO;
  }
  if (!Number.isFinite(merged.maxBackoffMs) || merged.maxBackoffMs <= 0) {
    merged.maxBackoffMs = DEFAULT_RETRY_POLICY.maxBackoffMs;
  }
  if (!Number.isInteger(merged.maxAttempts) || merged.maxAttempts < 0) {
    merged.maxAttempts = DEFAULT_RETRY_POLICY.maxAttempts;
  }
  if (!Number.isFinite(merged.maxRetryAfterMs) || merged.maxRetryAfterMs < 0) {
    merged.maxRetryAfterMs = DEFAULT_RETRY_POLICY.maxRetryAfterMs;
  }
  return merged;
}

/**
 * Backoff delay (ms) before the retry at `retryIndex` (0-based: 0 is the first
 * retry). Indices within the schedule use it directly; indices past the end
 * fall back to `maxBackoffMs`. Every value is clamped to `maxBackoffMs` so a
 * long schedule entry can never exceed the cap.
 */
export function backoffForAttempt(policy: RetryPolicy, retryIndex: number): number {
  const scheduled = policy.backoffMs[retryIndex] ?? policy.maxBackoffMs;
  return Math.min(policy.maxBackoffMs, Math.max(0, scheduled));
}

/**
 * Vary the backoff within the configured range and cap. A provider's stated
 * delay is a lower bound even when jitter makes the backoff shorter.
 */
export function retryDelayForAttempt(policy: RetryPolicy, retryIndex: number, error: ClassifiedError): number {
  const backoff = backoffForAttempt(policy, retryIndex);
  const jitter = backoff * (policy.backoffJitterRatio ?? 0);
  const lower = backoff - jitter;
  const upper = Math.min(backoff + jitter, policy.maxBackoffMs);
  const delay = jitter > 0 ? Math.round(lower + Math.random() * (upper - lower)) : backoff;
  return Math.max(delay, error.retryAfterMs ?? 0);
}

/**
 * `policy` with its elapsed ceiling lowered to at most `remainingMs`, so an
 * in-run retry ladder cannot outlast an outer budget it runs inside.
 */
export function withElapsedCeiling(policy: RetryPolicy, remainingMs: number): RetryPolicy {
  return {
    ...policy,
    maxElapsedMs: Math.min(policy.maxElapsedMs ?? Number.POSITIVE_INFINITY, remainingMs),
  };
}

/** Context for a retry decision, captured at the moment of failure. */
export interface RetryDecisionContext {
  /** Retries already scheduled so far (0-based index of the NEXT retry). */
  retryIndex: number;
  /** Elapsed ms since the first failure of this turn. */
  elapsedMs: number;
  /** Whether the turn was aborted (user/system cancellation). */
  aborted: boolean;
}

/**
 * Check whether the next retry fits the policy. Pass the actual delay when
 * scheduling so the elapsed budget and the timer use the same jitter sample.
 *
 * Retries only transient categories, never when aborted, fatal, out of
 * attempts, or past the elapsed ceiling, nor when the provider stated a
 * reset too far away to wait for. A 404 (classified `unknown`), auth and
 * billing failures are deliberately excluded so they surface to the user.
 */
export function shouldRetry(
  error: ClassifiedError,
  ctx: RetryDecisionContext,
  policy: RetryPolicy,
  delayMs = retryDelayForAttempt(policy, ctx.retryIndex, error),
): boolean {
  if (!policy.enabled || ctx.aborted || error.severity === 'fatal') return false;
  if (!isRetryableCategory(error.category, policy) || ctx.retryIndex >= policy.maxAttempts) return false;
  if ((error.retryAfterMs ?? 0) > policy.maxRetryAfterMs) return false;
  return policy.maxElapsedMs === undefined || (
    ctx.elapsedMs < policy.maxElapsedMs && ctx.elapsedMs + delayMs <= policy.maxElapsedMs
  );
}

/** Whether a category is in the policy's retryable set. */
export function isRetryableCategory(
  category: ErrorCategory,
  policy: RetryPolicy,
): boolean {
  return policy.retryableCategories.includes(category);
}
