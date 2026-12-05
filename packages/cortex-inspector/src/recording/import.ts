/**
 * Import a disk recording (`CORTEX_INSPECT=record`) as an ended session.
 * The same records go through the same ingest as a live connection.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AnyRecord, HelloMessage } from '@animus-labs/cortex/inspector';
import type { Store } from '../store/store.js';
import { Sessions } from '../model/sessions.js';

export interface ImportResult {
  sessionId: string;
  records: number;
  blobs: number;
}

export function importRecording(dir: string, store: Store, sessions: Sessions): ImportResult {
  const metaPath = join(dir, 'meta.json');
  const recordsPath = join(dir, 'records.jsonl');
  if (!existsSync(metaPath) || !existsSync(recordsPath)) {
    throw new Error(`Not a Cortex inspector recording: ${dir} (expected meta.json and records.jsonl)`);
  }
  const hello = JSON.parse(readFileSync(metaPath, 'utf8')) as HelloMessage;
  const sessionId = Sessions.idFor(hello) || basename(dir);

  let blobCount = 0;
  const blobsDir = join(dir, 'blobs');
  if (existsSync(blobsDir)) {
    for (const prefix of readdirSync(blobsDir)) {
      const items: Array<{ hash: string; json: string }> = [];
      for (const file of readdirSync(join(blobsDir, prefix))) {
        if (!file.endsWith('.json')) continue;
        items.push({ hash: file.slice(0, -'.json'.length), json: readFileSync(join(blobsDir, prefix, file), 'utf8') });
      }
      store.insertBlobs(items);
      blobCount += items.length;
    }
  }

  sessions.open(sessionId, hello, 'recording');
  let count = 0;
  let batch: AnyRecord[] = [];
  for (const line of readFileSync(recordsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      batch.push(JSON.parse(line) as AnyRecord);
    } catch {
      continue; // A torn final line from a crash.
    }
    if (batch.length >= 1000) {
      sessions.ingest(sessionId, batch);
      count += batch.length;
      batch = [];
    }
  }
  sessions.ingest(sessionId, batch);
  count += batch.length;
  const last = batch[batch.length - 1];
  store.endSession(sessionId, last?.ts ?? hello.startedAt);
  return { sessionId, records: count, blobs: blobCount };
}
