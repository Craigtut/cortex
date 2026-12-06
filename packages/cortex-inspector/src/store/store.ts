/**
 * The hub's durable store: sessions, the raw record stream of each, and
 * content-addressed blobs shared across sessions. SQLite through node:sqlite.
 *
 * The store keeps records exactly as they arrived. Everything derived (calls,
 * exchanges, cache verdicts, memory state) is folded from these records by the
 * session model, so a live session and an imported recording of the same
 * stream end up identical.
 */

import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import type { AnyRecord, HelloMessage } from '@animus-labs/cortex/inspector';

// Loaded as a builtin at runtime: node:sqlite has no bare-name form, and
// bundlers and test runners that strip the node: prefix cannot resolve it.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export type SessionSource = 'live' | 'recording';

export interface SessionRow {
  id: string;
  appName: string;
  pid: number;
  cortexVersion: string;
  platform: string;
  nodeVersion: string;
  startedAt: number;
  connectedAt: number;
  endedAt: number | null;
  source: SessionSource;
  lastSeq: number;
}

const BLOB_REF = /"([A-Za-z0-9_-]{22})"/g;

function restrictMode(file: string): void {
  try {
    if (process.platform !== 'win32' && existsSync(file)) chmodSync(file, 0o600);
  } catch {
    // Best effort: the inspector directory is already owner-only.
  }
}

const MIGRATIONS: string[] = [
  `CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     app_name TEXT NOT NULL,
     pid INTEGER NOT NULL,
     cortex_version TEXT NOT NULL,
     platform TEXT NOT NULL,
     node_version TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     connected_at INTEGER NOT NULL,
     ended_at INTEGER,
     source TEXT NOT NULL,
     hello TEXT NOT NULL,
     last_seq INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE records (
     session_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     ts INTEGER NOT NULL,
     kind TEXT NOT NULL,
     loop_path TEXT,
     run_id TEXT,
     call_id TEXT,
     envelope TEXT NOT NULL,
     PRIMARY KEY (session_id, seq)
   ) WITHOUT ROWID;
   CREATE INDEX records_kind ON records (session_id, kind, ts);
   CREATE INDEX records_call ON records (call_id) WHERE call_id IS NOT NULL;
   CREATE TABLE blobs (
     hash TEXT PRIMARY KEY,
     json TEXT NOT NULL,
     size INTEGER NOT NULL
   ) WITHOUT ROWID;`,
];

export class Store {
  private readonly db: DatabaseSyncType;
  private readonly stmt: {
    upsertSession: StatementSync;
    endSession: StatementSync;
    insertRecord: StatementSync;
    insertBlob: StatementSync;
    getBlob: StatementSync;
    blobSize: StatementSync;
    hasBlob: StatementSync;
    session: StatementSync;
    sessions: StatementSync;
    records: StatementSync;
    bumpSeq: StatementSync;
  };

  /**
   * `readOnly` opens an existing store without migrating or writing, for
   * readers beside the hub (the MCP server when no hub runs). Write methods
   * throw on a read-only store.
   */
  constructor(path: string, options: { readOnly?: boolean } = {}) {
    if (options.readOnly) {
      this.db = new DatabaseSync(path, { readOnly: true });
    } else {
      this.db = new DatabaseSync(path);
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
      // Owner-only, like the key (docs/inspector/security.md): it holds full prompts and tool output.
      if (path !== ':memory:') for (const file of [path, `${path}-wal`, `${path}-shm`]) restrictMode(file);
      this.migrate();
    }
    this.stmt = {
      upsertSession: this.db.prepare(
        `INSERT INTO sessions (id, app_name, pid, cortex_version, platform, node_version, started_at, connected_at, ended_at, source, hello)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET connected_at = excluded.connected_at, ended_at = NULL, hello = excluded.hello`,
      ),
      endSession: this.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?'),
      insertRecord: this.db.prepare(
        `INSERT OR IGNORE INTO records (session_id, seq, ts, kind, loop_path, run_id, call_id, envelope)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertBlob: this.db.prepare('INSERT OR IGNORE INTO blobs (hash, json, size) VALUES (?, ?, ?)'),
      getBlob: this.db.prepare('SELECT json FROM blobs WHERE hash = ?'),
      blobSize: this.db.prepare('SELECT size FROM blobs WHERE hash = ?'),
      hasBlob: this.db.prepare('SELECT 1 AS present FROM blobs WHERE hash = ?'),
      session: this.db.prepare('SELECT * FROM sessions WHERE id = ?'),
      sessions: this.db.prepare('SELECT * FROM sessions ORDER BY started_at DESC'),
      records: this.db.prepare('SELECT envelope FROM records WHERE session_id = ? AND seq > ? ORDER BY seq'),
      bumpSeq: this.db.prepare('UPDATE sessions SET last_seq = MAX(last_seq, ?) WHERE id = ?'),
    };
  }

  /** Create or reopen the session for a process (a reconnect joins its old session). */
  openSession(id: string, hello: HelloMessage, source: SessionSource, connectedAt = Date.now()): void {
    this.stmt.upsertSession.run(
      id,
      hello.appName,
      hello.pid,
      hello.cortexVersion,
      hello.platform,
      hello.nodeVersion,
      hello.startedAt,
      connectedAt,
      source,
      JSON.stringify(hello),
    );
  }

  endSession(id: string, endedAt = Date.now()): void {
    this.stmt.endSession.run(endedAt, id);
  }

  session(id: string): SessionRow | undefined {
    const row = this.stmt.session.get(id);
    return row ? toSessionRow(row) : undefined;
  }

  sessions(): SessionRow[] {
    return this.stmt.sessions.all().map(toSessionRow);
  }

  hello(id: string): HelloMessage | undefined {
    const row = this.stmt.session.get(id) as { hello?: string } | undefined;
    return row?.hello ? (JSON.parse(row.hello) as HelloMessage) : undefined;
  }

  /** Append records in one transaction; duplicates (same session and seq) are ignored. */
  insertRecords(sessionId: string, records: readonly AnyRecord[]): void {
    if (records.length === 0) return;
    this.transaction(() => {
      let maxSeq = 0;
      for (const record of records) {
        const data = record.data as { callId?: unknown };
        this.stmt.insertRecord.run(
          sessionId,
          record.seq,
          record.ts,
          record.kind,
          record.scope.loopPath ?? null,
          record.scope.runId ?? null,
          typeof data.callId === 'string' ? data.callId : null,
          JSON.stringify(record),
        );
        if (record.seq > maxSeq) maxSeq = record.seq;
      }
      this.stmt.bumpSeq.run(maxSeq, sessionId);
    });
  }

  insertBlobs(items: ReadonlyArray<{ hash: string; json: string }>): void {
    if (items.length === 0) return;
    this.transaction(() => {
      for (const item of items) this.stmt.insertBlob.run(item.hash, item.json, Buffer.byteLength(item.json));
    });
  }

  blob(hash: string): string | undefined {
    const row = this.stmt.getBlob.get(hash) as { json: string } | undefined;
    return row?.json;
  }

  blobSize(hash: string): number | undefined {
    const row = this.stmt.blobSize.get(hash) as { size: number } | undefined;
    return row?.size;
  }

  hasBlob(hash: string): boolean {
    return this.stmt.hasBlob.get(hash) !== undefined;
  }

  /** Records of a session after `afterSeq`, in order. */
  *records(sessionId: string, afterSeq = 0): Generator<AnyRecord> {
    for (const row of this.stmt.records.iterate(sessionId, afterSeq)) {
      yield JSON.parse((row as { envelope: string }).envelope) as AnyRecord;
    }
  }

  /** What each session occupies (its records) and what all blobs occupy, in bytes of JSON. */
  footprint(): { sessions: Array<{ id: string; startedAt: number; endedAt: number | null; recordBytes: number }>; blobBytes: number } {
    const sessions = this.db
      .prepare(
        `SELECT s.id AS id, s.started_at AS startedAt, s.ended_at AS endedAt, COALESCE(SUM(LENGTH(r.envelope)), 0) AS recordBytes
         FROM sessions s LEFT JOIN records r ON r.session_id = s.id GROUP BY s.id`,
      )
      .all() as Array<{ id: string; startedAt: number; endedAt: number | null; recordBytes: number }>;
    const blobs = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM blobs').get() as { bytes: number };
    return { sessions, blobBytes: blobs.bytes };
  }

  /** Delete sessions and their records. Blobs stay until `deleteOrphanBlobs`. */
  deleteSessions(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const records = this.db.prepare('DELETE FROM records WHERE session_id = ?');
    const sessions = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    this.transaction(() => {
      for (const id of ids) {
        records.run(id);
        sessions.run(id);
      }
    });
  }

  /**
   * Delete blobs no remaining record refers to. A blob ref is a 22-character
   * base64url hash; any such token in a record envelope, or in a blob that is
   * a JSON array (the tool-list hash refers to its tools that way), keeps the
   * blob. Every array blob is scanned, referenced or not, and a coincidental
   * match only keeps a blob longer: both err toward keeping.
   */
  deleteOrphanBlobs(): { deleted: number; bytes: number } {
    const referenced = new Set<string>();
    const scan = (json: string) => {
      for (const match of json.matchAll(BLOB_REF)) referenced.add(match[1]!);
    };
    for (const row of this.db.prepare('SELECT envelope FROM records').iterate()) scan((row as { envelope: string }).envelope);
    for (const row of this.db.prepare("SELECT json FROM blobs WHERE json LIKE '[%' AND size < 1048576").iterate()) {
      scan((row as { json: string }).json);
    }
    let deleted = 0;
    let bytes = 0;
    const remove = this.db.prepare('DELETE FROM blobs WHERE hash = ?');
    const doomed = (this.db.prepare('SELECT hash, size FROM blobs').all() as Array<{ hash: string; size: number }>).filter((b) => !referenced.has(b.hash));
    this.transaction(() => {
      for (const blob of doomed) {
        remove.run(blob.hash);
        deleted++;
        bytes += blob.size;
      }
    });
    return { deleted, bytes };
  }

  /** Which of `hashes` contain `needle` (case-insensitive), checked in SQL. */
  blobsContaining(hashes: readonly string[], needle: string): Set<string> {
    const found = new Set<string>();
    const lower = needle.toLowerCase();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT hash FROM blobs WHERE hash IN (${chunk.map(() => '?').join(',')}) AND instr(lower(json), ?) > 0`)
        .all(...chunk, lower) as Array<{ hash: string }>;
      for (const row of rows) found.add(row.hash);
    }
    return found;
  }

  /** Give freed pages back to the filesystem. Slow on a large store; for explicit prunes. */
  vacuum(): void {
    this.db.exec('VACUUM');
  }

  close(): void {
    this.db.close();
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
    const row = this.db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
    let version = row?.version ?? 0;
    if (!row) this.db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
    while (version < MIGRATIONS.length) {
      const migration = MIGRATIONS[version]!;
      this.transaction(() => {
        this.db.exec(migration);
        this.db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      });
      version++;
    }
  }
}

function toSessionRow(raw: unknown): SessionRow {
  const row = raw as Record<string, unknown>;
  return {
    id: String(row['id']),
    appName: String(row['app_name']),
    pid: Number(row['pid']),
    cortexVersion: String(row['cortex_version']),
    platform: String(row['platform']),
    nodeVersion: String(row['node_version']),
    startedAt: Number(row['started_at']),
    connectedAt: Number(row['connected_at']),
    endedAt: row['ended_at'] === null ? null : Number(row['ended_at']),
    source: row['source'] === 'recording' ? 'recording' : 'live',
    lastSeq: Number(row['last_seq']),
  };
}
