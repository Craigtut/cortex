import { describe, it, expect } from 'vitest';
import { canonicalJson, blobOf, hashCanonical } from '../../../src/inspector/protocol/canonical.js';
import { appProof, createNonce, hubProof, proofsEqual } from '../../../src/inspector/protocol/auth.js';
import { randomBytes } from 'node:crypto';

describe('canonicalJson', () => {
  it('serializes equal content identically whatever the key order', () => {
    const a = { role: 'user', content: [{ type: 'text', text: 'hi' }], meta: { b: 1, a: 2 } };
    const b = { meta: { a: 2, b: 1 }, content: [{ text: 'hi', type: 'text' }], role: 'user' };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(blobOf(a).hash).toBe(blobOf(b).hash);
  });

  it('distinguishes different content', () => {
    expect(blobOf({ text: 'a' }).hash).not.toBe(blobOf({ text: 'b' }).hash);
  });

  it('follows JSON.stringify for undefined, functions, toJSON and bigint', () => {
    const value = { a: undefined, f: () => 1, d: new Date(0), n: 10n, arr: [undefined, 1] };
    expect(JSON.parse(canonicalJson(value))).toEqual({ arr: [null, 1], d: '1970-01-01T00:00:00.000Z', n: '10' });
  });

  it('cuts cycles instead of throwing', () => {
    const value: Record<string, unknown> = { name: 'x' };
    value['self'] = value;
    expect(JSON.parse(canonicalJson(value))).toEqual({ name: 'x', self: '[Circular]' });
  });

  it('keeps shared non-cyclic references', () => {
    const shared = { k: 1 };
    expect(JSON.parse(canonicalJson({ a: shared, b: shared }))).toEqual({ a: { k: 1 }, b: { k: 1 } });
  });

  it('produces 22-character base64url hashes', () => {
    expect(hashCanonical('"x"')).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe('inspector auth proofs', () => {
  const key = randomBytes(32);
  const nonceA = createNonce();
  const nonceH = createNonce();

  it('verifies a proof made with the same key', () => {
    expect(proofsEqual(hubProof(key, nonceA, nonceH), hubProof(key, nonceA, nonceH))).toBe(true);
  });

  it('rejects a proof made with another key', () => {
    expect(proofsEqual(hubProof(key, nonceA, nonceH), hubProof(randomBytes(32), nonceA, nonceH))).toBe(false);
  });

  it('rejects a reflected proof: the hub proof never passes as the app proof', () => {
    expect(proofsEqual(appProof(key, nonceA, nonceH), appProof(key, nonceA, nonceH))).toBe(true);
    expect(proofsEqual(appProof(key, nonceA, nonceH), hubProof(key, nonceA, nonceH))).toBe(false);
  });

  it('rejects non-string and malformed proofs', () => {
    expect(proofsEqual(hubProof(key, nonceA, nonceH), undefined)).toBe(false);
    expect(proofsEqual(hubProof(key, nonceA, nonceH), 'short')).toBe(false);
  });
});
