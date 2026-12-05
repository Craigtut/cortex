/**
 * Disk recording for hubless capture (`CORTEX_INSPECT=record`). Writes the
 * same records a live hub would receive to
 * `<recordings>/<startedAt>-<pid>/`: `meta.json`, `records.jsonl`, and
 * `blobs/<hash[0:2]>/<hash>.json`. The hub imports a recording like a live
 * session that has ended.
 *
 * Writes are batched in memory and flushed synchronously on a short unref'd
 * interval and at exit, so a crash loses at most one interval and nothing
 * here keeps the process alive. A size cap stops capture with a final gap
 * marker rather than filling the disk.
 */

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnyRecord, RecordDataMap } from './protocol/records.js';
import type { HelloMessage } from './protocol/wire.js';
import type { RecordSink, SinkEntry } from './recorder.js';

export interface DiskSinkOptions {
  recordingsDir: string;
  hello: HelloMessage;
  makeGap(data: RecordDataMap['stream.gap']): AnyRecord;
  capBytes?: number;
  flushIntervalMs?: number;
  onError?: (error: unknown) => void;
}

const DEFAULT_CAP_BYTES = 1024 * 1024 * 1024;
const DEFAULT_FLUSH_MS = 250;

export class DiskSink implements RecordSink {
  readonly dir: string;
  private readonly recordsFile: string;
  private readonly blobsDir: string;
  private readonly written = new Set<string>();
  private readonly createdBlobDirs = new Set<string>();
  private lines: string[] = [];
  private blobs: Array<{ hash: string; json: string }> = [];
  private bytes = 0;
  private stopped = false;
  private dropped: { dropped: number; fromSeq: number; toSeq: number } | null = null;
  private readonly timer: NodeJS.Timeout;
  private readonly capBytes: number;
  private readonly exitHandler = (): void => this.flush();

  constructor(private readonly options: DiskSinkOptions) {
    this.capBytes = options.capBytes ?? DEFAULT_CAP_BYTES;
    this.dir = join(options.recordingsDir, `${options.hello.startedAt}-${options.hello.pid}`);
    this.recordsFile = join(this.dir, 'records.jsonl');
    this.blobsDir = join(this.dir, 'blobs');
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(this.dir, 'meta.json'),
      JSON.stringify({ ...options.hello, recordingStartedAt: Date.now() }, null, 2) + '\n',
      { mode: 0o600 },
    );
    this.timer = setInterval(() => this.flush(), options.flushIntervalMs ?? DEFAULT_FLUSH_MS);
    this.timer.unref();
    process.on('exit', this.exitHandler);
  }

  write(entry: SinkEntry): void {
    if (this.stopped) {
      this.noteDrop(entry.record.seq);
      return;
    }
    let size = 0;
    const fresh: Array<{ hash: string; json: string }> = [];
    for (const blob of entry.blobs) {
      if (this.written.has(blob.hash)) continue;
      const json = blob.json();
      fresh.push({ hash: blob.hash, json });
      size += json.length;
    }
    const line = JSON.stringify(entry.record) + '\n';
    size += line.length;

    if (this.bytes + size > this.capBytes) {
      this.stopped = true;
      this.noteDrop(entry.record.seq);
      return;
    }
    this.bytes += size;
    for (const blob of fresh) {
      this.written.add(blob.hash);
      this.blobs.push(blob);
    }
    this.lines.push(line);
  }

  /** Write everything buffered. Safe to call any time, including at exit. */
  flush(): void {
    try {
      for (const blob of this.blobs) {
        const shard = join(this.blobsDir, blob.hash.slice(0, 2));
        if (!this.createdBlobDirs.has(shard)) {
          mkdirSync(shard, { recursive: true, mode: 0o700 });
          this.createdBlobDirs.add(shard);
        }
        const file = join(shard, `${blob.hash}.json`);
        if (!existsSync(file)) writeFileSync(file, blob.json, { mode: 0o600 });
      }
      this.blobs = [];
      if (this.stopped && this.dropped) {
        const gap = this.dropped;
        this.dropped = null;
        this.lines.push(JSON.stringify(this.options.makeGap({ ...gap, reason: 'disk_cap' })) + '\n');
      }
      if (this.lines.length > 0) {
        appendFileSync(this.recordsFile, this.lines.join(''), { mode: 0o600 });
        this.lines = [];
      }
    } catch (err) {
      this.options.onError?.(err);
    }
  }

  /** Flush and stop writing. */
  close(): void {
    this.flush();
    clearInterval(this.timer);
    process.off('exit', this.exitHandler);
    this.stopped = true;
  }

  private noteDrop(seq: number): void {
    if (this.dropped) {
      this.dropped.dropped++;
      this.dropped.toSeq = seq;
    } else {
      this.dropped = { dropped: 1, fromSeq: seq, toSeq: seq };
    }
  }
}
