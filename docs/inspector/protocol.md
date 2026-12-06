# Inspector protocol

The contract between the probe and the hub. The types live in `packages/cortex/src/inspector/protocol/` and are exported as `@animus-labs/cortex/inspector`. This document is the reference. The TypeScript types are authoritative once they exist.

## Versioning

- `PROTOCOL_VERSION` is an integer, sent in the auth challenge.
- **Additive changes** (a new record kind, a new optional field) don't bump it. Consumers of records ignore unknown kinds and fields.
- **Breaking changes** bump it. The hub supports the current version and the one before it, and reports anything else as "update cortex-inspector" or "app's Cortex is too old".

## Envelope

```ts
interface RecordEnvelope<K extends RecordKind = RecordKind> {
  v: number;              // PROTOCOL_VERSION
  seq: number;            // per process, monotonic, never reused
  ts: number;             // epoch ms
  hr: number;             // monotonic ns offset within the process, for ordering
  kind: K;
  scope: RecordScope;
  data: RecordData[K];
}

interface RecordScope {
  agentId: string | null; // null for process-level records and unscoped calls
  loopPath?: string;
  runId?: string;
}

type BlobRef = string;    // base64url SHA-256/128 of the canonical JSON
```

Blobs travel separately (see wire messages) and always arrive before the first record that refers to them.

## Record kinds

Fields listed are the important ones. Exact types are in the protocol module.

### Process and topology

| Kind | Data |
|---|---|
| `agent.registered` | `agentId, label, mode ('duplex' \| 'passthrough' \| 'standalone'), cortexVersion` |
| `agent.disposed` | `agentId` |
| `loop.created` | `agentId, loopPath, role ('talker' \| 'reasoner' \| 'main' \| 'subagent' \| 'lookup'), modelId?, provider?, contextWindow?, parentLoopPath?` |
| `loop.disposed` | `loopPath` |
| `probe.state` | `state ('attached' \| 'detached' \| 'recording')` |
| `probe.error` | `message, site`: the recorder's own failures |
| `stream.gap` | `dropped, fromSeq, toSeq, reason ('backpressure' \| 'disk_cap')` |

### Loop and tools

| Kind | Data |
|---|---|
| `loop.run_start` / `loop.run_end` | `runId, attempt, causeTags?` / `runId, outcome ('ok' \| 'error' \| 'aborted'), error?`. One `run_start` per run, before its first provider attempt, so `attempt` is 1. A retry continues the same run (same `runId`); its attempts are the `retry.*` records |
| `loop.turn_start` / `loop.turn_end` | `turnIndex` / `turnIndex, callId?, stopReason?`. The turn's text is the `message` of the `llm.response` with the same `callId`, so turn records do not repeat it. `callId` on `turn_end` is the turn's `llm.request`; it is absent when that request went out before the hub attached |
| `tool.call_start` | `toolCallId, toolName, args (BlobRef), callId?` (the `llm.request` whose response asked for the call; absent when that request went out before the hub attached) |
| `tool.call_update` | `toolCallId, partial?` |
| `tool.call_end` | `toolCallId, result (BlobRef), isError, durationMs` |
| `tool.persisted` | `toolCallId, toolName, mode ('persisted' \| 'bookended' \| 'persist_failed'), originalSize, keptSize` (characters). An oversized result part at the tool boundary |
| `tool.deferred_loaded` | `toolNames`. ToolSearch loaded deferred tools; the next request's tool list changes, which breaks the cache |

### LLM calls

| Kind | Data |
|---|---|
| `llm.request` | `callId, purpose, parentToolCallId?, provider, api, modelId, thinkingLevel?, cacheRetention?, system (BlobRef), messages (BlobRef[]), tools (BlobRef[]), toolsHash?` |
| `llm.payload` | `callId, payload (BlobRef)`: the provider-native request after Cortex's `onPayload` |
| `llm.response_headers` | `callId, attempt?, status, headers (redacted)`. `attempt` counts HTTP responses within the call |
| `llm.first_token` | `callId, msSinceRequest` |
| `llm.response` | `callId, message (BlobRef), stopReason, errorMessage?, usage { input, output, cacheRead, cacheWrite, cacheWrite1h?, reasoning?, costUsd?, totalFromProvider? }, durationMs` |

### Context

| Kind | Data |
|---|---|
| `context.manifest` | `callId, segments[], breakpoints, removed, systemHash?, toolsHash?, messageCount, preTransformCount`. Emitted just before its `llm.request`. Ranges index that request's `messages` (after pi's `convertToLlm`), so segment `range` slices the recorded message list directly |

```ts
interface ManifestSegment {
  kind: 'system' | 'slot' | 'observations' | 'history' | 'stable_injection'
      | 'volatile_injection' | 'headline' | 'tick';
  name?: string;               // slot name; injection label ('ephemeral', 'skill:<name>', 'background_tasks')
  range: [start: number, end: number];
  estTokens: number;
}

interface ManifestBreakpoints {
  slotEnd: number;             // BP2 region end
  boundary: number;            // BP3 region end (after stable injections)
  api?: { bp2: number; bp3: number };  // stamped API indices, Anthropic only
}

// What compaction shortened or hid in this request (request message indices).
// Swaps are memory.swap records.
interface ManifestRemoved {
  microcompacted: Array<{ index: number; action: 'full' | 'bookend' | 'placeholder' | 'clear'; savedTokens: number }>;
  failsafe?: { noteIndex: number; hiddenCount: number };  // older messages hidden behind a note
}
```

### Observational memory

All scoped to the loop that owns the memory manager.

| Kind | Data |
|---|---|
| `memory.state` | `observations (BlobRef), observationTokens, generation, bufferedChunks[{ endIndex, tokensObserved, createdAt }], bufferWatermark, observedPrefix, thresholds { activation, reflection, reflectionBufferActivation, bufferInterval? }, utilization`. `bufferInterval` is the unobserved tokens that launch the next background observer, as the latest turn end computed it (absent before one did). Emitted after every change, and small apart from the observations blob, which dedupes |
| `memory.observer_start` | `runId, trigger ('buffer' \| 'activation' \| 'idle' \| 'compact-now' \| 'observe-now'), inputRange?` (post-slot history range)`, inputTokens?` (estimated tokens of the history the observer reads, its text). The call's own `llm.request` (purpose `observer`) falls between start and end on the same loop |
| `memory.observer_retry` | `runId, attempt, reason, messageCount`. Each additional provider attempt belongs to the same batch. New probes set `tracksAttempts` on its start record. |
| `memory.observer_end` | `runId, outcome ('ok' \| 'error' \| 'cancelled' \| 'stale'), callId?, observations?` (a `{ text }` blob)`, durationMs, error?`. `stale` means the call returned but was invalidated, so nothing landed. `callId` is the run's last `llm.request` (a retried run makes one per attempt); absent when no request was recorded |
| `memory.reflector_start` | `runId, trigger, inputTokens, generation`. The compression level is not known at the start (the reflector escalates it per attempt); a landed reflection reports it on `memory.reflection` |
| `memory.reflector_end` | `runId, outcome, callId?, previous?, next?, tokensBefore?, tokensAfter?, durationMs, error?`. `previous` is the log the reflector condensed and `tokensBefore` its estimated tokens (the start's `inputTokens`); `next` is the reflector's output and `tokensAfter` its estimated tokens. `callId` is the run's last `llm.request` (each compression level is its own request) |
| `memory.activation` | `chunksActivated, rangeObserved, sync`. Buffered chunks moved into the observation log: by a swap (activation, `compact-now`, an overflow drop) or by `observe-now`. `rangeObserved` is the post-slot history range they cover, as it was just before; `sync` is whether memory calls ran while the caller waited. Emitted just before the `memory.swap` that reports the same change; a swap that only removes messages observed earlier has no activation |
| `memory.swap` | `trigger, removedCount, observedCount, tokensBefore, tokensAfter, utilization, sync`. A swap removes the oldest messages of the post-slot history (keeping the latest user message), so `removedCount` locates them; there is no separate range |
| `memory.reflection` | `previous (BlobRef), next (BlobRef), generation, compressionLevel?`. A reflection that landed in the log |
| `memory.error` / `memory.recovered` / `memory.gap` | the existing `MemoryErrorInfo`, `MemoryRecoveredInfo`, `MemoryGapInfo` |

### Compaction

| Kind | Data |
|---|---|
| `compaction.overflow_drop` | `droppedMessages`. The provider rejected a request as too long and the source shrank. Trimming and the failsafe are per request, in the manifest's `removed` |

### Duplex

| Kind | Data |
|---|---|
| `duplex.log_entry` | the `SessionLogEntry` (content as BlobRef when large) |
| `duplex.delivery_decision` | `decision: 'delivered', wake, via ('interrupt' \| 'idle' \| 'degraded'), heldMs` or `decision: 'dropped', count`. When held content reached the talker. Admission (absorbed, demoted) is in the log entries |

The talker's headline is the `headline` segment of its `context.manifest`. A dispatch's composed message is the reasoner run's `tick` segment; the run's `causeTags` name the directive log entry that caused it. Router state (delegations, pending deliveries) is in the agent's `duplex` snapshot alongside the log replay.

### Safety and permissions

| Kind | Data |
|---|---|
| `safety.bash` | `toolCallId?, command, decision ('allow' \| 'block'), layer?, reason?`. `layer` names the blocking layer: `catastrophic`, `critical_path`, `write_path`, `obfuscation`, `script_preflight`, `interactive`, `classifier`. A classifier call is the `llm.request` with purpose `bash_classifier` between the tool's start and this record |
| `safety.sandbox` | `toolCallId?, kind ('filesystem-read' \| 'filesystem-write' \| 'network' \| 'unknown'), detail, escalatable`. A sandboxed command's failure the backend attributed to the sandbox |
| `permission.decision` | `toolCallId?, toolName, decision ('allow' \| 'deny'), decidedBy ('sandbox' \| 'hook' \| 'auto'), reason?, askId?, waitMs?`. `hook` is the consumer's `resolvePermission` (in duplex, the permission broker); `auto` covers exempt tools and aborted runs. No record without a gate (no resolver and no sandbox check) |
| `permission.ask` | `askId, kind (the permission name), state ('opened' \| 'voiced' \| 'settled')`. How it was answered is the `permission.decision` with the same `askId`. Network asks the duplex broker raises outside the tool gate are not yet recorded |

### Sub-agents, errors, logs

| Kind | Data |
|---|---|
| `subagent.spawned` | `taskId, loopPath (the child's), background, instructions (BlobRef)`. Emitted in the parent's scope; the child's own records carry its loop path |
| `subagent.completed` | `taskId, loopPath, status, result (BlobRef)` |
| `subagent.failed` | `taskId, loopPath, error` |
| `subagent.dead_lettered` | `taskId, kind ('subagent' \| 'bash' \| 'wake_delivery' \| 'silent_delivery'), reason`. Background work whose result could not be delivered |
| `error.classified` | `category, message` |
| `retry.scheduled` / `.succeeded` / `.exhausted` | `attempt, delayMs, category?` / `attempt` / `attempts, category?` |
| `log.line` | `level, message, data?` |

Budget, MCP connections and available skills are snapshot domains (`budget`, `mcp`, `skills`), sent on attach and on a `snapshot` command; they have no live records yet. Loaded skill instructions appear in requests as the `skills` stable injection segment.

### Snapshots

| Kind | Data |
|---|---|
| `state.snapshot` | `reason ('attach' \| 'command'), domain, data` |

Domains: `topology`, `context` (per loop), `memory` (per loop), `duplex`, `subagents`, `queues`, `mcp`, `skills`, `budget`, `usage`, `resolution`.

Per loop (`loopPath` set): `context`, `memory`, `subagents`, `queues`, `mcp`, `skills`, `budget`, `usage`. Per agent (no `loopPath`): `duplex`, `resolution`, `usage`. Topology goes out as `agent.registered` and `loop.created` records, not a snapshot. Shapes are typed in the protocol module:

- `context` (`ContextSnapshot`): `slots[{ name, content }], ephemeral?, contextWindow, currentContextTokens, messages[], systemSections[{ name, content }], toolNames[], thinkingLevel?`. `messages` is the live transcript as pi would hand it to `transformContext` (system head, slots, history; no view injections). `systemSections` are the sections that transcript declares, in render order.
- `subagents` (`SubagentsSnapshot`): `active[{ taskId, loopPath, background, status ('running' \| 'waiting-for-permission'), spawnedAt, instructions, toolCount, lastToolName, turnsUsed, costUsd }]` and `recent[{ taskId, loopPath, background?, status, endedAt, error? }]`, the last 20 that ended, most recent last.
- `queues` (`QueuesSnapshot`): `parked[{ deliveryId, content, queuedAt, deliveryAttempts?, causeTag? }]` (wake deliveries held for a run), `silent[]` (content riding the next prompt), `piNext` (what pi's steering or follow-up queue hands the next turn, steering first, or null), `background[{ kind, taskId, deliveryAttempts? }]` (completions awaiting delivery), `deadLetters[{ kind, taskId, attempts, lastError, deadLetteredAt, message }]`.
- `duplex` (`DuplexSnapshot`): `log` (the session log as replay events), `router` (null in passthrough), `asks[{ askId, loopPath, toolName, request, requestedAt, voiced }]`, every permission ask awaiting a decision (`getPendingAsks()`), in either mode.
- `resolution` (`ResolutionSnapshot`): `notes[{ code, severity, summary, detail, remedy, data }]`, the agent's `getResolutionReport()`: where assembly resolved differently from the configuration.

`usage` is Cortex's own lifetime spend accounting (`UsageSnapshot`: `totalCostUsd, providerReportedCostUsd?, turns, tokens, byCategory { calls, costUsd }`), sent per loop and, for a `CortexAgent`, once at agent level (no `loopPath`) with both loops and quick lookups counted once. It is the only record of spend from before the hub attached: the hub adds calls recorded after the snapshot to it for a lifetime total.

## Wire messages

All messages are single-line JSON objects with a `t` field, one per line, on the upgraded `/app` socket.

**App to hub:**

| `t` | Payload |
|---|---|
| `auth.challenge` | `v, nonceA` |
| `auth.confirm` | `proofA` |
| `hello` | `pid, appName, cortexVersion, platform, nodeVersion, startedAt, agents[], loops[], recording` |
| `blobs` | `items: [{ hash, json }]` |
| `records` | `items: RecordEnvelope[]` |
| `command.result` | `id, ok, error?, data?` |

**Hub to app:**

| `t` | Payload |
|---|---|
| `auth.response` | `nonceH, proofH` |
| `auth.ok` | `sessionId` |
| `command` | `id, method ('enable' \| 'disable' \| 'snapshot' \| 'blobs.have'), params` |

Ordering: auth, then `hello`, then idle. On `enable`: `blobs.have` (the hub lists hashes it may already hold), then the attach snapshot, then live records. On `disable`: the app flushes its queue and returns to CONNECTED.

## Recording format

A recording directory holds `meta.json` (the `hello` payload plus `recordingStartedAt`), `records.jsonl` (one envelope per line), and `blobs/` (`<hash[0:2]>/<hash>.json`). The hub's importer treats it exactly like a live session that has ended.
