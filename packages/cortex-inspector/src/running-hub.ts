/**
 * Talking to a hub that is already running, from the command line: request a
 * fresh UI link with a key-file proof. Returns null when no hub answers.
 */

import { readInspectorKey, type InspectorPaths } from '@animus-labs/cortex/inspector';
import { LINK_PROOF_HEADER, makeLinkProof } from './server/link-proof.js';

export type LinkResult = { kind: 'link'; url: string } | { kind: 'none' } | { kind: 'refused'; reason: string };

export async function requestLink(paths: InspectorPaths, port: number): Promise<LinkResult> {
  const key = readInspectorKey(paths);
  if (!key) return { kind: 'none' };
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/link`, {
      method: 'POST',
      headers: { [LINK_PROOF_HEADER]: makeLinkProof(key) },
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    return { kind: 'none' };
  }
  const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (res.ok && body.url) return { kind: 'link', url: body.url };
  return { kind: 'refused', reason: body.error ?? `HTTP ${res.status}` };
}
