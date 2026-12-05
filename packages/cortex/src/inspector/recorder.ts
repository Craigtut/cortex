/**
 * The recorder stamps envelopes, turns content into deduplicated blobs, and
 * fans each record out to the active sinks. A record and the blobs it refers
 * to are handed to a sink as one {@link SinkEntry}, so a sink accepts or
 * drops them together and never holds a record whose blob it never received.
 */

import { canonicalJson, hashCanonical } from './protocol/canonical.js';
import { INSPECTOR_PROTOCOL_VERSION } from './protocol/version.js';
import type {
  AnyRecord,
  BlobRef,
  RecordDataMap,
  RecordEnvelope,
  RecordKind,
  RecordScope,
} from './protocol/records.js';

/** A blob referenced by a record: its hash, and its JSON computed on demand. */
export interface PendingBlob {
  hash: BlobRef;
  json(): string;
}

export interface SinkEntry {
  blobs: PendingBlob[];
  record: AnyRecord;
}

export interface RecordSink {
  /** Accept or drop the entry as a whole. Must not throw. */
  write(entry: SinkEntry): void;
}

/** Turns a value into a blob ref inside a record builder. */
export type BlobFn = (value: unknown) => BlobRef;

/** Record data, or a builder that receives the blob function. */
export type RecordBuilder<K extends RecordKind> = RecordDataMap[K] | ((blob: BlobFn) => RecordDataMap[K]);

/** A consumer scrub hook, applied to blob content and record data before anything leaves the process. */
export type InspectorRedactor = (value: unknown) => unknown;

export interface RecorderOptions {
  now?: () => number;
  hrtime?: () => bigint;
  redact?: InspectorRedactor;
  /** Called with the recorder's own failures; it never throws to instrumentation sites. */
  onError?: (site: string, error: unknown) => void;
}

export class Recorder {
  private seq = 0;
  private readonly startHr: bigint;
  private readonly sinks = new Set<RecordSink>();
  /**
   * Hash per content object. Valid only while the object is not mutated after
   * first being hashed; a site that mutates content in place calls
   * {@link invalidate}.
   */
  private readonly hashes = new WeakMap<object, BlobRef>();
  private readonly now: () => number;
  private readonly hrtime: () => bigint;
  private redact: InspectorRedactor | undefined;
  private readonly onError: (site: string, error: unknown) => void;

  constructor(options: RecorderOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hrtime = options.hrtime ?? process.hrtime.bigint;
    this.redact = options.redact;
    this.onError = options.onError ?? (() => {});
    this.startHr = this.hrtime();
  }

  setRedactor(redact: InspectorRedactor | undefined): void {
    this.redact = redact;
  }

  addSink(sink: RecordSink): void {
    this.sinks.add(sink);
  }

  removeSink(sink: RecordSink): void {
    this.sinks.delete(sink);
  }

  get hasSinks(): boolean {
    return this.sinks.size > 0;
  }

  /** Forget a content object's cached hash after it was mutated in place. */
  invalidate(content: object): void {
    this.hashes.delete(content);
  }

  /** The next sequence number, for records a sink synthesizes (gap markers). */
  nextSeq(): number {
    return ++this.seq;
  }

  /** Build an envelope with a fresh seq and the current time. */
  envelope<K extends RecordKind>(kind: K, scope: RecordScope, data: RecordDataMap[K]): RecordEnvelope<K> {
    return {
      v: INSPECTOR_PROTOCOL_VERSION,
      seq: this.nextSeq(),
      ts: this.now(),
      hr: Number(this.hrtime() - this.startHr),
      kind,
      scope,
      data,
    };
  }

  /**
   * Record one event. A builder runs synchronously here, so its blobs and the
   * record reach each sink in one entry. Never throws.
   */
  emit<K extends RecordKind>(kind: K, scope: RecordScope, build: RecordBuilder<K>): void {
    if (this.sinks.size === 0) return;
    try {
      const blobs: PendingBlob[] = [];
      const seen = new Set<BlobRef>();
      const blob: BlobFn = (value) => {
        const pending = this.blob(value);
        if (!seen.has(pending.hash)) {
          seen.add(pending.hash);
          blobs.push(pending);
        }
        return pending.hash;
      };
      const raw = typeof build === 'function' ? (build as (b: BlobFn) => RecordDataMap[K])(blob) : build;
      const data = this.redact ? (this.redact(raw) as RecordDataMap[K]) : raw;
      const entry: SinkEntry = { blobs, record: this.envelope(kind, scope, data) as AnyRecord };
      for (const sink of this.sinks) {
        try {
          sink.write(entry);
        } catch (err) {
          this.onError('sink.write', err);
        }
      }
    } catch (err) {
      this.onError(`emit:${kind}`, err);
    }
  }

  private blob(value: unknown): PendingBlob {
    const cacheable = typeof value === 'object' && value !== null && !this.redact;
    if (cacheable) {
      const cached = this.hashes.get(value);
      if (cached) return { hash: cached, json: () => canonicalJson(value) };
    }
    const content = this.redact ? this.redact(value) : value;
    const json = canonicalJson(content);
    const hash = hashCanonical(json);
    if (cacheable) this.hashes.set(value, hash);
    return { hash, json: () => json };
  }
}
