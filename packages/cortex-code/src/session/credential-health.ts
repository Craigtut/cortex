/**
 * Whether the active provider's login works, shown before the user sends
 * anything: the footer swaps the model for "anthropic login expired ·
 * /login", and a notification says so once.
 *
 * Cortex's ProviderManager owns the status. This decides when to ask
 * (startup, a provider switch, which /login always ends in) and how to show
 * it. Between those checks, requests keep the status current on their own
 * and ProviderManager reports each change, so nothing here runs per message.
 *
 * A login whose end is known (some OAuth logins carry it; Anthropic's and
 * OpenAI's do not) gets a warning from 24 hours out, counting down in the
 * footer.
 */

import type { CredentialStatus, ProviderManager } from '@animus-labs/cortex';
import type { CredentialAlert } from '../tui/status.js';
import { log } from '../logger.js';

/** Providers whose models carry their own key (custom endpoints, Ollama): no login to check. */
const NO_LOGIN: ReadonlySet<string> = new Set(['custom', 'ollama']);

/** How far ahead an ending login is announced. */
export const LOGIN_WARNING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** How often the footer's countdown is refreshed while a login is ending. */
const COUNTDOWN_REFRESH_MS = 5 * 60 * 1000;

interface HealthApp {
  updateStatus(update: { credentialAlert: CredentialAlert | null }): void;
  transcript: {
    addNotification(title: string, body: string, options?: { severity?: 'error' | 'warning'; action?: string }): void;
  };
}

export interface CredentialHealthDeps {
  providerManager: Pick<ProviderManager, 'checkCredential' | 'onCredentialStatusChange'>;
  getProvider: () => string;
  getApp: () => HealthApp | null;
  now?: () => number;
}

export class CredentialHealth {
  private alert: CredentialAlert | null = null;
  /** One login-expired notification per user prompt (and one before the first). */
  private notifiedSincePrompt = false;
  private unsubscribe: (() => void) | null = null;
  private countdown: NodeJS.Timeout | null = null;
  private expiryCheck: NodeJS.Timeout | null = null;
  private checkEpoch = 0;
  private readonly now: () => number;

  constructor(private readonly deps: CredentialHealthDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Listen for status changes and check the active provider in the background. */
  start(): void {
    this.unsubscribe ??= this.deps.providerManager.onCredentialStatusChange((status) => {
      if (status.provider === this.deps.getProvider()) this.apply(status, false);
    });
    void this.check();
  }

  /** Ask whether the active provider's login works. Call at startup and after a provider switch. */
  async check(): Promise<void> {
    const provider = this.deps.getProvider();
    const epoch = ++this.checkEpoch;
    if (NO_LOGIN.has(provider)) {
      this.setAlert(null);
      return;
    }
    let status: CredentialStatus;
    try {
      status = await this.deps.providerManager.checkCredential(provider);
    } catch (error) {
      log.debug('Credential check failed', { provider, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    // A provider switch while this check ran makes its answer stale.
    if (epoch !== this.checkEpoch || provider !== this.deps.getProvider()) return;
    this.apply(status, true);
  }

  /** A user prompt was submitted: a login failure it meets may be announced again. */
  onUserPrompt(): void {
    this.notifiedSincePrompt = false;
  }

  /**
   * A request was refused for authentication. ProviderManager reports a
   * refused refresh itself; this also covers a credential the provider
   * rejected on the request (a revoked key, or a token revoked early).
   */
  reportRejected(): void {
    this.markExpired('expired');
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearTimers();
  }

  private apply(status: CredentialStatus, fromCheck: boolean): void {
    const provider = status.provider;
    switch (status.state) {
      case 'expired':
        this.markExpired('expired');
        return;
      case 'missing':
        this.markExpired('missing');
        return;
      case 'unverified':
        // No verdict (offline, token endpoint down): say nothing either way.
        log.debug('Credential status unverified', { provider, message: status.message });
        return;
      case 'ok': {
        const endsAt = status.loginExpiresAt;
        if (endsAt !== undefined && endsAt - this.now() <= LOGIN_WARNING_WINDOW_MS) {
          const announce = fromCheck && this.alert?.kind !== 'expiring';
          this.setAlert({ kind: 'expiring', provider, expiresAt: endsAt });
          if (announce) {
            this.deps.getApp()?.transcript.addNotification(`${provider} login expires ${formatExpiresIn(endsAt - this.now())}`, '', {
              severity: 'warning',
              action: 'run /login to renew',
            });
          }
        } else {
          this.setAlert(null);
        }
      }
    }
  }

  private markExpired(kind: 'expired' | 'missing'): void {
    const provider = this.deps.getProvider();
    if (NO_LOGIN.has(provider)) return;
    this.setAlert({ kind, provider });
    if (this.notifiedSincePrompt) return;
    this.notifiedSincePrompt = true;
    this.deps.getApp()?.transcript.addNotification(
      kind === 'expired' ? `${provider} login expired` : `${provider} is not connected`,
      '',
      { severity: 'error', action: kind === 'expired' ? 'run /login to reconnect' : 'run /login to connect' },
    );
  }

  private setAlert(alert: CredentialAlert | null): void {
    this.alert = alert;
    this.clearTimers();
    if (alert?.kind === 'expiring') {
      // Keep the countdown current while idle, and find out when the login ends.
      this.countdown = setInterval(() => this.deps.getApp()?.updateStatus({ credentialAlert: this.alert }), COUNTDOWN_REFRESH_MS);
      this.countdown.unref?.();
      const untilEnd = Math.max(0, alert.expiresAt - this.now());
      if (untilEnd <= 0x7fffffff) {
        this.expiryCheck = setTimeout(() => void this.check(), untilEnd + 1000);
        this.expiryCheck.unref?.();
      }
    }
    this.deps.getApp()?.updateStatus({ credentialAlert: alert });
  }

  private clearTimers(): void {
    if (this.countdown) clearInterval(this.countdown);
    if (this.expiryCheck) clearTimeout(this.expiryCheck);
    this.countdown = null;
    this.expiryCheck = null;
  }
}

/** "in 5 hours", "in 40 minutes", "in under a minute". */
export function formatExpiresIn(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  return `in ${hours} hour${hours === 1 ? '' : 's'}`;
}
