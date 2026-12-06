/**
 * The bearer token the stdio MCP server presents to the running hub
 * (docs/inspector/security.md). Derived from the key file, so only a process
 * running as the key's owner can compute it. Accepted for read-only API
 * requests with no Origin header: a browser cannot send it, because a
 * cross-origin request carrying Authorization needs a CORS preflight the hub
 * never grants, and same-origin pages use the session cookie.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const CONTEXT = 'cortex-inspector:mcp';

export function mcpToken(key: Buffer): string {
  return createHmac('sha256', key).update(CONTEXT).digest('hex');
}

export function mcpBearerValid(req: IncomingMessage, key: Buffer): boolean {
  if (req.headers.origin !== undefined) return false;
  if (req.method !== 'GET') return false;
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice('Bearer '.length).trim());
  const expected = Buffer.from(mcpToken(key));
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
