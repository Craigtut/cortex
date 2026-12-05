/**
 * What a provider's stored credential is good for: the status a consumer
 * shows the user ("login expired, run /login"), not a gate on requests.
 *
 * ProviderManager records a status two ways. Passively, from the credential
 * work it already does: every `getAuth()` (each request), `logout()`, and a
 * finished `initiateOAuth()`. Actively, from `checkCredential()`, which a
 * consumer calls at the moments the user needs an answer before sending
 * anything (startup, a provider switch, after a login). Listeners hear only
 * changes, so one dead token behind several concurrent calls is one event.
 *
 * What can be known: an OAuth access token's expiry, and whether a refresh
 * the provider was asked for succeeded. What cannot: when a refresh token
 * stops working. No provider pi supports returns that, so a login's expiry
 * is reported only where the credential itself carries it.
 */

import type { Credential } from '@earendil-works/pi-ai';
import { classifyError, toError } from '../error-classifier.js';

export type CredentialType = 'api_key' | 'oauth';

export type CredentialStatus =
  /** Nothing stored (and no ambient credential, where those are enabled). */
  | { state: 'missing'; provider: string }
  /**
   * Usable right now. `loginExpiresAt` (epoch ms) is when the login itself
   * ends and a new one is needed: known for an OAuth credential without a
   * refresh token, or one whose refresh token is a JWT carrying `exp`.
   * Undefined when the login renews itself with no known end, or for keys.
   */
  | { state: 'ok'; provider: string; type: CredentialType; source?: string | undefined; loginExpiresAt?: number | undefined }
  /** The provider refused the credential (a rejected refresh): a new login is needed. */
  | { state: 'expired'; provider: string; type: CredentialType; message: string }
  /**
   * A check could not reach a verdict, e.g. the token endpoint was
   * unreachable. Only `checkCredential()` reports this; a transient failure
   * on a request leaves the last known status alone.
   */
  | { state: 'unverified'; provider: string; message: string };

export type CredentialStatusListener = (status: CredentialStatus) => void;

/**
 * When the login behind a credential ends, if the credential says. A
 * non-refreshable OAuth token ends at its own expiry; a JWT refresh token
 * ends at its `exp`. Opaque refresh tokens (Anthropic's, OpenAI's) say
 * nothing, so their logins have no known end.
 */
export function loginExpiryOf(credential: Credential | undefined): number | undefined {
  if (credential?.type !== 'oauth') return undefined;
  if (!credential.refresh) return credential.expires;
  return jwtExpiry(credential.refresh);
}

function jwtExpiry(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read a credential failure: a refusal is `expired`; a transient cause (the
 * token endpoint unreachable or failing) is `unverified`. Cortex's error
 * classifier owns that split, so request retries and this status agree.
 */
export function statusFromFailure(provider: string, type: CredentialType, error: unknown): CredentialStatus {
  const err = toError(error);
  const classified = classifyError(err);
  const message = classified.originalMessage ?? err.message;
  return classified.category === 'authentication'
    ? { state: 'expired', provider, type, message }
    : { state: 'unverified', provider, message };
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Last known status per provider, and the listeners told when one changes. */
export class CredentialStatusTracker {
  private readonly statuses = new Map<string, CredentialStatus>();
  private readonly listeners = new Set<CredentialStatusListener>();

  get(provider: string): CredentialStatus | undefined {
    return this.statuses.get(provider);
  }

  subscribe(listener: CredentialStatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Record a status and tell listeners if it differs from the last one. */
  record(status: CredentialStatus): CredentialStatus {
    const previous = this.statuses.get(status.provider);
    this.statuses.set(status.provider, status);
    if (!previous || !sameStatus(previous, status)) {
      for (const listener of this.listeners) {
        try {
          listener(status);
        } catch {
          // A consumer's listener must not break credential resolution.
        }
      }
    }
    return status;
  }
}

function sameStatus(a: CredentialStatus, b: CredentialStatus): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'ok' && b.state === 'ok') return a.loginExpiresAt === b.loginExpiresAt && a.type === b.type;
  return true;
}
