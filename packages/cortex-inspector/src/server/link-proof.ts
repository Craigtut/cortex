/**
 * Fresh UI links for a running hub, requested from the command line
 * (`cortex-inspector open`). The CLI proves it can read the inspector key
 * file, which only the owning user can, with an HMAC over a timestamp. The
 * hub accepts each proof once, within a short window.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const LINK_PROOF_HEADER = 'x-cortex-inspector-proof';
const WINDOW_MS = 60_000;

export function makeLinkProof(key: Buffer, now = Date.now()): string {
  return `${now}.${sign(key, now)}`;
}

export class LinkProofVerifier {
  private readonly seen = new Map<string, number>();

  constructor(private readonly key: () => Buffer) {}

  verify(header: unknown, now = Date.now()): boolean {
    if (typeof header !== 'string') return false;
    const [tsText, mac] = header.split('.');
    const ts = Number(tsText);
    if (!Number.isFinite(ts) || !mac || Math.abs(now - ts) > WINDOW_MS) return false;
    const expected = Buffer.from(sign(this.key(), ts), 'hex');
    const given = Buffer.from(mac, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    for (const [proof, at] of this.seen) if (now - at > WINDOW_MS * 2) this.seen.delete(proof);
    if (this.seen.has(header)) return false;
    this.seen.set(header, now);
    return true;
  }
}

function sign(key: Buffer, ts: number): string {
  return createHmac('sha256', key).update(`cortex-inspector:link:${ts}`).digest('hex');
}
