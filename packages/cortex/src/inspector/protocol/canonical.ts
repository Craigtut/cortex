/**
 * Canonical JSON and content hashing for inspector blobs. Shared by the probe
 * and the hub so the same content always gets the same {@link BlobRef}.
 */

import { createHash } from 'node:crypto';
import type { BlobRef } from './records.js';

/**
 * JSON with object keys sorted at every level, so equal content serializes
 * identically whatever order its keys were built in. Follows JSON.stringify
 * for everything else: `toJSON` is honored, undefined and functions are
 * dropped from objects (null in arrays), bigints become strings, and a cycle
 * is cut with the string "[Circular]" instead of throwing.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, new WeakSet())) ?? 'null';
}

/** The blob id for canonical JSON text. */
export function hashCanonical(json: string): BlobRef {
  return createHash('sha256').update(json).digest().subarray(0, 16).toString('base64url');
}

/** Canonicalize and hash in one step. */
export function blobOf(value: unknown): { hash: BlobRef; json: string } {
  const json = canonicalJson(value);
  return { hash: hashCanonical(json), json };
}

function normalize(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }

  const obj = value as Record<string, unknown> & { toJSON?: () => unknown };
  if (typeof obj.toJSON === 'function') return normalize(obj.toJSON(), seen);
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => {
        const normalized = normalize(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }
    if (ArrayBuffer.isView(obj)) {
      return Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength).toString('base64');
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const normalized = normalize(obj[key], seen);
      if (normalized !== undefined) out[key] = normalized;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}
