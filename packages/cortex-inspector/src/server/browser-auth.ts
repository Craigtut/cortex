/**
 * Browser access to the hub (docs/inspector/security.md, Browser UI):
 * one-time tokens exchanged for an HttpOnly, SameSite=Strict session cookie,
 * and the Host and Origin checks that keep other web pages and DNS rebinding
 * out.
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE = 'cortex_inspector';
const TOKEN_TTL_MS = 10 * 60_000;

export class BrowserAuth {
  private readonly tokens = new Map<string, number>();
  private readonly cookies = new Set<string>();

  constructor(private readonly port: () => number) {}

  /** A fresh one-time token for a UI URL. */
  mintToken(): string {
    const token = randomBytes(24).toString('base64url');
    this.tokens.set(token, Date.now() + TOKEN_TTL_MS);
    return token;
  }

  /** Spend a token; returns a new session cookie value, or null. */
  exchange(token: unknown): string | null {
    if (typeof token !== 'string') return null;
    const expires = this.tokens.get(token);
    this.tokens.delete(token);
    if (expires === undefined || expires < Date.now()) return null;
    const cookie = randomBytes(32).toString('base64url');
    this.cookies.add(cookie);
    return cookie;
  }

  cookieHeader(value: string): string {
    return `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/`;
  }

  isAuthenticated(req: IncomingMessage): boolean {
    const value = readCookie(req.headers.cookie, SESSION_COOKIE);
    return value !== null && this.cookies.has(value);
  }

  /** The Host header must name this hub on loopback. Defeats DNS rebinding. */
  hostAllowed(req: IncomingMessage): boolean {
    const host = req.headers.host;
    const port = this.port();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  /** A request carrying an Origin must carry this hub's own. */
  originAllowed(req: IncomingMessage, required: boolean): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return !required;
    const port = this.port();
    return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  }
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}
