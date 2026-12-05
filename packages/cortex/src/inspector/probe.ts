/**
 * The inspector probe: the one owner of inspection inside a Cortex process.
 *
 * Process-wide, like the model runtime it taps. Inert until a verified hub
 * attaches (or `CORTEX_INSPECT=record` is set): every emit checks
 * {@link InspectorProbe.active} first and returns. Agents register on create
 * and unregister on dispose; dialing starts with the first registration, so
 * importing Cortex starts nothing.
 *
 * States (docs/inspector/architecture.md): OFF, DORMANT, CONNECTED, ATTACHED,
 * with RECORDING orthogonal.
 */

import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { HubConnection, type ConnectionState } from './connection.js';
import { DiskSink } from './disk-sink.js';
import { inspectorPaths, readInspectorConfig, readInspectorKey, type InspectorPaths } from './key-file.js';
import {
  Recorder,
  type BlobFn,
  type InspectorRedactor,
  type RecordBuilder,
} from './recorder.js';
import type {
  AgentInfo,
  LoopInfo,
  RecordDataMap,
  RecordKind,
  RecordScope,
  SnapshotDomain,
} from './protocol/records.js';
import type { CommandMethod, CommandParams, HelloMessage } from './protocol/wire.js';

export type InspectorState = 'attached' | 'detached';

/**
 * One domain's snapshot from an agent; `loopPath` scopes per-loop domains.
 * `build` runs inside the record's emission, so large content can become
 * blobs that travel with it.
 */
export interface SnapshotPart {
  domain: SnapshotDomain;
  loopPath?: string;
  build(blob: BlobFn): unknown;
}

/** Lists an agent's snapshot parts on attach or on request. */
export type SnapshotProvider = (domains: readonly SnapshotDomain[] | undefined) => SnapshotPart[];

export interface AgentRegistration {
  label?: string;
  mode: AgentInfo['mode'];
  snapshot?: SnapshotProvider;
}

/** What an agent holds after registering. */
export interface AgentHandle {
  readonly agentId: string;
  /** `snapshot` lists the loop's own parts; their loopPath defaults to the loop's. */
  registerLoop(loop: Omit<LoopInfo, 'agentId'>, snapshot?: SnapshotProvider): void;
  unregisterLoop(loopPath: string): void;
  setSnapshotProvider(provider: SnapshotProvider): void;
  dispose(): void;
}

export interface ProbeOptions {
  paths?: InspectorPaths;
  env?: Record<string, string | undefined>;
  appName?: string;
  /** Connection tuning, for tests. */
  connection?: { dialIntervalMs?: number; maxBackoffMs?: number; authTimeoutMs?: number; queueCapBytes?: number };
  recorder?: { now?: () => number };
}

interface AgentEntry {
  info: AgentInfo;
  loops: Map<string, LoopInfo>;
  snapshot: SnapshotProvider | undefined;
  loopSnapshots: Map<string, SnapshotProvider>;
}

export class InspectorProbe {
  /**
   * True while attached or recording. Instrumentation reads this before any
   * capture work; when false nothing is built, hashed, or sent.
   */
  active = false;

  private options: ProbeOptions;
  private pathsValue: InspectorPaths | null;
  private recorder: Recorder;
  private connection: HubConnection | null = null;
  private disk: DiskSink | null = null;
  private attached = false;
  private hardOff = false;
  private started = false;
  private nextAgent = 1;
  private nextCall = 1;
  private readonly startedAt = Date.now();
  private readonly agents = new Map<string, AgentEntry>();
  private readonly listeners = new Set<(state: InspectorState) => void>();

  constructor(options: ProbeOptions = {}) {
    this.options = options;
    this.pathsValue = options.paths ?? null;
    this.recorder = this.createRecorder();
  }

  /**
   * Resolved on first use, never at import: the probe is a module singleton,
   * and a consumer (or its tests) may not have the home directory ready yet.
   */
  private get paths(): InspectorPaths {
    this.pathsValue ??= inspectorPaths();
    return this.pathsValue;
  }

  // -------------------------------------------------------------------------
  // Emission
  // -------------------------------------------------------------------------

  /** Record one event. No-op unless active; never throws. */
  emit<K extends RecordKind>(kind: K, scope: RecordScope, build: RecordBuilder<K>): void {
    if (!this.active) return;
    this.recorder.emit(kind, scope, build);
  }

  /** A fresh call id for an LLM request. */
  nextCallId(): string {
    return `c${this.nextCall++}`;
  }

  /** Forget a content object's cached hash after mutating it in place. */
  invalidate(content: object): void {
    this.recorder.invalidate(content);
  }

  // -------------------------------------------------------------------------
  // Configuration and lifecycle
  // -------------------------------------------------------------------------

  /**
   * Turn the probe off for the life of the process. A consumer's
   * `inspector: { enabled: false }` lands here; it wins over the env var.
   */
  disable(): void {
    if (this.hardOff) return;
    this.hardOff = true;
    this.connection?.stop();
    this.connection = null;
    this.disk?.close();
    this.disk = null;
    this.setAttached(false);
    this.active = false;
  }

  get disabled(): boolean {
    return this.hardOff;
  }

  setRedactor(redact: InspectorRedactor | undefined): void {
    this.recorder.setRedactor(redact);
  }

  /** The connection state, for diagnostics and tests. */
  get connectionState(): ConnectionState | 'off' {
    return this.connection?.state ?? 'off';
  }

  get isAttached(): boolean {
    return this.attached;
  }

  get recordingDir(): string | null {
    return this.disk?.dir ?? null;
  }

  /** Subscribe to attach and detach. Returns an unsubscribe function. */
  onStateChange(listener: (state: InspectorState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerAgent(registration: AgentRegistration): AgentHandle {
    const agentId = `a${this.nextAgent++}`;
    const info: AgentInfo = {
      agentId,
      label: registration.label ?? this.appName(),
      mode: registration.mode,
    };
    const entry: AgentEntry = { info, loops: new Map(), snapshot: registration.snapshot, loopSnapshots: new Map() };
    this.agents.set(agentId, entry);
    this.ensureStarted();
    this.emit('agent.registered', { agentId }, { ...info, cortexVersion: cortexVersion() });
    this.topologyChanged();

    return {
      agentId,
      registerLoop: (loop, snapshot) => {
        const full: LoopInfo = { ...loop, agentId };
        entry.loops.set(loop.loopPath, full);
        if (snapshot) entry.loopSnapshots.set(loop.loopPath, snapshot);
        else entry.loopSnapshots.delete(loop.loopPath);
        this.emit('loop.created', { agentId, loopPath: loop.loopPath }, full);
        this.topologyChanged();
      },
      unregisterLoop: (loopPath) => {
        entry.loopSnapshots.delete(loopPath);
        if (!entry.loops.delete(loopPath)) return;
        this.emit('loop.disposed', { agentId, loopPath }, { agentId, loopPath });
        this.topologyChanged();
      },
      setSnapshotProvider: (provider) => {
        entry.snapshot = provider;
      },
      dispose: () => {
        if (!this.agents.delete(agentId)) return;
        this.emit('agent.disposed', { agentId }, { agentId });
        this.topologyChanged();
      },
    };
  }

  /**
   * Reset to a fresh state with new options. Tests only: stops any
   * connection and recording, forgets agents and listeners.
   */
  resetForTesting(options: ProbeOptions = {}): void {
    this.connection?.stop();
    this.disk?.close();
    this.connection = null;
    this.disk = null;
    this.options = options;
    this.pathsValue = options.paths ?? null;
    this.recorder = this.createRecorder();
    this.attached = false;
    this.active = false;
    this.hardOff = false;
    this.started = false;
    this.nextAgent = 1;
    this.nextCall = 1;
    this.agents.clear();
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private createRecorder(): Recorder {
    return new Recorder({
      ...(this.options.recorder?.now ? { now: this.options.recorder.now } : {}),
      onError: (site, error) => {
        // Report through the stream itself, but never recursively.
        if (site.startsWith('emit:probe.error')) return;
        this.recorder.emit('probe.error', { agentId: null }, { site, message: errorText(error) });
      },
    });
  }

  private ensureStarted(): void {
    if (this.started || this.hardOff) return;
    this.started = true;
    const env = this.options.env ?? process.env;
    const mode = env['CORTEX_INSPECT']?.trim().toLowerCase();
    if (mode === 'off' || mode === '0' || mode === 'false') {
      this.disable();
      return;
    }
    if (mode === 'record') this.startRecording(env['CORTEX_INSPECT_DIR']?.trim() || this.paths.recordings);

    this.connection = new HubConnection({
      readKey: () => readInspectorKey(this.paths),
      readPort: () => readInspectorConfig(this.paths).port,
      hello: () => this.hello(),
      onCommand: (method, params) => this.handleCommand(method, params),
      onDisconnect: () => this.setAttached(false),
      makeGap: (data) => this.recorder.envelope('stream.gap', { agentId: null }, data) as never,
      ...this.options.connection,
    });
    this.connection.start();
  }

  private startRecording(recordingsDir: string): void {
    try {
      this.disk = new DiskSink({
        recordingsDir,
        hello: { ...this.hello(), recording: true },
        makeGap: (data) => this.recorder.envelope('stream.gap', { agentId: null }, data) as never,
      });
      this.recorder.addSink(this.disk);
      this.active = true;
      this.recorder.emit('probe.state', { agentId: null }, { state: 'recording' });
    } catch {
      // Recording could not start (unwritable directory): stay dormant.
      this.disk = null;
    }
  }

  private async handleCommand(
    method: CommandMethod,
    params: CommandParams[CommandMethod] | undefined,
  ): Promise<void> {
    switch (method) {
      case 'enable':
        this.setAttached(true);
        return;
      case 'disable':
        this.connection?.flush();
        this.setAttached(false);
        return;
      case 'snapshot':
        if (!this.attached) throw new Error('not attached');
        this.emitSnapshots('command', (params as CommandParams['snapshot'] | undefined)?.domains as SnapshotDomain[] | undefined);
        return;
      default:
        throw new Error(`unknown command ${String(method)}`);
    }
  }

  private setAttached(attached: boolean): void {
    if (this.attached === attached) return;
    const connection = this.connection;
    if (attached) {
      if (!connection) return;
      this.attached = true;
      this.recorder.addSink(connection);
      this.active = true;
      this.recorder.emit('probe.state', { agentId: null }, { state: 'attached' });
      this.emitTopology();
      this.emitSnapshots('attach', undefined);
    } else {
      this.attached = false;
      if (connection) {
        this.recorder.emit('probe.state', { agentId: null }, { state: 'detached' });
        connection.flush();
        this.recorder.removeSink(connection);
      }
      this.active = this.disk !== null;
    }
    for (const listener of this.listeners) {
      try {
        listener(attached ? 'attached' : 'detached');
      } catch {
        // A consumer listener never breaks the probe.
      }
    }
  }

  private emitTopology(): void {
    for (const entry of this.agents.values()) {
      this.recorder.emit('agent.registered', { agentId: entry.info.agentId }, { ...entry.info, cortexVersion: cortexVersion() });
      for (const loop of entry.loops.values()) {
        this.recorder.emit('loop.created', { agentId: loop.agentId, loopPath: loop.loopPath }, loop);
      }
    }
  }

  private emitSnapshots(reason: 'attach' | 'command', domains: readonly SnapshotDomain[] | undefined): void {
    for (const entry of this.agents.values()) {
      const agentId = entry.info.agentId;
      const providers: Array<[SnapshotProvider, string | undefined]> = [
        ...(entry.snapshot ? [[entry.snapshot, undefined] as [SnapshotProvider, undefined]] : []),
        ...[...entry.loopSnapshots].map(([loopPath, provider]) => [provider, loopPath] as [SnapshotProvider, string]),
      ];
      for (const [provider, defaultLoopPath] of providers) {
        // Each part is its own record, so one large domain cannot crowd out the rest.
        let parts: SnapshotPart[];
        try {
          parts = provider(domains);
        } catch (err) {
          this.recorder.emit('probe.error', { agentId }, { site: 'snapshot', message: errorText(err) });
          continue;
        }
        for (const part of parts) {
          const loopPath = part.loopPath ?? defaultLoopPath;
          const scope: RecordScope = loopPath ? { agentId, loopPath } : { agentId };
          this.recorder.emit('state.snapshot', scope, (blob) => ({ reason, domain: part.domain, data: part.build(blob) }));
        }
      }
    }
  }

  private topologyChanged(): void {
    if (!this.attached) this.connection?.sendHello();
  }

  private hello(): HelloMessage {
    const agents: AgentInfo[] = [];
    const loops: LoopInfo[] = [];
    for (const entry of this.agents.values()) {
      agents.push(entry.info);
      loops.push(...entry.loops.values());
    }
    return {
      t: 'hello',
      pid: process.pid,
      appName: this.appName(),
      cortexVersion: cortexVersion(),
      platform: process.platform,
      nodeVersion: process.version,
      startedAt: this.startedAt,
      agents,
      loops,
      recording: this.disk !== null,
    };
  }

  private appName(): string {
    if (this.options.appName) return this.options.appName;
    const script = process.argv[1];
    return script ? basename(script).replace(/\.[cm]?[jt]s$/, '') : process.title;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let cachedVersion: string | null = null;

/** This package's version, read once from its package.json. */
function cortexVersion(): string {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const require = createRequire(import.meta.url);
    cachedVersion = (require('../../package.json') as { version?: string }).version ?? 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

/** The process-wide probe every instrumentation site uses. */
export const inspectorProbe = new InspectorProbe();

/** Shorthand for record data typing at call sites. */
export type InspectorRecordData<K extends RecordKind> = RecordDataMap[K];
