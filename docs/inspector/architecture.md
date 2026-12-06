# Inspector architecture

How the probe captures data inside Cortex, how it reaches the hub, and how the hub turns it into something the UI and agents can query. Record shapes are in [protocol.md](protocol.md), the security model in [security.md](security.md).

## Probe

`packages/cortex/src/inspector/`. One owner for everything the inspector does inside a Cortex process.

### Module layout

| Module | Owns |
|---|---|
| `probe.ts` | The process-wide singleton: state machine, the `active` gate, agent registry, and `emit(kind, scope, build)`, typed per record kind. A builder function receives `blob()` so content and its record travel together |
| `scope.ts` | `InspectScope` and `CallPurpose` types; scope helpers |
| `recorder.ts` | Envelope stamping (seq, time), blob hashing and per-connection dedupe, redaction, fan-out to sinks |
| `connection.ts` | Dialing, backoff, HMAC handshake, the send buffer, gap records, command dispatch |
| `disk-sink.ts` | JSONL plus blob files for `CORTEX_INSPECT=record` |
| `llm-tap.ts` | Records each model request and its response at the model runtime |
| `logger-tap.ts` | Wraps a `CortexLogger` so its lines become `log.line` records |
| `protocol/` | Record and wire message types, version constant, canonical JSON and its hash (`canonical.ts`). Exported as `@animus-labs/cortex/inspector` |

Snapshot content is built by its owners, not the probe: each agent and loop registers a snapshot provider, and the probe asks each one on attach. A loop's parts are read by `agent-loop/inspector-snapshots.ts`, a `CortexAgent`'s (duplex, resolution, usage) by `facade/inspector-registration.ts`. Fingerprints need no module of their own: a message's, system prompt's or tool declaration's fingerprint is its blob ref, the canonical hash the recorder computes and caches.

Instrumentation sites import `probe` and call one typed function each. They never build envelopes, hash, or talk to sinks.

### State machine

```
            no key file / enabled:false
   ┌──────────────────────────────────────┐
   ▼                                      │
 OFF ──key file present──▶ DORMANT ──dial ok + auth──▶ CONNECTED ──enable──▶ ATTACHED
                             ▲  ▲                         │    ▲                │
                             │  └──────socket closed──────┘    └────disable─────┘
                             └──────────────socket closed──────────────────────┘

 RECORDING is orthogonal: CORTEX_INSPECT=record makes the gate active from process start,
 whatever the connection state.
```

- **OFF.** `inspector: { enabled: false }` was set, or the key file doesn't exist. Nothing happens except a key file `stat` on the dial tick (every 3 s). In hard-off mode there's no tick at all.
- **DORMANT.** A dial attempt every 3 s, backing off to 15 s after repeated refusals. A refused connect to loopback costs microseconds.
- **CONNECTED.** Authenticated. The app sent `hello` (process info, agent and loop topology) and stays idle. The connection keeps the topology current with `agent.*` and `loop.*` lifecycle records, which are cheap and rare. Nothing else is captured.
- **ATTACHED.** The gate is active. Instrumentation emits records. On entering this state the probe sends the attach snapshot (below).

`probe.active` is a plain boolean, true when attached or recording. Every emit function checks it first and returns. Call sites only add their own `if (probe.active)` around capture work that costs more than a function call (cloning, stringifying, hashing).

The probe is a module singleton because the model runtime is one. Agents register on create and unregister on dispose. Scheduling (the dial timer) is `unref()`ed so the probe never keeps a process alive.

### Enabling

| Switch | Effect |
|---|---|
| (default) | DORMANT if the key file exists, else OFF |
| `CORTEX_INSPECT=record` | Recording on from process start, plus normal dialing |
| `CORTEX_INSPECT_DIR=<dir>` | Where recordings go (default `~/.cortex/inspector/recordings`). The evals harness points it at each trial's log directory |
| `CORTEX_INSPECT=off` | Same as hard off |
| `inspector: { enabled: false }` | Hard off. Wins over the env var |
| `inspector: { redact }` | Consumer scrub hook, applied in the recorder |
| `inspector: { label }` | Display name for this agent (defaults to the app name from `hello`) |

`inspector` is a new `CortexAgentConfig` key, routed `'facade'` in `CONFIG_ROUTING`. The probe is process-wide, and the facade registers its agent and hands loops their `agentId`, so loops never need the key. Standalone `AgentLoop` consumers get the same key on `AgentLoopConfig`.

### Attach snapshot

Sent once on `enable`, before live records, as `state.snapshot` records with `reason: 'attach'`:

- topology: agents, loops, models, mode (duplex or passthrough)
- per loop: the live context as pi would hand it to `transformContext` (`ContextPipeline.snapshot()`), the latest token counts, the system prompt sections
- per loop: observational memory state (`getObservationalMemoryState()` plus thresholds and computed buffer interval)
- duplex: session log replay through `subscribeLog(cb, 0)`, delegations, pending deliveries, broker asks, router state
- sub-agents, delivery queues, dead letters
- MCP server states and tools, skills (registry and buffer), budgets, session usage, resolution report

Snapshots read the underlying parts directly. `CortexAgent.getState()` waits for idle, so it can't be used.

## Attribution

Every record carries a scope: `{ agentId, loopPath, runId? }`. Calls add `purpose` and `callId`.

- `agentId`: assigned by the probe on registration (`a1`, `a2`, ...), stable for the process.
- `loopPath`: already exists on every loop (`DEFAULT_LOOP_PATH`, sub-agent paths, lookups).
- `runId`: the current `LoopRunInfo.id` when the record happens inside a run.

Model calls carry an explicit `InspectScope` in their request options (D11):

```ts
interface InspectScope {
  agentId: string;
  loopPath: string;
  runId?: string;
  purpose: CallPurpose;
  /** A tool call this request was made on behalf of (Bash classifier, WebFetch summary). */
  parentToolCallId?: string;
}
```

- `pi-hooks.ts` `streamFn` builds it from its host loop with `purpose: 'turn'`.
- `DirectCompletions` builds it from its loop and maps `usageCategory` to `purpose`. Observer and reflector calls already pass `purpose` through `completeOptions`.
- Built-in tools that make utility calls (WebFetch, the Bash classifier) pass `parentToolCallId`. Their `utilityComplete` port gains an optional scope argument.
- `api-key-validation.ts` passes `{ purpose: 'key_validation' }` with no agent.
- A call with no scope is recorded with `agentId: null` so it's still visible.

## Instrumentation points

| Domain | Point | Records |
|---|---|---|
| LLM | `model-runtime.ts` `stream` and `streamSimple` | `llm.request`, `llm.response_headers`, `llm.first_token`, `llm.response` |
| LLM | the `onPayload` chain in `pi-hooks.ts` and `direct-completion.ts`, wrapped so the probe sees the payload Cortex returns (after breakpoint stamping) | `llm.payload` |
| Context | `ContextPipeline.transform()` after step 3 | `context.manifest` |
| Loop | `agent-loop/inspector-bridge.ts`, wired at loop assembly: the loop's `EventBridge` (`onAll`, skipping events a child forwarded), `TurnRunner.runStarted`/`runEnded` and retry lists, `errorHandlers` | `loop.*`, `tool.*`, `retry.*`, `error.classified` |
| Memory | the same bridge: `MemoryTrace` (`observational/trace.ts`, one span per observer or reflector call on every path: background buffer, in-band catch-up, async and sync reflection), `onObservation` (swap), `onReflection`, the memory error, recovered and gap events. `memory.state` follows each change and is the loop's `memory` snapshot | `memory.*` |
| Compaction | `CompactionManager.takePassReport()` (tool results microcompaction trimmed, the span the failsafe hid), read by the pipeline into the manifest's `removed`; `onOverflowDrop` through the loop bridge | `context.manifest` `removed`, `compaction.overflow_drop` |
| Duplex | `facade/inspector-registration.ts`: `subscribeLog` and the `duplex` snapshot (log replay plus router state); the `DeliveryScheduler` trace port, wired in `duplex/session-parts.ts` | `duplex.log_entry`, `duplex.delivery_decision` |
| Safety | the Bash tool's `onSafetyCheck` and `onSandboxDenial` hooks, wired in loop assembly; `runSafetyChecks` names the blocking layer | `safety.bash`, `safety.sandbox` |
| Permissions | `createBeforeToolCall` in `agent-loop/permissions.ts` (via `PermissionHost.recordPermission`) and the `PendingAskRegistry` lifecycle callback | `permission.*` |
| Tools | `processToolResult`'s `onPersistence` (via `ToolRegistryPorts.onResultPersistence`); ToolSearch's `onAfterDiscovery` names | `tool.persisted`, `tool.deferred_loaded` |
| Sub-agents | the loop bridge, on the spawner's spawned, completed and failed lists and the dead-letter store | `subagent.*` |
| Errors | `onError`, retry handlers | `error.classified`, `retry.*` |
| Budget | the loop's `budget` snapshot domain | (snapshot) |
| MCP | the loop's `mcp` snapshot domain (connection states, tools per server) | (snapshot) |
| Skills | the loop's `skills` snapshot domain; loaded instructions are the `skills` injection segment | (snapshot) |
| Logs | `inspector/logger-tap.ts` wraps each loop's and the facade's `CortexLogger` (lines are captured even when the consumer set no logger) | `log.line` |

Rules for every point:

- **True scope.** A record describes exactly what its name says. The manifest describes the request actually sent, not an intermediate view. If a transform pass is abandoned as stale, its manifest is dropped.
- **No behavior change.** Instrumentation never alters control flow, timing or data. Emit functions never throw. The recorder catches everything and turns its own failures into `probe.error` records.
- **Cheap when inert.** See performance budgets below.

### The LLM tap in detail

`ModelRuntime.stream()` and `streamSimple()` return pi's `AssistantMessageEventStream`. When the probe is active:

1. Assign `callId`, record `llm.request` with scope, provider, model id, api, thinking level, retention, and blob refs for the system prompt, each message and each tool declaration of the normalized pi `Context`.
2. Chain `onPayload`: call the caller's `onPayload` first (Cortex's breakpoint stamping), then record the result as `llm.payload`. The payload is stored as one blob. It's large and mostly duplicates the context, so it's stored once and only fetched on demand.
3. Chain `onResponse`: record status and redacted headers.
4. Observe the returned event stream's first content event to record `llm.first_token`. This uses pi's normalized events, not `onProviderStreamEvent`, which only some adapters call. How to observe without disturbing the consumer's iteration (a pass-through wrapper, or a listener if the stream class offers one) is settled during implementation against pi's `EventStream`.
5. Attach to the stream's `result()` promise to record `llm.response`: the final `AssistantMessage` (blob), normalized usage, stop reason, error message, duration.

Our own `onPayload` and `onResponse` hooks are wrappers, so callers' hooks keep their exact semantics. The Ollama provider honors both hooks already.

### The composition manifest

`ContextPipeline` already knows every boundary: `historyStart` (slot end), the history boundary, the injected stable and volatile messages, the headline block, and the breakpoint regions. After step 3 of `transform()` it emits:

- **segments**: ordered `{ kind, name?, range, estTokens, hashes }`. `range` indexes the Cortex message array handed to pi. Each message's hash is its blob ref, so fingerprints cost nothing extra.
- **breakpoints**: `slotEnd` and `boundary` regions, plus the API indices when stamped.
- **removed**: what this pass took out. Observation swap range and generation, microcompaction actions by message index, failsafe truncation range, insertion-cap trims.
- **tools**: hash of the tool declaration list. Deferred tool loads change it.
- **systemHash**: hash of the system head.

The manifest links to the call by `callId`. `transformContext` runs inside pi before `streamFn`, so the pipeline can't know the call id yet. It stores the manifest on the loop, and the `streamFn` wrapper attaches it when it records `llm.request`. If more than one transform runs before a request (it doesn't today), only the last applies.

## Recorder

### Envelope and blobs

Every record gets `{ v, seq, ts, kind, scope, data }`. `seq` is per process and monotonic. `ts` is epoch milliseconds plus a monotonic `hr` offset for ordering inside one millisecond.

Large content travels as blobs. A blob is the canonical JSON of a message, system prompt, tool declaration, payload or response, hashed with SHA-256 (truncated to 128 bits, base64url). Records hold refs. Canonical JSON means stable key order, so the same message always hashes the same.

Hashing every message on every request would cost O(context) per call. The recorder caches hashes in a `WeakMap<object, string>` keyed on the message object. This is only safe if message objects aren't mutated in place after first hashing; a site that does mutates calls `probe.invalidate(object)`. Audited: microcompaction, the insertion cap, swaps, the failsafe view cut and system-prompt patches all produce new message objects. The one in-place write is the turn-end timestamp stamp in `agent-loop/event-wiring.ts` (messages that arrived without a timestamp), which invalidates. Cache breakpoint stamping writes the provider payload, not transcript messages.

### Per-connection dedupe and backpressure

The connection keeps a set of blob hashes the hub has acknowledged in this session. A blob is sent once, ahead of the first record that refers to it. The hub stores blobs across sessions, but each new connection starts with an empty set. A `blobs.have` exchange after `enable` lets the hub skip ones it already holds.

Sending uses a bounded queue, 8 MB by default. When the socket's `writableLength` plus the queue exceeds the cap:

- Records are dropped. Blobs needed by records still queued are kept.
- The drop is counted and a `stream.gap { dropped, fromSeq, toSeq }` record is emitted when space returns.
- The UI shows gaps explicitly.

### Disk sink

`~/.cortex/inspector/recordings/<startedAt>-<pid>/`:
- `records.jsonl`: one envelope per line
- `blobs/<hash[0:2]>/<hash>.json`
- `meta.json`: the `hello` content

The directory is `0700`. Writes are buffered and append-only, flushed on an interval and on exit. A size cap (default 1 GB per recording) stops capture with a final `stream.gap` record rather than filling the disk. Recordings are pruned with the hub store's retention policy.

## Transport

- **App to hub:** an HTTP request to `http://127.0.0.1:<port>/app` with `Upgrade: cortex-inspector`. The hub answers `101 Switching Protocols`, and both sides then speak newline-delimited JSON on the raw socket. Built on `node:http`, so no dependency is added to Cortex. Default port 9737. Overridden by `~/.cortex/inspector/config.json` `{ port }`, which the hub writes when started with `--port`.
- **Why not WebSocket:** Node's built-in WebSocket client can't be `unref()`ed, so an idle hub connection would keep a consumer process from exiting on its own. The raw upgraded socket is unref'd. It also needs no framing code, and browsers can't open a custom upgrade, so web pages can't reach `/app` at all.
- **Framing:** one JSON message per line. Outbound lines are queued and written every 50 ms or at 256 KB.
- **Handshake:** the HMAC exchange in security.md, then `hello`.
- **Commands (hub to app):** `enable`, `disable`, `snapshot { domains? }`, `blobs.have`. Each command has an `id`. The app answers with `command.result { id, ok, error? }`.

## Hub

`packages/cortex-inspector`, published with a `cortex-inspector` bin.

### Commands

| Command | Does |
|---|---|
| `cortex-inspector` | Start the hub (creates the key on first run), open the browser. If a hub is already running, open it with a fresh link instead |
| `cortex-inspector open` | Print and open a fresh UI URL for a running hub (key-file proof, see security.md) |
| `npm run inspector` (repo root) | Build the hub and web app, then start it. Arguments go after `--`, as in `npm run inspector -- --attach-all` |
| `cortex-inspector mcp` | stdio MCP server. Talks to the running hub, or reads the store directly when none runs. Setup: [agents.md](agents.md) |
| `cortex-inspector import <dir>` | Import a disk recording |
| `cortex-inspector prune` | Apply retention now |
| `cortex-inspector rotate-key` | Replace the key |

### Internals

| Module | Owns |
|---|---|
| `server/` | `node:http` server, Host and Origin checks, static web assets, session cookies, the HTTP API, upgrades for `/app`, `/live` and `/mcp` |
| `apps/` | One `AppSession` per connected process: handshake, command sender, ingest of records and blobs, attach state |
| `store/` | SQLite through `node:sqlite` (`DatabaseSync`), schema migrations, writers, query functions |
| `analysis/` | Derived data computed at ingest: cache verdicts, memory lifecycle, call summaries, handoff links |
| `live/` | UI subscriptions: pushes record summaries and invalidation hints to browser clients |
| `mcp/` | The stdio MCP server on `@modelcontextprotocol/server` (SDK v2): a source that reads the hub API or the store, the tools, and the copy-for-agent references |
| `selection/` | The UI's current selection, for `get_selection` |

The `/app` upgrade is handled directly on `node:http`. The UI's `/live` feed is a WebSocket served with the `ws` package (a hub dependency only). Writes are batched into transactions.

### Store schema (sketch)

| Table | Rows |
|---|---|
| `sessions` | one per connection or imported recording: process info, app name, Cortex version, started, ended, source (`live` or `recording`) |
| `agents`, `loops` | topology over time |
| `records` | every envelope: `session_id, seq, ts, kind, agent_id, loop_path, run_id, call_id, data` (JSON). Indexed on `(session_id, seq)`, `(session_id, kind, ts)`, `call_id` |
| `blobs` | `hash` primary key, `bytes`, `size`. Shared across sessions |
| `calls` | denormalized summary per call for listing: scope, purpose, model, timings, usage, stop reason, cache verdict, error |
| `memory_events` | normalized memory lifecycle rows per loop |
| `decisions` | normalized safety and permission decisions |
| `search` | Designed as an FTS5 table. Built instead as a scan: search collects a session's blob refs (messages, responses, tool arguments and results, log text, observations) and asks SQLite which contain the text (`instr` over the blob JSON), so nothing is indexed and no table is kept in step. About 0.3 s on a 200-call session. An FTS table is the upgrade if cross-session search arrives |

Retention deletes whole sessions by age and total size (oldest first, never a session still connected), then deletes orphaned blobs: any 22-character blob hash in a remaining record, or in an array blob such as a tool list, keeps its blob. The hub applies it on start and every 6 hours; `cortex-inspector prune` applies it now (through the running hub when there is one, so its sessions stay in step) and vacuums the file when it runs without a hub. Recordings are pruned by the same limits, and only directories holding a `meta.json` are ever removed. `src/store/retention.ts`.

### Cache analysis

Computed per call at ingest, from data every provider gives us (D12).

1. **Expected reusable prefix.** Take the call's fingerprint sequence `[toolsHash, systemHash, ...messageHashes]` and the previous call in the same session, loop and model. Their longest common prefix is the part a prefix cache could reuse. Its size in tokens comes from the manifest's per-message estimates.
2. **Divergence.** The first index where the sequences differ, mapped to its segment. The cause is read from the manifest's `removed` and segment data: observation swap, microcompaction trim, failsafe truncation, slot changed, system head changed, tool list changed, injection changed, or "history edited" as the fallback.
3. **Measured.** `usage.cacheRead`, `usage.cacheWrite` and `usage.input`, as pi normalizes them.
4. **Calibration.** Segment estimates are scaled so their total matches the measured total input (`input + cacheRead + cacheWrite`). The UI marks estimates as estimates.
5. **Verdict:**
   - `cold`: first call in the loop for this model.
   - `hit`: measured read covers the expected prefix (within a tolerance, default 90%).
   - `break`: the prefix shrank compared to what the previous call had cached. Carries divergence index, segment and cause, plus `lostTokens`, the tokens that were cached before and must now be written again.
   - `miss`: the prefix was intact but little or nothing was read. Hints: time since the previous call against the configured retention (5 minutes or 1 hour), and `provider_not_caching` when the session has never reported a cache read for this model.
   - `partial`: anything in between.

Prompt caches across major providers are prefix-based, so shading a request front to back by the measured cache read is valid without provider-specific rules. Breakpoint markers are shown only where Cortex stamped them.

### Memory lifecycle reconstruction

The hub folds `memory.*` records into a per-loop timeline and a current-state model:

- unobserved range, buffered chunks (ranges, tokens observed, created), active observations (generation, tokens), verbatim tail
- triggers with the numbers that fired them: unobserved tokens against the buffer interval, utilization against `activationThreshold`, observation tokens against `reflectionThreshold` and `reflectionBufferActivation`
- observer and reflector runs linked to their LLM calls by `callId`
- swaps linked to the manifest of the first request after them

The attach snapshot seeds this model, so the memory view is correct immediately on attach, before any new records arrive.

### Handoff links

The hub links duplex causation into edges: talker tool call to `directive` entry, to the composed dispatch message, to the reasoner run it started (cause tags), to the reasoner's `llm.request` containing it. Back the other way: reasoner `Deliver` to `delivery` entry, to the scheduler decision, to the talker request where it appears as a message or an injection. The UI draws these edges, and MCP returns them.

Built in `analysis/duplex-log.ts` (`GET /api/sessions/:id/duplex-log`, MCP `get_duplex_log`): each entry carries `causedBy` and `causes`, the run it was written in, the runs it started with each one's first call, for a delivery the scheduler decision that landed it and the first talker call after that, and for a directive the talker tool call that issued it. Two links are inferred rather than recorded: the directive's tool call (matched by tool name and time, since the log does not carry the tool call id) and the carrying talker call (the first after the landing, not checked against message content).

A process can host several agents, each with its own session log whose seqs start at 1, so log entries, runs (`runKey(agentId, loopPath, runId)`) and every edge are keyed per agent. Exchange ids are `x<seq>` with one agent and `x<seq>.<agentId>` with more. Loops are still keyed by loop path alone, so two agents' `main` loops merge in loop summaries.

### HTTP API

JSON over `/api/*`, cookie-authenticated, consumed by TanStack Query. Resources: sessions, agents and loops, calls (list with filters, detail with `include`), blobs, manifests, cache analysis per loop, memory timeline and state per loop, decisions, duplex log and edges, snapshots, logs, search. `/live` is a WebSocket pushing `{ session, kinds, seqRange }` notices so the UI invalidates or appends.

Attach control: `POST /api/sessions/:id/attach` and `/detach`. The hub sends `enable` or `disable` to the app. `POST /api/sessions/:id/snapshot` sends `snapshot`, so the UI can refresh state that otherwise dates from attach.

### MCP tools

Built (stdio; usage and setup in [agents.md](agents.md)): `get_selection`, `list_sessions`, `get_session`, `list_exchanges`, `get_exchange`, `list_calls`, `get_call` (`include`: `messages`, `response`, `tools`, `payload`; cache analysis and prompt map always), `diff_calls`, `get_message`, `get_tool`, `get_memory`, `list_memory_events`, `get_memory_event`, `list_alerts`, `get_logs`, `list_decisions`, `get_state`, `get_duplex_log`, `search`, `get_blob`. Every tool reads through one source interface, so the hub and store paths answer identically.

Designed, not built yet:

| Tool | Returns | Needs |
|---|---|---|
| `get_topology` | agents and loops for a session | (partly covered by `get_session`) |
| `query` and `get_schema` | read-only SQL over the store | a query surface worth exposing (the store holds raw records) |

Results are sized for agents: summaries and refs first, long text clipped with a note, content on request.

## Performance budgets

| State | Budget |
|---|---|
| OFF / DORMANT / CONNECTED | One boolean read per instrumentation point. No allocation. A `stat` and a refused connect every 3 to 15 s |
| ATTACHED | Under 2% added wall time per agentic turn, measured on a 100-call session. Hashing amortized by the WeakMap cache |
| App memory, attached | Bounded by the send queue cap (8 MB) plus the dedupe set (hashes only) |
| Hub ingest | 5,000 records per second sustained on a laptop |

Tests enforce the inert budget structurally, not by timing (see build-plan.md).
