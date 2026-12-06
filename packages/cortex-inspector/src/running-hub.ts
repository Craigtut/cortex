/**
 * Talking to a hub that is already running, from the command line, with a
 * key-file proof: request a fresh UI link, or ask it to apply retention.
 */

import { readInspectorKey, type InspectorPaths } from '@animus-labs/cortex/inspector';
import { LINK_PROOF_HEADER, makeLinkProof } from './server/link-proof.js';
import type { PruneResult } from './store/retention.js';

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

export type PruneRequest = { kind: 'pruned'; result: PruneResult } | { kind: 'none' } | { kind: 'refused'; reason: string };

/** Ask a running hub to prune, so its in-memory sessions stay in step. `none` when no hub answers. */
export async function requestPrune(paths: InspectorPaths, port: number): Promise<PruneRequest> {
  const key = readInspectorKey(paths);
  if (!key) return { kind: 'none' };
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/prune`, {
      method: 'POST',
      headers: { [LINK_PROOF_HEADER]: makeLinkProof(key) },
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    return { kind: 'none' };
  }
  const body = (await res.json().catch(() => ({}))) as PruneResult & { error?: string };
  if (res.ok) return { kind: 'pruned', result: body };
  return { kind: 'refused', reason: body.error ?? `HTTP ${res.status}` };
}
