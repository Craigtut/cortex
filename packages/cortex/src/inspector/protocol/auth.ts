/**
 * Mutual HMAC authentication between an app and the hub. Both sides prove
 * they hold the shared key without sending it; the role label in each proof
 * stops one side's proof being replayed as the other's.
 * Reference: docs/inspector/security.md.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** A fresh 32-byte nonce, base64url. */
export function createNonce(): string {
  return randomBytes(32).toString('base64url');
}

/** The hub's proof: HMAC(key, "hub" ‖ nonceA ‖ nonceH). */
export function hubProof(key: Buffer, nonceA: string, nonceH: string): string {
  return proof(key, 'hub', nonceA, nonceH);
}

/** The app's proof: HMAC(key, "app" ‖ nonceH ‖ nonceA). */
export function appProof(key: Buffer, nonceA: string, nonceH: string): string {
  return proof(key, 'app', nonceH, nonceA);
}

/** The bearer token MCP clients present to the hub's HTTP endpoint. */
export function mcpToken(key: Buffer): string {
  return createHmac('sha256', key).update('mcp').digest('base64url');
}

/** Constant-time comparison of two base64url proofs. */
export function proofsEqual(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(expected, 'base64url');
  const b = Buffer.from(actual, 'base64url');
  return a.length === b.length && timingSafeEqual(a, b);
}

function proof(key: Buffer, role: 'hub' | 'app', first: string, second: string): string {
  return createHmac('sha256', key)
    .update(role)
    .update('\0')
    .update(first)
    .update('\0')
    .update(second)
    .digest('base64url');
}
