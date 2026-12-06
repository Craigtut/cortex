/**
 * Retention (docs/inspector/architecture.md, "Store"): whole sessions go by
 * age, then by total size, oldest first; then blobs nothing refers to. A
 * session still connected is never pruned. Disk recordings follow the same
 * policy.
 */

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.js';

export interface RetentionPolicy {
  maxAgeMs: number;
  maxBytes: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { maxAgeMs: 14 * 86_400_000, maxBytes: 2 * 1024 ** 3 };

export interface PruneResult {
  deletedSessions: string[];
  deletedBlobs: number;
  freedBytes: number;
  remainingBytes: number;
}

export function applyRetention(store: Store, options: { policy?: RetentionPolicy; protect?: ReadonlySet<string>; now?: number } = {}): PruneResult {
  const policy = options.policy ?? DEFAULT_RETENTION;
  const protect = options.protect ?? new Set<string>();
  const now = options.now ?? Date.now();
  const deleted: string[] = [];
  let deletedBlobs = 0;
  let freed = 0;

  const footprint = () => store.footprint();
  let { sessions, blobBytes } = footprint();
  const last = (s: { startedAt: number; endedAt: number | null }) => s.endedAt ?? s.startedAt;
  const prunable = () => sessions.filter((s) => !protect.has(s.id)).sort((a, b) => last(a) - last(b));
  const total = () => sessions.reduce((n, s) => n + s.recordBytes, 0) + blobBytes;

  const drop = (ids: string[]) => {
    if (ids.length === 0) return;
    const before = total();
    store.deleteSessions(ids);
    const gc = store.deleteOrphanBlobs();
    deletedBlobs += gc.deleted;
    deleted.push(...ids);
    ({ sessions, blobBytes } = footprint());
    freed += before - total();
  };

  drop(prunable().filter((s) => now - last(s) > policy.maxAgeMs).map((s) => s.id));

  // Over the size cap: drop the oldest tenth of what's left at a time, so a
  // large store needs a few blob collections rather than one per session.
  while (total() > policy.maxBytes) {
    const candidates = prunable();
    if (candidates.length === 0) break;
    drop(candidates.slice(0, Math.max(1, Math.ceil(candidates.length / 10))).map((s) => s.id));
  }

  return { deletedSessions: deleted, deletedBlobs, freedBytes: freed, remainingBytes: total() };
}

/**
 * Prune disk recordings (`CORTEX_INSPECT=record`) by the same policy. Only
 * directories that are recordings (they hold a meta.json) are ever removed.
 */
export function pruneRecordings(dir: string, options: { policy?: RetentionPolicy; now?: number } = {}): { deleted: string[] } {
  const policy = options.policy ?? DEFAULT_RETENTION;
  const now = options.now ?? Date.now();
  if (!existsSync(dir)) return { deleted: [] };
  const recordings = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'meta.json')))
    .map((d) => {
      const path = join(dir, d.name);
      const files = readdirSync(path).map((f) => statSync(join(path, f)));
      return { path, mtime: Math.max(...files.map((f) => f.mtimeMs)), bytes: files.reduce((n, f) => n + f.size, 0) };
    })
    .sort((a, b) => a.mtime - b.mtime);
  const deleted: string[] = [];
  let bytes = recordings.reduce((n, r) => n + r.bytes, 0);
  for (const r of recordings) {
    if (now - r.mtime <= policy.maxAgeMs && bytes <= policy.maxBytes) break;
    // Over the size cap only: never take a recording written to in the last hour (it may be live).
    if (now - r.mtime <= policy.maxAgeMs && now - r.mtime < 3_600_000) break;
    rmSync(r.path, { recursive: true, force: true });
    deleted.push(r.path);
    bytes -= r.bytes;
  }
  return { deleted };
}
